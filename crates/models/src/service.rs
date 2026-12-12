use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use workbench_auth::AuthError;
use workbench_contracts::{
    AgentCapability, JobId, JobKind, JobPayload, JobProgressSnapshot, JobResultPayload,
    JobSnapshot, ModelInventorySummary, ModelVerifyStatus, Principal,
};
use workbench_platform::config::Manifest;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::secrets::SecretStore;
use workbench_platform::store::StudioStore;
use workbench_platform::transfer::{
    ProgressCallback, TransferEngine, TransferError, TransferRequest, TransferResult,
};

use crate::catalog::{
    RemoteCatalogEntry, ResolvedModelSpec, collect_manifest_specs, fetch_remote_catalog,
    find_spec_by_id, upsert_remote_catalog, verify_spec,
};
use crate::error::ModelError;

pub const SECRET_GITHUB_TOKEN: &str = "github_token";
pub const SECRET_HF_TOKEN: &str = "hf_token";

#[derive(Debug, Clone)]
pub struct DownloadModelRequest {
    pub model_id: String,
    pub pre_approved: bool,
    pub override_url: Option<String>,
    pub use_loopback_client: bool,
}

impl DownloadModelRequest {
    pub fn new(model_id: impl Into<String>) -> Self {
        Self {
            model_id: model_id.into(),
            pre_approved: false,
            override_url: None,
            use_loopback_client: false,
        }
    }
}

#[derive(Clone)]
pub struct ModelService {
    manifest: Manifest,
    models_root: PathBuf,
    vision_models_root: PathBuf,
    external_roots: Vec<PathBuf>,
    store: StudioStore,
    jobs: JobScheduler,
    transfer: TransferEngine,
    secrets: Arc<dyn SecretStore>,
    hf_endpoint: Option<String>,
    auto_download_enabled: bool,
    download_locks: Arc<AsyncMutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
}

impl ModelService {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        manifest: Manifest,
        models_root: impl Into<PathBuf>,
        vision_models_root: impl Into<PathBuf>,
        store: StudioStore,
        jobs: JobScheduler,
        transfer: TransferEngine,
        secrets: Arc<dyn SecretStore>,
    ) -> Self {
        Self {
            manifest,
            models_root: models_root.into(),
            vision_models_root: vision_models_root.into(),
            external_roots: Vec::new(),
            store,
            jobs,
            transfer,
            secrets,
            hf_endpoint: None,
            auto_download_enabled: true,
            download_locks: Arc::new(AsyncMutex::new(HashMap::new())),
        }
    }

    pub fn with_auto_download(mut self, enabled: bool) -> Self {
        self.auto_download_enabled = enabled;
        self
    }

    #[must_use]
    pub fn can_ensure_model(&self, model_id: &str) -> bool {
        self.resolve_local_path(model_id).is_some()
            || (self.auto_download_enabled && find_spec_by_id(&self.manifest, model_id).is_some())
    }

    pub fn with_external_roots(mut self, roots: Vec<PathBuf>) -> Self {
        self.external_roots = roots;
        self
    }

    pub fn with_hf_endpoint(mut self, endpoint: Option<String>) -> Self {
        self.hf_endpoint = endpoint;
        self
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// Unified model inventory (37 ComfyUI + 4 Vision models) with zero-copy external probing.
    /// Never exposes host absolute paths in `ModelEntry`.
    pub fn inventory(
        &self,
        group: Option<&str>,
        full_sha256: bool,
    ) -> Result<ModelInventorySummary, ModelError> {
        let specs = collect_manifest_specs(&self.manifest, group);
        let mut entries = Vec::with_capacity(specs.len());
        let mut ok = 0_u32;
        let mut missing = 0_u32;
        let mut size_mismatch = 0_u32;
        let mut sha256_mismatch = 0_u32;

        for spec in &specs {
            let entry = verify_spec(
                spec,
                &self.models_root,
                &self.vision_models_root,
                &self.external_roots,
                full_sha256,
            )?;
            match entry.status {
                ModelVerifyStatus::Ok => ok += 1,
                ModelVerifyStatus::Missing => missing += 1,
                ModelVerifyStatus::SizeMismatch => size_mismatch += 1,
                ModelVerifyStatus::Sha256Mismatch => sha256_mismatch += 1,
            }
            entries.push(entry);
        }

        Ok(ModelInventorySummary {
            total: u32::try_from(entries.len()).unwrap_or(u32::MAX),
            ok,
            missing,
            size_mismatch,
            sha256_mismatch,
            entries,
        })
    }

    /// Async wrapper running disk probing and optional full-file SHA-256 verification on a
    /// blocking thread so Tokio worker threads are never stalled.
    pub async fn inventory_async(
        &self,
        group: Option<String>,
        full_sha256: bool,
    ) -> Result<ModelInventorySummary, ModelError> {
        let svc = self.clone();
        tokio::task::spawn_blocking(move || svc.inventory(group.as_deref(), full_sha256))
            .await
            .map_err(|err| ModelError::Io(std::io::Error::other(err.to_string())))?
    }

    /// Internal disk path resolver for local compute/vision services. Never returned to Agents.
    pub fn resolve_local_path(&self, model_id: &str) -> Option<PathBuf> {
        let spec = find_spec_by_id(&self.manifest, model_id)?;
        spec.probe_existing_path(
            &self.models_root,
            &self.vision_models_root,
            &self.external_roots,
        )
    }

    /// Ensure a manifest model exists locally, downloading it on demand via a visible,
    /// concurrency-deduplicated `ModelDownload` job if missing.
    pub async fn ensure_local_model(
        &self,
        model_id: &str,
        cancel: CancellationToken,
    ) -> Result<PathBuf, ModelError> {
        if let Some(existing) = self.resolve_local_path(model_id) {
            return Ok(existing);
        }
        let spec = find_spec_by_id(&self.manifest, model_id)
            .ok_or_else(|| ModelError::NotFound(model_id.to_owned()))?;
        let canonical_id = spec.id().to_owned();

        let lock = {
            let mut locks = self.download_locks.lock().await;
            Arc::clone(
                locks
                    .entry(canonical_id.clone())
                    .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
            )
        };
        let _guard = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(ModelError::Transfer(TransferError::Cancelled)),
            guard = lock.lock() => guard,
        };

        if let Some(existing) = self.resolve_local_path(&canonical_id) {
            return Ok(existing);
        }
        if !self.auto_download_enabled {
            return Err(ModelError::NotFound(canonical_id));
        }

        let is_loopback_target = self.hf_endpoint.as_deref().is_some_and(|ep| {
            let lower = ep.to_ascii_lowercase();
            lower.starts_with("http://127.0.0.1") || lower.starts_with("http://localhost")
        }) || {
            let lower = spec.url().to_ascii_lowercase();
            lower.starts_with("http://127.0.0.1") || lower.starts_with("http://localhost")
        };
        let req = DownloadModelRequest {
            model_id: canonical_id.clone(),
            pre_approved: true,
            override_url: None,
            use_loopback_client: is_loopback_target,
        };
        let snap = self.enqueue_download(&Principal::Owner, &req)?;
        let cancel_jobs = self.jobs.clone();
        let cancel_job_id = snap.id.clone();
        let cancel_listener = cancel.clone();
        let forwarder = tokio::spawn(async move {
            cancel_listener.cancelled().await;
            let _ = cancel_jobs.cancel(&cancel_job_id);
        });
        let result = self.execute_download_job(&snap.id, &req).await;
        forwarder.abort();
        let _ = result?;

        self.resolve_local_path(&canonical_id)
            .ok_or_else(|| ModelError::NotFound(canonical_id))
    }

    pub fn save_remote_catalog(
        &self,
        kind: &str,
        target: &str,
        payload: &serde_json::Value,
    ) -> Result<(), ModelError> {
        upsert_remote_catalog(&self.store, kind, target, payload)
    }

    pub fn load_remote_catalog(
        &self,
        kind: &str,
        target: &str,
    ) -> Result<Option<RemoteCatalogEntry>, ModelError> {
        fetch_remote_catalog(&self.store, kind, target)
    }

    /// Enqueue a resumable model download job inside `JobScheduler`.
    /// Agents without prior approval enter `JobStatus::AwaitingApproval`.
    pub fn enqueue_download(
        &self,
        principal: &Principal,
        req: &DownloadModelRequest,
    ) -> Result<JobSnapshot, ModelError> {
        if !principal.is_owner() && !principal.has_capability(AgentCapability::ComputeControl) {
            return Err(ModelError::Auth(AuthError::Forbidden(
                "Agent lacks ComputeControl capability to download models".to_owned(),
            )));
        }
        let spec = find_spec_by_id(&self.manifest, &req.model_id)
            .ok_or_else(|| ModelError::NotFound(req.model_id.clone()))?;

        let requires_approval = !principal.is_owner() && !req.pre_approved;
        let snapshot = self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ModelDownload,
            label: format!("Download {}", spec.name()),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::ModelDownload {
                model_id: spec.id().to_owned(),
                override_url: req.override_url.clone(),
                use_loopback_client: req.use_loopback_client,
            },
            requires_approval,
        })?;
        Ok(snapshot)
    }

    /// Execute a queued `ModelDownload` job via `TransferEngine` + `SecretStore`.
    pub async fn execute_download_job(
        &self,
        job_id: &JobId,
        req: &DownloadModelRequest,
    ) -> Result<TransferResult, ModelError> {
        let spec = find_spec_by_id(&self.manifest, &req.model_id)
            .ok_or_else(|| ModelError::NotFound(req.model_id.clone()))?;

        let (_, cancel_token) = self.jobs.mark_running(job_id)?;
        let _ = self.jobs.append_log(
            job_id,
            "info",
            &format!("Starting download for {}", spec.name()),
        );

        let transfer_req = match self.build_transfer_request(&spec, req) {
            Ok(tr) => tr,
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                return Err(err);
            }
        };

        let jobs_cb = self.jobs.clone();
        let jid_cb = job_id.clone();
        let progress_cb: ProgressCallback = Arc::new(move |prog| {
            let _ = jobs_cb.update_progress(
                &jid_cb,
                &JobProgressSnapshot::ModelDownload {
                    downloaded_bytes: prog.downloaded_bytes,
                    total_bytes: prog.total_bytes,
                    resumed_from_bytes: prog.resumed_from_bytes,
                },
            );
        });

        match self
            .transfer
            .download_resumable(transfer_req, cancel_token, Some(progress_cb))
            .await
        {
            Ok(result) => {
                let _ = self.jobs.append_log(
                    job_id,
                    "info",
                    &format!("Verified {} ({} bytes)", spec.id(), result.bytes),
                );
                let _ = self.jobs.complete(
                    job_id,
                    Some(&JobResultPayload::ModelDownload {
                        model_id: spec.id().to_owned(),
                        bytes: result.bytes,
                        sha256: result.sha256.clone(),
                        resumed_from_bytes: result.resumed_from_bytes,
                    }),
                );
                Ok(result)
            }
            Err(TransferError::Cancelled) => {
                let _ = self.jobs.mark_cancelled(job_id, Some("Download cancelled"));
                Err(ModelError::Transfer(TransferError::Cancelled))
            }
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                Err(ModelError::Transfer(err))
            }
        }
    }

    fn build_transfer_request(
        &self,
        spec: &ResolvedModelSpec,
        req: &DownloadModelRequest,
    ) -> Result<TransferRequest, ModelError> {
        let url = if let Some(override_url) = &req.override_url {
            override_url.clone()
        } else {
            resolve_download_url(spec, self.hf_endpoint.as_deref())?
        };
        let dest_path = spec.primary_path(&self.models_root, &self.vision_models_root);

        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static("comfy-workbench/2.0"));

        if spec.source() == "github_release" {
            let token = self
                .secrets
                .get(SECRET_GITHUB_TOKEN)?
                .filter(|val| !val.trim().is_empty())
                .ok_or(ModelError::MissingSecret(SECRET_GITHUB_TOKEN))?;
            let auth_val = HeaderValue::from_str(&format!("Bearer {}", token.trim()))
                .map_err(|err| ModelError::InvalidRequest(err.to_string()))?;
            headers.insert(AUTHORIZATION, auth_val);
            headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));
        } else if spec.source() == "hf"
            && let Some(hf_tok) = self
                .secrets
                .get(SECRET_HF_TOKEN)?
                .filter(|val| !val.trim().is_empty())
            && let Ok(auth_val) = HeaderValue::from_str(&format!("Bearer {}", hf_tok.trim()))
        {
            headers.insert(AUTHORIZATION, auth_val);
        }

        let mut transfer = TransferRequest::new(url, dest_path);
        transfer.headers = headers;
        transfer.expected_bytes = spec.expected_bytes();
        transfer.expected_sha256 = spec.expected_sha256().map(str::to_owned);
        transfer.use_loopback_client = req.use_loopback_client;
        Ok(transfer)
    }
}

fn resolve_download_url(
    spec: &ResolvedModelSpec,
    hf_endpoint: Option<&str>,
) -> Result<String, ModelError> {
    let raw = spec.url();
    if raw.is_empty() {
        return Err(ModelError::InvalidRequest(format!(
            "model '{}' requires a resolved release URL",
            spec.id()
        )));
    }
    if spec.source() == "hf"
        && let Some(mirror) = hf_endpoint.map(str::trim).filter(|m| !m.is_empty())
        && let Some(suffix) = raw.strip_prefix("https://huggingface.co")
    {
        return Ok(format!("{}{suffix}", mirror.trim_end_matches('/')));
    }
    Ok(raw.to_owned())
}

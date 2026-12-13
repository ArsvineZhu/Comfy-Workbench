//! Composition root assembling platform infrastructure and domain services into `AppServices`.

#![allow(clippy::result_large_err)]

mod builders;
pub mod job_access;
pub mod jobs_dispatch;
mod lifecycle;
pub mod settings;

use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use thiserror::Error;
use tokio_util::sync::CancellationToken;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, MediaUrlSigner};
use workbench_compute::{ColabProvider, ComputeService, SshTunnelManager};
use workbench_contracts::{ApiError, ErrorCode, InstanceDescriptor, InstanceKind, Principal};
use workbench_dictionary::{DictionaryError, DictionaryIndex};
use workbench_generation::{ComfyTarget, GenerationService};
use workbench_models::ModelService;
use workbench_platform::config::{
    ConfigRegistry, ConfigRegistryError, ConfigWriteError, Manifest, local::LocalConfigError,
    manifest::ManifestError,
};
use workbench_platform::error::DiagnosticError;
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::{NetworkError, NetworkHub};
use workbench_platform::secrets::SecretStore;
use workbench_platform::store::{StoreError, StudioStore};
use workbench_platform::transfer::TransferEngine;
use workbench_training::{ColabTrainingRunner, TrainingService};
use workbench_vision::{NsfwScanQueue, VisionService, VisionWorkerPool};
use workbench_workflows::{
    LlmIntelligenceService, WorkflowCatalog, WorkflowDocumentStore, WorkflowSchema,
};

pub use builders::{resolve_comfy_python_exe_with, resolve_worker_python_exe_with};
pub use job_access::{require_meta_read, require_owner};
pub use jobs_dispatch::JobDispatcher;
pub use settings::SettingsService;
pub use workbench_platform::config::{
    LocalOverrides, find_repo_root, read_runtime_file, resolve_data_dir,
};

/// Build a shared loopback-hardened HTTP client (used by CLI transport without depending on `platform`).
pub fn loopback_http_client() -> Result<reqwest::Client, CoreError> {
    Ok(NetworkHub::loopback_client_with_timeout(
        ConfigRegistry::duration_secs("httpRequestTimeoutSecs", 60),
    )?)
}

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("network error: {0}")]
    Network(#[from] NetworkError),
    #[error("manifest error: {0}")]
    Manifest(#[from] ManifestError),
    #[error("local config error: {0}")]
    LocalConfig(#[from] LocalConfigError),
    #[error("config registry error: {0}")]
    ConfigRegistry(#[from] ConfigRegistryError),
    #[error("config write error: {0}")]
    ConfigWrite(#[from] ConfigWriteError),
    #[error("dictionary error: {0}")]
    Dictionary(#[from] DictionaryError),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Internal(String),
}

impl CoreError {
    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::Auth(err) => err.to_diagnostic_error(),
            Self::Store(err) => DiagnosticError::from(err).with_context("core"),
            Self::Network(err) => DiagnosticError::from(err).with_context("core"),
            Self::ConfigWrite(err) => DiagnosticError::from(err).with_context("core"),
            Self::Dictionary(err) => err.to_diagnostic_error(),
            Self::Validation(msg) => DiagnosticError::validation(msg.clone()).with_context("core"),
            Self::Manifest(_)
            | Self::LocalConfig(_)
            | Self::ConfigRegistry(_)
            | Self::Io(_)
            | Self::Internal(_) => DiagnosticError::internal("core", self.to_string()),
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.to_diagnostic_error().to_api_error()
    }
}

#[derive(Debug, Clone, Default)]
pub struct CoreBootstrapConfig {
    pub data_dir: PathBuf,
    pub repo_root: Option<PathBuf>,
    pub manifest_path: Option<PathBuf>,
    pub local_config_path: Option<PathBuf>,
    pub python_executable: Option<PathBuf>,
    pub in_memory_db: bool,
    pub ephemeral_secrets: bool,
}

#[derive(Clone)]
pub struct AppServices {
    pub data_dir: PathBuf,
    pub repo_root: Option<PathBuf>,
    pub manifest: Manifest,
    pub local_overrides: LocalOverrides,
    pub store: StudioStore,
    pub secrets: Arc<dyn SecretStore>,
    pub network: NetworkHub,
    pub transfer: TransferEngine,
    pub events: EventBus,
    pub jobs: JobScheduler,
    pub auth: AuthService,
    pub signer: MediaUrlSigner,
    pub shutdown_token: CancellationToken,
    pub dictionary: Arc<RwLock<DictionaryIndex>>,
    pub assets: AssetService,
    pub models: ModelService,
    pub workflows: WorkflowDocumentStore,
    pub workflow_catalog: WorkflowCatalog,
    pub intelligence: LlmIntelligenceService,
    pub generation: GenerationService,
    pub compute: ComputeService,
    pub vision: VisionService,
    pub nsfw_queue: NsfwScanQueue,
    pub training: TrainingService,
    pub training_runner: ColabTrainingRunner,
    pub settings: SettingsService,
    pub dispatcher: JobDispatcher,
    pub(crate) vision_pool: Arc<VisionWorkerPool>,
    pub(crate) colab_provider: ColabProvider,
    pub(crate) tunnel_manager: SshTunnelManager,
}

impl AppServices {
    pub async fn resolve_comfy_target(
        &self,
        principal: &Principal,
        requested_url: Option<&str>,
    ) -> (ComfyTarget, bool) {
        let mk = |url: String, kind: &str, name: String| ComfyTarget {
            url,
            kind: kind.to_owned(),
            name,
        };
        let from_inst = |inst: InstanceDescriptor| {
            let k = format!("{:?}", inst.kind).to_ascii_lowercase();
            (
                mk(inst.url, &k, inst.name),
                inst.kind == InstanceKind::Local,
            )
        };
        if let Some(url) = requested_url.map(str::trim).filter(|s| !s.is_empty()) {
            let norm = url.trim_end_matches('/');
            if let Ok(list) = self.compute.list_instances(principal).await
                && let Some(m) = list
                    .into_iter()
                    .find(|i| i.url.trim_end_matches('/') == norm)
            {
                return from_inst(m);
            }
            return (mk(url.to_owned(), "explicit", url.to_owned()), false);
        }
        if let Ok(Some(active)) = self.compute.active_instance(principal).await {
            return from_inst(active);
        }
        (
            mk(
                self.default_local_comfy_url(),
                "local",
                "Local ComfyUI".to_owned(),
            ),
            true,
        )
    }

    pub async fn resolve_agent_scoped_target(
        &self,
        principal: &Principal,
        requested_url: Option<&str>,
    ) -> Result<ComfyTarget, ApiError> {
        let (target, is_local) = self.resolve_comfy_target(principal, requested_url).await;
        if !principal.is_owner() && !is_local {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "Agents may only target a local ComfyUI instance",
            ));
        }
        Ok(target)
    }

    #[must_use]
    pub fn default_local_comfy_url(&self) -> String {
        let (host, port) = ConfigRegistry::global().map_or_else(
            |_| {
                (
                    workbench_compute::colab_requests::default_local_comfy_host(),
                    self.local_overrides
                        .local
                        .port
                        .unwrap_or(self.manifest.local_defaults.port),
                )
            },
            |reg| reg.resolve_local_comfy_endpoint(&self.manifest, &self.local_overrides, None),
        );
        format!("http://{host}:{port}")
    }

    pub async fn workflow_schema(
        &self,
        principal: &Principal,
        name: &str,
        instance: Option<&str>,
        include_profiles: bool,
    ) -> Result<WorkflowSchema, ApiError> {
        AuthService::require_meta_read(principal).map_err(|e| e.to_api_error())?;
        let target = self
            .resolve_agent_scoped_target(principal, instance)
            .await?;
        let timeout = ConfigRegistry::duration_secs("comfyHttpTimeoutSecs", 30);
        let object_info = self
            .generation
            .comfy_client()
            .object_info_with_timeout(&target.url, timeout)
            .await
            .ok();
        self.workflow_catalog
            .build_schema(principal, name, object_info.as_ref(), include_profiles)
            .map_err(|e| e.to_api_error())
    }
}

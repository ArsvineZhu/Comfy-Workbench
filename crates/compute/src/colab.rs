use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ColabAuthCompleteParams, ColabAuthStartResult, ColabAuthState, ColabAuthStatusResult,
    ColabClearSshParams, ColabClearSshResult, ColabDriveParams, ColabDriveResult, ColabExecParams,
    ColabExecResult, ColabKernelDeleteParams, ColabKernelDeleteResult, ColabKernelListParams,
    ColabKernelListResult, ColabKernelStartBgParams, ColabKernelStartBgResult, ColabOkResult,
    ColabSessionCreateParams, ColabSessionCreateResult, ColabSessionStopParams,
    ColabSessionStopResult, ColabSessionsListResult, ColabUploadChunkedParams,
    ColabUploadChunkedResult, ColabUsageResult, ColabVisionBatchParams, ColabVisionBatchResult,
    InstanceDescriptor, InstanceKind, JobId, JobInputPrompt, PromptReplyParams,
    PromptRequestParams,
};
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::process::{
    JsonRpcCallbacks, JsonRpcProcess, ProcessOwnership, SpawnConfig,
};

use crate::provider::{
    BoxFuture, ColabCallOptions, ColabRemoteOps, ComputeError, ComputeProvider, LogCallback,
    PromptCallback, probe_loopback_model_counts, probe_loopback_system_stats,
};
use crate::ssh_tunnel::SshTunnelManager;

const CANCEL_GRACE: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct ColabWorkerConfig {
    pub python_program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
}

impl Default for ColabWorkerConfig {
    fn default() -> Self {
        Self::python_module("python")
    }
}

impl ColabWorkerConfig {
    pub fn python_module(python_program: impl Into<PathBuf>) -> Self {
        let mut env = BTreeMap::new();
        env.insert("PYTHONUTF8".to_owned(), "1".to_owned());
        env.insert("PYTHONUNBUFFERED".to_owned(), "1".to_owned());
        Self {
            python_program: python_program.into(),
            args: vec!["-m".to_owned(), "workbench_worker.colab_worker".to_owned()],
            cwd: None,
            env,
        }
    }

    pub fn into_spawn_config(&self) -> SpawnConfig {
        let mut cfg = SpawnConfig::new(&self.python_program)
            .args(self.args.clone())
            .ownership(ProcessOwnership::Managed);
        if let Some(cwd) = &self.cwd {
            cfg = cfg.cwd(cwd);
        }
        for (k, v) in &self.env {
            cfg = cfg.env(k, v);
        }
        cfg
    }
}

/// Bridges worker `$/prompt_request` notifications through `JobScheduler::request_input`
/// (`JobStatus::WaitingInput`) and returns the user's `PromptReplyParams` via `$/prompt_reply`.
pub fn job_prompt_callback(jobs: JobScheduler, job_id: JobId) -> PromptCallback {
    Arc::new(move |req: PromptRequestParams| {
        let jobs = jobs.clone();
        let job_id = job_id.clone();
        Box::pin(async move {
            let prompt = JobInputPrompt {
                prompt_id: req.prompt_id.clone(),
                kind: req.kind,
                prompt: req.prompt,
                url: req.url,
            };
            if let Ok(waiter) = jobs.request_input(&job_id, prompt)
                && let Ok(mut reply) = waiter.await
            {
                if reply.prompt_id.is_empty() {
                    reply.prompt_id = req.prompt_id;
                }
                return reply;
            }
            PromptReplyParams {
                prompt_id: req.prompt_id,
                reply: String::new(),
                cancelled: true,
            }
        })
    })
}

#[derive(Clone)]
pub struct ColabProvider {
    config: ColabWorkerConfig,
    network: NetworkHub,
    tunnel: SshTunnelManager,
    worker: Arc<AsyncMutex<Option<Arc<JsonRpcProcess>>>>,
    prompt_slot: Arc<Mutex<Option<PromptCallback>>>,
    log_slot: Arc<Mutex<Option<LogCallback>>>,
}

impl ColabProvider {
    pub fn new(config: ColabWorkerConfig, network: NetworkHub, tunnel: SshTunnelManager) -> Self {
        Self {
            config,
            network,
            tunnel,
            worker: Arc::new(AsyncMutex::new(None)),
            prompt_slot: Arc::new(Mutex::new(None)),
            log_slot: Arc::new(Mutex::new(None)),
        }
    }

    pub(crate) fn network(&self) -> &NetworkHub {
        &self.network
    }

    pub async fn auth_status(
        &self,
        cancel: CancellationToken,
    ) -> Result<ColabAuthState, ComputeError> {
        let raw: ColabAuthStatusResult = self
            .call_rpc("colab.auth.status", &serde_json::json!({}), cancel, None)
            .await?;
        Ok(ColabAuthState {
            authenticated: raw.authenticated,
            account: raw.account,
            error: raw.error,
        })
    }

    pub async fn auth_start(
        &self,
        cancel: CancellationToken,
    ) -> Result<ColabAuthStartResult, ComputeError> {
        self.call_rpc("colab.auth.start", &serde_json::json!({}), cancel, None)
            .await
    }

    pub async fn auth_complete(
        &self,
        params: ColabAuthCompleteParams,
        cancel: CancellationToken,
    ) -> Result<ColabOkResult, ComputeError> {
        self.call_rpc("colab.auth.complete", &params, cancel, None)
            .await
    }

    pub async fn auth_logout(
        &self,
        cancel: CancellationToken,
    ) -> Result<ColabOkResult, ComputeError> {
        self.call_rpc("colab.auth.logout", &serde_json::json!({}), cancel, None)
            .await
    }

    pub async fn usage(&self, cancel: CancellationToken) -> Result<ColabUsageResult, ComputeError> {
        self.call_rpc("colab.sessions.usage", &serde_json::json!({}), cancel, None)
            .await
    }

    pub async fn shutdown_worker(&self) -> Result<(), ComputeError> {
        let existing = {
            let mut guard = self.worker.lock().await;
            guard.take()
        };
        if let Some(proc) = existing {
            proc.shutdown(Duration::from_secs(2)).await?;
        }
        Ok(())
    }

    async fn ensure_worker(&self) -> Result<Arc<JsonRpcProcess>, ComputeError> {
        let mut guard = self.worker.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(Arc::clone(existing));
        }

        let prompt_slot = Arc::clone(&self.prompt_slot);
        let log_slot = Arc::clone(&self.log_slot);
        let callbacks = JsonRpcCallbacks {
            on_progress: None,
            on_log: Some(Arc::new(move |entry| {
                let cb = log_slot.lock().ok().and_then(|g| g.clone());
                if let Some(f) = cb {
                    f(entry.message);
                }
            })),
            on_prompt: Some(Arc::new(move |req| {
                let cb = prompt_slot.lock().ok().and_then(|g| g.clone());
                Box::pin(async move {
                    if let Some(f) = cb {
                        f(req).await
                    } else {
                        PromptReplyParams {
                            prompt_id: req.prompt_id,
                            reply: String::new(),
                            cancelled: true,
                        }
                    }
                })
            })),
            on_stderr: None,
        };

        let proc = Arc::new(JsonRpcProcess::spawn(
            &self.config.into_spawn_config(),
            callbacks,
        )?);
        *guard = Some(Arc::clone(&proc));
        Ok(proc)
    }

    async fn call_rpc<P, R>(
        &self,
        method: &str,
        params: &P,
        cancel: CancellationToken,
        opts: Option<&ColabCallOptions>,
    ) -> Result<R, ComputeError>
    where
        P: Serialize + Sync,
        R: DeserializeOwned,
    {
        let proc = self.ensure_worker().await?;
        let _guard = CallbackSlotGuard::install(&self.prompt_slot, &self.log_slot, opts);
        let result = proc.call(method, params, cancel, CANCEL_GRACE).await;
        if matches!(
            result,
            Err(workbench_platform::process::RpcClientError::WorkerExited
                | workbench_platform::process::RpcClientError::TransportClosed)
        ) {
            let mut guard = self.worker.lock().await;
            *guard = None;
        }
        Ok(result?)
    }
}

struct CallbackSlotGuard {
    prompt_slot: Arc<Mutex<Option<PromptCallback>>>,
    log_slot: Arc<Mutex<Option<LogCallback>>>,
    active: bool,
}

impl CallbackSlotGuard {
    fn install(
        prompt_slot: &Arc<Mutex<Option<PromptCallback>>>,
        log_slot: &Arc<Mutex<Option<LogCallback>>>,
        opts: Option<&ColabCallOptions>,
    ) -> Self {
        let Some(o) = opts else {
            return Self {
                prompt_slot: Arc::clone(prompt_slot),
                log_slot: Arc::clone(log_slot),
                active: false,
            };
        };
        if let Ok(mut p) = prompt_slot.lock() {
            (*p).clone_from(&o.on_prompt);
        }
        if let Ok(mut l) = log_slot.lock() {
            (*l).clone_from(&o.on_log);
        }
        Self {
            prompt_slot: Arc::clone(prompt_slot),
            log_slot: Arc::clone(log_slot),
            active: true,
        }
    }
}

impl Drop for CallbackSlotGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Ok(mut p) = self.prompt_slot.lock() {
            *p = None;
        }
        if let Ok(mut l) = self.log_slot.lock() {
            *l = None;
        }
    }
}

impl ColabRemoteOps for ColabProvider {
    fn list_sessions(
        &self,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionsListResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.sessions.list", &serde_json::json!({}), cancel, None)
                .await
        })
    }

    fn create_session(
        &self,
        params: ColabSessionCreateParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabSessionCreateResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc(
                "colab.sessions.create",
                &params,
                opts.cancel.clone(),
                Some(&opts),
            )
            .await
        })
    }

    fn stop_session(
        &self,
        params: ColabSessionStopParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionStopResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.sessions.stop", &params, cancel, None)
                .await
        })
    }

    fn check_drive(
        &self,
        params: ColabDriveParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.drive.check", &params, cancel, None)
                .await
        })
    }

    fn mount_drive(
        &self,
        params: ColabDriveParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc(
                "colab.drive.mount",
                &params,
                opts.cancel.clone(),
                Some(&opts),
            )
            .await
        })
    }

    fn exec_script(
        &self,
        params: ColabExecParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabExecResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.exec", &params, opts.cancel.clone(), Some(&opts))
                .await
        })
    }

    fn upload_chunked(
        &self,
        params: ColabUploadChunkedParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabUploadChunkedResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc(
                "colab.upload_chunked",
                &params,
                opts.cancel.clone(),
                Some(&opts),
            )
            .await
        })
    }

    fn list_kernels(
        &self,
        params: ColabKernelListParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelListResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.kernel.list", &params, cancel, None)
                .await
        })
    }

    fn delete_kernel(
        &self,
        params: ColabKernelDeleteParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelDeleteResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.kernel.delete", &params, cancel, None)
                .await
        })
    }

    fn start_bg_kernel(
        &self,
        params: ColabKernelStartBgParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelStartBgResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.kernel.start_bg", &params, cancel, None)
                .await
        })
    }

    fn vision_batch(
        &self,
        params: ColabVisionBatchParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabVisionBatchResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc(
                "colab.vision_batch",
                &params,
                opts.cancel.clone(),
                Some(&opts),
            )
            .await
        })
    }

    fn clear_ssh_sessions(
        &self,
        params: ColabClearSshParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabClearSshResult, ComputeError>> {
        Box::pin(async move {
            self.call_rpc("colab.clear_ssh_sessions", &params, cancel, None)
                .await
        })
    }
}

impl ComputeProvider for ColabProvider {
    fn kind(&self) -> InstanceKind {
        InstanceKind::Colab
    }

    fn discover_instances(&self) -> BoxFuture<'_, Result<Vec<InstanceDescriptor>, ComputeError>> {
        Box::pin(async move {
            let status = self.tunnel.status().await;
            let Some(url) = status.url else {
                return Ok(Vec::new());
            };
            let desc = self.health_probe(&url).await?;
            Ok(vec![desc])
        })
    }

    fn health_probe(&self, url: &str) -> BoxFuture<'_, Result<InstanceDescriptor, ComputeError>> {
        let target_url = url.trim_end_matches('/').to_owned();
        Box::pin(async move {
            let status = self.tunnel.status().await;
            let session = status.session.unwrap_or_else(|| "colab".to_owned());
            let (online, hardware, checkpoint_count, lora_count) =
                match probe_loopback_system_stats(&self.network, &target_url, PROBE_TIMEOUT).await {
                    Some(hw) => {
                        let (ckpts, loras) =
                            probe_loopback_model_counts(&self.network, &target_url, PROBE_TIMEOUT)
                                .await;
                        (true, hw, ckpts, loras)
                    }
                    None => (false, Vec::new(), None, None),
                };
            Ok(InstanceDescriptor {
                id: format!("colab:{session}"),
                kind: InstanceKind::Colab,
                name: format!("Colab ({session})"),
                url: target_url,
                online,
                managed: status.active,
                session_name: Some(session),
                hardware,
                checkpoint_count,
                lora_count,
            })
        })
    }
}

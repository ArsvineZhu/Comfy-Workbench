use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    CvExtractCharacterColorsParams, CvExtractCharacterColorsResult, VisionDetectWatermarksParams,
    VisionDetectWatermarksResult, VisionOklabParams, VisionOklabResult, VisionSubjectMaskParams,
    VisionSubjectMaskResult, VisionTagParams, VisionTagResult, VisionUnloadParams,
    VisionUnloadResult,
};
use workbench_platform::process::{
    JsonRpcCallbacks, JsonRpcProcess, ProcessOwnership, RpcClientError, SpawnConfig,
};

use crate::error::VisionError;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_mins(5);
const DEFAULT_CV_TIMEOUT: Duration = Duration::from_secs(12);
const DEFAULT_CANCEL_GRACE: Duration = Duration::from_secs(2);
const DEFAULT_SHUTDOWN_GRACE: Duration = Duration::from_secs(3);

/// Abstract RPC interface for the two isolated Python vision workers (mockable in unit tests).
pub trait VisionWorkerOps: Send + Sync {
    fn tag(
        &self,
        params: VisionTagParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionTagResult, VisionError>>;

    fn subject_mask(
        &self,
        params: VisionSubjectMaskParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionSubjectMaskResult, VisionError>>;

    fn detect_watermarks(
        &self,
        params: VisionDetectWatermarksParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionDetectWatermarksResult, VisionError>>;

    fn oklab(
        &self,
        params: VisionOklabParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionOklabResult, VisionError>>;

    fn unload(
        &self,
        params: VisionUnloadParams,
    ) -> BoxFuture<'_, Result<VisionUnloadResult, VisionError>>;

    fn extract_character_colors(
        &self,
        params: CvExtractCharacterColorsParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<CvExtractCharacterColorsResult, VisionError>>;
}

#[derive(Debug, Clone)]
pub struct VisionWorkerConfig {
    pub python_exe: PathBuf,
    pub python_path: Option<PathBuf>,
    pub cwd: Option<PathBuf>,
    pub vision_args: Vec<String>,
    pub cv_args: Vec<String>,
    pub vision_idle_timeout: Duration,
    pub cv_timeout: Duration,
    pub cancel_grace: Duration,
}

impl VisionWorkerConfig {
    pub fn new(python_exe: impl Into<PathBuf>) -> Self {
        Self {
            python_exe: python_exe.into(),
            python_path: None,
            cwd: None,
            vision_args: vec!["-m".to_owned(), "workbench_worker.vision_worker".to_owned()],
            cv_args: vec!["-m".to_owned(), "workbench_worker.cv_worker".to_owned()],
            vision_idle_timeout: DEFAULT_IDLE_TIMEOUT,
            cv_timeout: DEFAULT_CV_TIMEOUT,
            cancel_grace: DEFAULT_CANCEL_GRACE,
        }
    }

    pub fn with_python_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.python_path = Some(path.into());
        self
    }

    pub fn with_cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn with_cv_timeout(mut self, timeout: Duration) -> Self {
        self.cv_timeout = timeout;
        self
    }

    pub fn with_cv_args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.cv_args = args.into_iter().map(Into::into).collect();
        self
    }

    fn build_spawn_config(&self, args: &[String], single_thread_blas: bool) -> SpawnConfig {
        let mut cfg = SpawnConfig::new(&self.python_exe)
            .args(args.iter().cloned())
            .ownership(ProcessOwnership::Managed)
            .env("PYTHONUTF8", "1")
            .env("PYTHONUNBUFFERED", "1");
        if let Some(ref cwd) = self.cwd {
            cfg = cfg.cwd(cwd);
        }
        if let Some(ref py_path) = self.python_path {
            cfg = cfg.env("PYTHONPATH", py_path.to_string_lossy().into_owned());
        }
        if single_thread_blas {
            cfg = cfg
                .env("OPENBLAS_NUM_THREADS", "1")
                .env("OMP_NUM_THREADS", "1");
        }
        cfg
    }
}

async fn format_worker_exit_error(proc: &JsonRpcProcess, err: RpcClientError) -> VisionError {
    if matches!(
        err,
        RpcClientError::WorkerExited | RpcClientError::TransportClosed
    ) {
        for _ in 0..10 {
            let lines = proc.stderr_tail();
            if lines.iter().any(|l| !l.trim().is_empty()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let tail: Vec<String> = proc
            .stderr_tail()
            .into_iter()
            .rev()
            .filter(|line| !line.trim().is_empty())
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        if !tail.is_empty() {
            return VisionError::Internal(format!(
                "worker exited before responding: {}",
                tail.join(" | ")
            ));
        }
    }
    VisionError::Rpc(err)
}

/// Supervises the warm resident `vision-worker` and isolated single-flight `cv-worker`.
pub struct VisionWorkerPool {
    config: VisionWorkerConfig,
    vision_proc: AsyncMutex<Option<Arc<JsonRpcProcess>>>,
    cv_slot: AsyncMutex<()>,
    cv_proc: AsyncMutex<Option<Arc<JsonRpcProcess>>>,
}

impl VisionWorkerPool {
    pub fn new(config: VisionWorkerConfig) -> Self {
        Self {
            config,
            vision_proc: AsyncMutex::new(None),
            cv_slot: AsyncMutex::new(()),
            cv_proc: AsyncMutex::new(None),
        }
    }

    async fn get_or_spawn_vision(&self) -> Result<Arc<JsonRpcProcess>, VisionError> {
        let mut guard = self.vision_proc.lock().await;
        if let Some(proc) = guard.as_ref() {
            return Ok(Arc::clone(proc));
        }
        let spawn_cfg = self
            .config
            .build_spawn_config(&self.config.vision_args, false);
        let proc = Arc::new(JsonRpcProcess::spawn(
            &spawn_cfg,
            JsonRpcCallbacks::default(),
        )?);
        *guard = Some(Arc::clone(&proc));
        Ok(proc)
    }

    async fn discard_vision(&self, target: &Arc<JsonRpcProcess>) {
        let removed = {
            let mut guard = self.vision_proc.lock().await;
            if guard.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, target)) {
                guard.take()
            } else {
                None
            }
        };
        if let Some(proc) = removed {
            let _ = proc.kill().await;
        }
    }

    async fn call_vision<P, R>(
        &self,
        method: &str,
        params: &P,
        cancel: CancellationToken,
    ) -> Result<R, VisionError>
    where
        P: Serialize + Sync,
        R: DeserializeOwned,
    {
        let proc = self.get_or_spawn_vision().await?;
        match proc
            .call::<P, R>(method, params, cancel, self.config.cancel_grace)
            .await
        {
            Ok(result) => Ok(result),
            Err(err) if err.is_cancelled() => Err(VisionError::Cancelled),
            Err(err @ (RpcClientError::WorkerExited | RpcClientError::TransportClosed)) => {
                let formatted = format_worker_exit_error(&proc, err).await;
                self.discard_vision(&proc).await;
                Err(formatted)
            }
            Err(err) => Err(VisionError::Rpc(err)),
        }
    }

    async fn get_or_spawn_cv(&self) -> Result<Arc<JsonRpcProcess>, VisionError> {
        let mut guard = self.cv_proc.lock().await;
        if let Some(proc) = guard.as_ref() {
            return Ok(Arc::clone(proc));
        }
        let spawn_cfg = self.config.build_spawn_config(&self.config.cv_args, true);
        let proc = Arc::new(JsonRpcProcess::spawn(
            &spawn_cfg,
            JsonRpcCallbacks::default(),
        )?);
        *guard = Some(Arc::clone(&proc));
        Ok(proc)
    }

    async fn discard_cv(&self, target: &Arc<JsonRpcProcess>) {
        let removed = {
            let mut guard = self.cv_proc.lock().await;
            if guard.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, target)) {
                guard.take()
            } else {
                None
            }
        };
        if let Some(proc) = removed {
            let _ = proc.kill().await;
        }
    }

    /// Reap the warm `vision-worker` if it has been idle longer than `vision_idle_timeout`.
    pub async fn reap_idle_vision(&self) -> Result<bool, VisionError> {
        let to_stop = {
            let mut guard = self.vision_proc.lock().await;
            if guard
                .as_ref()
                .is_some_and(|p| p.last_activity_elapsed() >= self.config.vision_idle_timeout)
            {
                guard.take()
            } else {
                None
            }
        };
        if let Some(proc) = to_stop {
            proc.shutdown(DEFAULT_SHUTDOWN_GRACE).await?;
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn shutdown(&self) -> Result<(), VisionError> {
        let vision = self.vision_proc.lock().await.take();
        let cv = self.cv_proc.lock().await.take();
        if let Some(proc) = vision {
            proc.shutdown(DEFAULT_SHUTDOWN_GRACE).await?;
        }
        if let Some(proc) = cv {
            proc.shutdown(DEFAULT_SHUTDOWN_GRACE).await?;
        }
        Ok(())
    }
}

impl VisionWorkerOps for VisionWorkerPool {
    fn tag(
        &self,
        params: VisionTagParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionTagResult, VisionError>> {
        Box::pin(async move { self.call_vision("vision.tag", &params, cancel).await })
    }

    fn subject_mask(
        &self,
        params: VisionSubjectMaskParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionSubjectMaskResult, VisionError>> {
        Box::pin(async move {
            self.call_vision("vision.subject_mask", &params, cancel)
                .await
        })
    }

    fn detect_watermarks(
        &self,
        params: VisionDetectWatermarksParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionDetectWatermarksResult, VisionError>> {
        Box::pin(async move {
            self.call_vision("vision.detect_watermarks", &params, cancel)
                .await
        })
    }

    fn oklab(
        &self,
        params: VisionOklabParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionOklabResult, VisionError>> {
        Box::pin(async move { self.call_vision("vision.oklab", &params, cancel).await })
    }

    fn unload(
        &self,
        params: VisionUnloadParams,
    ) -> BoxFuture<'_, Result<VisionUnloadResult, VisionError>> {
        Box::pin(async move {
            let existing = self.vision_proc.lock().await.clone();
            let Some(proc) = existing else {
                return Ok(VisionUnloadResult {
                    unloaded: Vec::new(),
                });
            };
            match proc
                .call::<VisionUnloadParams, VisionUnloadResult>(
                    "vision.unload",
                    &params,
                    CancellationToken::new(),
                    self.config.cancel_grace,
                )
                .await
            {
                Ok(res) => Ok(res),
                Err(err @ (RpcClientError::WorkerExited | RpcClientError::TransportClosed)) => {
                    self.discard_vision(&proc).await;
                    Err(VisionError::Rpc(err))
                }
                Err(err) => Err(VisionError::Rpc(err)),
            }
        })
    }

    fn extract_character_colors(
        &self,
        params: CvExtractCharacterColorsParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<CvExtractCharacterColorsResult, VisionError>> {
        Box::pin(async move {
            let _slot = self.cv_slot.lock().await;
            let proc = self.get_or_spawn_cv().await?;
            let call_cancel = cancel.child_token();
            let call_fut = proc
                .call::<CvExtractCharacterColorsParams, CvExtractCharacterColorsResult>(
                    "cv.extract_character_colors",
                    &params,
                    call_cancel.clone(),
                    Duration::from_millis(250),
                );

            match tokio::time::timeout(self.config.cv_timeout, call_fut).await {
                Ok(Ok(result)) => Ok(result),
                Ok(Err(err)) if err.is_cancelled() => {
                    self.discard_cv(&proc).await;
                    Err(VisionError::Cancelled)
                }
                Ok(Err(err)) => {
                    let formatted = format_worker_exit_error(&proc, err).await;
                    self.discard_cv(&proc).await;
                    Err(formatted)
                }
                Err(_elapsed) => {
                    call_cancel.cancel();
                    self.discard_cv(&proc).await;
                    Err(VisionError::Timeout(format!(
                        "cv-worker exceeded {:?} timeout and was restarted",
                        self.config.cv_timeout
                    )))
                }
            }
        })
    }
}

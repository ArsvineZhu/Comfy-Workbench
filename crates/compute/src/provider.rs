use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use thiserror::Error;
use tokio_util::sync::CancellationToken;
use workbench_auth::AuthError;
use workbench_contracts::{
    ApiError, ColabClearSshParams, ColabClearSshResult, ColabDriveParams, ColabDriveResult,
    ColabExecParams, ColabExecResult, ColabKernelDeleteParams, ColabKernelDeleteResult,
    ColabKernelListParams, ColabKernelListResult, ColabKernelStartBgParams,
    ColabKernelStartBgResult, ColabSessionCreateParams, ColabSessionCreateResult,
    ColabSessionStopParams, ColabSessionStopResult, ColabSessionsListResult,
    ColabUploadChunkedParams, ColabUploadChunkedResult, ColabVisionBatchParams,
    ColabVisionBatchResult, ErrorCode, InstanceDescriptor, InstanceHardware, InstanceKind,
    PromptReplyParams, PromptRequestParams, WorkerErrorCode,
};
use workbench_platform::jobs::JobError;
use workbench_platform::network::NetworkHub;
use workbench_platform::process::{ProcessError, RpcClientError};
use workbench_platform::store::StoreError;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type PromptCallback =
    Arc<dyn Fn(PromptRequestParams) -> BoxFuture<'static, PromptReplyParams> + Send + Sync>;
pub type LogCallback = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Debug, Error)]
pub enum ComputeError {
    #[error("invalid argument: {0}")]
    InvalidInput(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("job error: {0}")]
    Job(#[from] JobError),
    #[error("process error: {0}")]
    Process(#[from] ProcessError),
    #[error("rpc error: {0}")]
    Rpc(#[from] RpcClientError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("cancelled")]
    Cancelled,
    #[error("{0}")]
    Internal(String),
}

impl ComputeError {
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled) || matches!(self, Self::Rpc(rpc) if rpc.is_cancelled())
    }

    pub fn is_gpu_unavailable(&self) -> bool {
        matches!(
            self,
            Self::Rpc(rpc) if rpc.worker_error_code() == Some(WorkerErrorCode::GpuUnavailable)
        )
    }

    pub fn to_api_error(&self) -> ApiError {
        if self.is_cancelled() {
            return ApiError::new(ErrorCode::Cancelled, "Compute operation cancelled");
        }
        match self {
            Self::Auth(err) => err.to_api_error(),
            Self::InvalidInput(msg) => ApiError::new(ErrorCode::BadRequest, msg.clone()),
            Self::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
            Self::Cancelled | Self::Rpc(RpcClientError::Cancelled) => {
                ApiError::new(ErrorCode::Cancelled, "Compute operation cancelled")
            }
            Self::Rpc(rpc) if rpc.worker_error_code() == Some(WorkerErrorCode::InvalidInput) => {
                ApiError::new(ErrorCode::BadRequest, rpc.to_string())
            }
            Self::Rpc(err) => {
                ApiError::new(ErrorCode::UpstreamError, err.to_string()).retryable(true)
            }
            Self::Store(_) | Self::Job(_) | Self::Process(_) | Self::Io(_) | Self::Internal(_) => {
                ApiError::new(ErrorCode::InternalError, self.to_string())
            }
        }
    }
}

#[derive(Clone, Default)]
pub struct ColabCallOptions {
    pub cancel: CancellationToken,
    pub on_prompt: Option<PromptCallback>,
    pub on_log: Option<LogCallback>,
}

/// Abstract ComfyUI runtime discovery & health probe interface.
pub trait ComputeProvider: Send + Sync {
    fn kind(&self) -> InstanceKind;

    fn discover_instances(&self) -> BoxFuture<'_, Result<Vec<InstanceDescriptor>, ComputeError>>;

    fn health_probe(&self, url: &str) -> BoxFuture<'_, Result<InstanceDescriptor, ComputeError>>;
}

/// Abstract remote Colab transport implemented by `ColabProvider` and mockable in tests.
pub trait ColabRemoteOps: Send + Sync {
    fn list_sessions(
        &self,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionsListResult, ComputeError>>;

    fn create_session(
        &self,
        params: ColabSessionCreateParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabSessionCreateResult, ComputeError>>;

    fn stop_session(
        &self,
        params: ColabSessionStopParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionStopResult, ComputeError>>;

    fn check_drive(
        &self,
        params: ColabDriveParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>>;

    fn mount_drive(
        &self,
        params: ColabDriveParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>>;

    fn exec_script(
        &self,
        params: ColabExecParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabExecResult, ComputeError>>;

    fn upload_chunked(
        &self,
        params: ColabUploadChunkedParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabUploadChunkedResult, ComputeError>>;

    fn list_kernels(
        &self,
        params: ColabKernelListParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelListResult, ComputeError>>;

    fn delete_kernel(
        &self,
        params: ColabKernelDeleteParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelDeleteResult, ComputeError>>;

    fn start_bg_kernel(
        &self,
        params: ColabKernelStartBgParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelStartBgResult, ComputeError>>;

    fn vision_batch(
        &self,
        params: ColabVisionBatchParams,
        opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabVisionBatchResult, ComputeError>>;

    fn clear_ssh_sessions(
        &self,
        params: ColabClearSshParams,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabClearSshResult, ComputeError>>;
}

/// Probes ComfyUI `/system_stats` over `NetworkHub::loopback()` (always `.no_proxy()`)
/// and extracts structured hardware descriptors.
pub async fn probe_loopback_system_stats(
    network: &NetworkHub,
    base_url: &str,
    timeout: Duration,
) -> Option<Vec<InstanceHardware>> {
    let url = format!("{}/system_stats", base_url.trim_end_matches('/'));
    let resp = network
        .loopback()
        .get(&url)
        .timeout(timeout)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    Some(parse_hardware_from_stats(&body))
}

pub fn parse_hardware_from_stats(stats: &Value) -> Vec<InstanceHardware> {
    let Some(devices) = stats.get("devices").and_then(Value::as_array) else {
        return Vec::new();
    };
    devices
        .iter()
        .map(|dev| InstanceHardware {
            name: dev
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned(),
            device_type: dev
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned(),
            vram_total_bytes: dev.get("vram_total").and_then(Value::as_u64),
            vram_free_bytes: dev.get("vram_free").and_then(Value::as_u64),
        })
        .collect()
}

/// Probes ComfyUI `/object_info` with a short timeout to extract checkpoint and LoRA counts.
/// Returns `(None, None)` when ComfyUI is unreachable or `/object_info` is unavailable.
pub async fn probe_loopback_model_counts(
    network: &NetworkHub,
    base_url: &str,
    timeout: Duration,
) -> (Option<u32>, Option<u32>) {
    let url = format!("{}/object_info", base_url.trim_end_matches('/'));
    let Ok(resp) = network.loopback().get(&url).timeout(timeout).send().await else {
        return (None, None);
    };
    if !resp.status().is_success() {
        return (None, None);
    }
    let Ok(body) = resp.json::<Value>().await else {
        return (None, None);
    };
    parse_model_counts_from_object_info(&body)
}

pub fn parse_model_counts_from_object_info(info: &Value) -> (Option<u32>, Option<u32>) {
    let Some(map) = info.as_object() else {
        return (None, None);
    };
    let count_choices = |node_names: &[&str], input_key: &str| -> Option<u32> {
        let mut names = std::collections::BTreeSet::new();
        let mut found_node = false;
        for node_name in node_names {
            let Some(node) = map.get(*node_name) else {
                continue;
            };
            found_node = true;
            for section in ["required", "optional"] {
                if let Some(arr) = node
                    .pointer(&format!("/input/{section}/{input_key}/0"))
                    .and_then(Value::as_array)
                {
                    for item in arr {
                        if let Some(s) = item.as_str().map(str::trim)
                            && !s.is_empty()
                            && !s.eq_ignore_ascii_case("none")
                        {
                            names.insert(s.to_owned());
                        }
                    }
                }
            }
        }
        found_node.then(|| u32::try_from(names.len()).unwrap_or(u32::MAX))
    };
    let checkpoints = count_choices(&["CheckpointLoaderSimple", "CheckpointLoader"], "ckpt_name");
    let loras = count_choices(&["LoraLoader", "LoraLoaderModelOnly"], "lora_name");
    (checkpoints, loras)
}

#[cfg(test)]
mod tests {
    use workbench_contracts::{ErrorCode, RpcError, RpcErrorData, WorkerErrorCode};
    use workbench_platform::process::RpcClientError;

    use super::ComputeError;

    #[test]
    fn rpc_invalid_input_maps_to_non_retryable_bad_request() {
        let err = ComputeError::Rpc(RpcClientError::Remote {
            code: -32602,
            message: "Unknown session id".to_owned(),
            error: RpcError {
                code: -32602,
                message: "Unknown session id".to_owned(),
                data: Some(RpcErrorData {
                    error_code: WorkerErrorCode::InvalidInput,
                    details: None,
                }),
            },
        });
        let api_err = err.to_api_error();
        assert_eq!(api_err.code, ErrorCode::BadRequest);
        assert!(!api_err.retryable);
        assert!(api_err.message.contains("Unknown session id"));
    }

    #[test]
    fn rpc_transient_network_remains_retryable_upstream_error() {
        let err = ComputeError::Rpc(RpcClientError::Remote {
            code: -32000,
            message: "Colab proxy reset".to_owned(),
            error: RpcError {
                code: -32000,
                message: "Colab proxy reset".to_owned(),
                data: Some(RpcErrorData {
                    error_code: WorkerErrorCode::TransientNetwork,
                    details: None,
                }),
            },
        });
        let api_err = err.to_api_error();
        assert_eq!(api_err.code, ErrorCode::UpstreamError);
        assert!(api_err.retryable);
    }
}

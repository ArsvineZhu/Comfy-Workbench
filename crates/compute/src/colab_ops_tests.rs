#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ColabClearSshParams, ColabClearSshResult, ColabDriveParams, ColabDriveResult, ColabExecParams,
    ColabExecResult, ColabKernelDeleteParams, ColabKernelDeleteResult, ColabKernelListParams,
    ColabKernelListResult, ColabKernelStartBgParams, ColabKernelStartBgResult,
    ColabSessionCreateParams, ColabSessionCreateResult, ColabSessionInfo, ColabSessionStopParams,
    ColabSessionStopResult, ColabSessionsListResult, ColabUploadChunkedParams,
    ColabUploadChunkedResult, ColabVisionBatchParams, ColabVisionBatchResult, JobKind, JobPayload,
    Principal, RpcError, RpcErrorData, WorkerErrorCode,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::process::RpcClientError;
use workbench_platform::store::StudioStore;

use super::*;
use crate::provider::BoxFuture;

struct MockGpuRetryOps {
    fail_attempts: usize,
    calls: AtomicUsize,
}

impl ColabRemoteOps for MockGpuRetryOps {
    fn list_sessions(
        &self,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionsListResult, ComputeError>> {
        Box::pin(async { Ok(ColabSessionsListResult { sessions: vec![] }) })
    }

    fn create_session(
        &self,
        params: ColabSessionCreateParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabSessionCreateResult, ComputeError>> {
        let attempt = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        Box::pin(async move {
            if attempt <= self.fail_attempts {
                return Err(ComputeError::Rpc(RpcClientError::Remote {
                    code: -32000,
                    message: "Colab returned HTTP 503; L4 is temporarily unavailable.".to_owned(),
                    error: RpcError {
                        code: -32000,
                        message: "Colab returned HTTP 503; L4 is temporarily unavailable."
                            .to_owned(),
                        data: Some(RpcErrorData {
                            error_code: WorkerErrorCode::GpuUnavailable,
                            details: None,
                        }),
                    },
                }));
            }
            Ok(ColabSessionCreateResult {
                session: ColabSessionInfo {
                    name: params.session,
                    endpoint: "m-l4-retry".to_owned(),
                    hardware: "NVIDIA L4".to_owned(),
                    shape: "STANDARD".to_owned(),
                    variant: "GPU".to_owned(),
                    is_tracked: true,
                },
            })
        })
    }

    fn stop_session(
        &self,
        _params: ColabSessionStopParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionStopResult, ComputeError>> {
        Box::pin(async { Ok(ColabSessionStopResult { stopped: true }) })
    }

    fn check_drive(
        &self,
        _params: ColabDriveParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        Box::pin(async { Ok(ColabDriveResult { mounted: true }) })
    }

    fn mount_drive(
        &self,
        _params: ColabDriveParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        Box::pin(async { Ok(ColabDriveResult { mounted: true }) })
    }

    fn exec_script(
        &self,
        _params: ColabExecParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabExecResult, ComputeError>> {
        Box::pin(async {
            Ok(ColabExecResult {
                exit_code: 0,
                output: String::new(),
            })
        })
    }

    fn upload_chunked(
        &self,
        _params: ColabUploadChunkedParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabUploadChunkedResult, ComputeError>> {
        Box::pin(async {
            Ok(ColabUploadChunkedResult {
                part_paths: vec![],
                used_ssh_fallback: false,
            })
        })
    }

    fn list_kernels(
        &self,
        _params: ColabKernelListParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelListResult, ComputeError>> {
        Box::pin(async { Ok(ColabKernelListResult { kernels: vec![] }) })
    }

    fn delete_kernel(
        &self,
        _params: ColabKernelDeleteParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelDeleteResult, ComputeError>> {
        Box::pin(async { Ok(ColabKernelDeleteResult { deleted: true }) })
    }

    fn start_bg_kernel(
        &self,
        _params: ColabKernelStartBgParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelStartBgResult, ComputeError>> {
        Box::pin(async {
            Ok(ColabKernelStartBgResult {
                kernel_id: "k1".to_owned(),
                output: String::new(),
            })
        })
    }

    fn vision_batch(
        &self,
        _params: ColabVisionBatchParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabVisionBatchResult, ComputeError>> {
        Box::pin(async {
            Ok(ColabVisionBatchResult {
                session: "comfy-l4".to_owned(),
                results: BTreeMap::new(),
            })
        })
    }

    fn clear_ssh_sessions(
        &self,
        _params: ColabClearSshParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabClearSshResult, ComputeError>> {
        Box::pin(async { Ok(ColabClearSshResult { cleared: 0 }) })
    }
}

#[tokio::test]
async fn create_session_retries_http_503_and_exhausts_cleanly() {
    let store = StudioStore::open_in_memory().unwrap();
    let jobs = JobScheduler::new(store, EventBus::new(16));
    let job = jobs
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ColabUp,
            label: "Test Colab".to_owned(),
            origin_principal_id: Principal::Owner.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let _ = jobs.mark_running(&job.id).unwrap();

    let mut req = ColabUpRequest::new("comfy-l4", "key");
    req.gpu = Some("L4".to_owned());

    let retry_ok = MockGpuRetryOps {
        fail_attempts: 2,
        calls: AtomicUsize::new(0),
    };
    create_session_with_gpu_retry(
        &retry_ok,
        &jobs,
        &job.id,
        &req,
        Duration::from_millis(5),
        ColabCallOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(retry_ok.calls.load(Ordering::SeqCst), 3);

    let exhausted = MockGpuRetryOps {
        fail_attempts: 5,
        calls: AtomicUsize::new(0),
    };
    let err = create_session_with_gpu_retry(
        &exhausted,
        &jobs,
        &job.id,
        &req,
        Duration::from_millis(5),
        ColabCallOptions::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(exhausted.calls.load(Ordering::SeqCst), 3);
    assert!(err.to_string().contains("503"));
}

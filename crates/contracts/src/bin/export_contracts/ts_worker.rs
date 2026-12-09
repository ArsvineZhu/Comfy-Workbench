use std::error::Error;

use ts_rs::Config;
use workbench_contracts::{
    CancelParams, ColabAuthCompleteParams, ColabAuthStartResult, ColabAuthStatusResult,
    ColabClearSshParams, ColabClearSshResult, ColabDriveParams, ColabDriveResult, ColabExecParams,
    ColabExecResult, ColabKernelDeleteParams, ColabKernelDeleteResult, ColabKernelInfo,
    ColabKernelListParams, ColabKernelListResult, ColabKernelStartBgParams,
    ColabKernelStartBgResult, ColabOkResult, ColabSessionCreateParams, ColabSessionCreateResult,
    ColabSessionInfo, ColabSessionStopParams, ColabSessionStopResult, ColabSessionsListResult,
    ColabUploadChunkedParams, ColabUploadChunkedResult, ColabUsageResult, ColabVisionBatchItem,
    ColabVisionBatchParams, ColabVisionBatchResult, ColabVisionBatchResultItem,
    CvExtractCharacterColorsParams, CvExtractCharacterColorsResult, LogParams, PaletteSwatchDto,
    ProgressParams, PromptReplyParams, PromptRequestParams, RpcError, RpcErrorData, RpcId,
    RpcNotification, RpcRequest, RpcResponse, VisionDetectWatermarksParams,
    VisionDetectWatermarksResult, VisionOklabParams, VisionOklabResult, VisionSubjectMaskParams,
    VisionSubjectMaskResult, VisionTagParams, VisionTagResult, VisionUnloadParams,
    VisionUnloadResult, WatermarkBox, WorkerErrorCode,
};

use super::export_ts_type;

pub(crate) fn export_worker_ts(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<RpcId>(cfg)?;
    export_ts_type::<RpcRequest>(cfg)?;
    export_ts_type::<WorkerErrorCode>(cfg)?;
    export_ts_type::<RpcErrorData>(cfg)?;
    export_ts_type::<RpcError>(cfg)?;
    export_ts_type::<RpcResponse>(cfg)?;
    export_ts_type::<ProgressParams>(cfg)?;
    export_ts_type::<LogParams>(cfg)?;
    export_ts_type::<PromptRequestParams>(cfg)?;
    export_ts_type::<PromptReplyParams>(cfg)?;
    export_ts_type::<CancelParams>(cfg)?;
    export_ts_type::<RpcNotification>(cfg)?;
    export_ts_type::<VisionTagParams>(cfg)?;
    export_ts_type::<VisionTagResult>(cfg)?;
    export_ts_type::<VisionSubjectMaskParams>(cfg)?;
    export_ts_type::<VisionSubjectMaskResult>(cfg)?;
    export_ts_type::<WatermarkBox>(cfg)?;
    export_ts_type::<VisionDetectWatermarksParams>(cfg)?;
    export_ts_type::<VisionDetectWatermarksResult>(cfg)?;
    export_ts_type::<PaletteSwatchDto>(cfg)?;
    export_ts_type::<VisionOklabParams>(cfg)?;
    export_ts_type::<VisionOklabResult>(cfg)?;
    export_ts_type::<VisionUnloadParams>(cfg)?;
    export_ts_type::<VisionUnloadResult>(cfg)?;
    export_ts_type::<CvExtractCharacterColorsParams>(cfg)?;
    export_ts_type::<CvExtractCharacterColorsResult>(cfg)?;
    export_ts_type::<ColabAuthStatusResult>(cfg)?;
    export_ts_type::<ColabAuthStartResult>(cfg)?;
    export_ts_type::<ColabAuthCompleteParams>(cfg)?;
    export_ts_type::<ColabOkResult>(cfg)?;
    export_ts_type::<ColabSessionInfo>(cfg)?;
    export_ts_type::<ColabSessionsListResult>(cfg)?;
    export_ts_type::<ColabSessionCreateParams>(cfg)?;
    export_ts_type::<ColabSessionCreateResult>(cfg)?;
    export_ts_type::<ColabSessionStopParams>(cfg)?;
    export_ts_type::<ColabSessionStopResult>(cfg)?;
    export_ts_type::<ColabUsageResult>(cfg)?;
    export_ts_type::<ColabDriveParams>(cfg)?;
    export_ts_type::<ColabDriveResult>(cfg)?;
    export_ts_type::<ColabExecParams>(cfg)?;
    export_ts_type::<ColabExecResult>(cfg)?;
    export_ts_type::<ColabUploadChunkedParams>(cfg)?;
    export_ts_type::<ColabUploadChunkedResult>(cfg)?;
    export_ts_type::<ColabKernelListParams>(cfg)?;
    export_ts_type::<ColabKernelInfo>(cfg)?;
    export_ts_type::<ColabKernelListResult>(cfg)?;
    export_ts_type::<ColabKernelDeleteParams>(cfg)?;
    export_ts_type::<ColabKernelDeleteResult>(cfg)?;
    export_ts_type::<ColabKernelStartBgParams>(cfg)?;
    export_ts_type::<ColabKernelStartBgResult>(cfg)?;
    export_ts_type::<ColabVisionBatchItem>(cfg)?;
    export_ts_type::<ColabVisionBatchParams>(cfg)?;
    export_ts_type::<ColabVisionBatchResultItem>(cfg)?;
    export_ts_type::<ColabVisionBatchResult>(cfg)?;
    export_ts_type::<ColabClearSshParams>(cfg)?;
    export_ts_type::<ColabClearSshResult>(cfg)?;
    Ok(())
}

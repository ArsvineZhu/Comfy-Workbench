use std::collections::BTreeSet;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};

use schemars::schema_for;
use ts_rs::{Config, TS};
use workbench_contracts::{
    AccessLevel, ActiveInstanceRequest, AgentAuditDecision, AgentAuditEntry, AgentCapability,
    AgentGrant, AgentProposal, AgentProposalStatus, AgentTokenSummary, ApiError, AssetDetail,
    AssetNsfwVerdict, AssetPalette, AssetSummary, AssetTag, AssetUserTag, AssetUserTagState,
    AuditBucketEntry, AuditCharacterEntry, AuditCorruptFile, AuditDuplicateCluster,
    AuditDuplicateMember, AuditFolderEntry, AuditLowResFile, AuditTagFreqEntry, AuditTagOutlier,
    AuthSessionRequest, AuthSessionResponse, BatchItemSummary, BatchSummary, CancelParams,
    CharacterColorDto, ColabAuthCompleteParams, ColabAuthStartResult, ColabAuthState,
    ColabAuthStatusResult, ColabClearSshParams, ColabClearSshResult, ColabDriveParams,
    ColabDriveResult, ColabExecParams, ColabExecResult, ColabKernelDeleteParams,
    ColabKernelDeleteResult, ColabKernelInfo, ColabKernelListParams, ColabKernelListResult,
    ColabKernelStartBgParams, ColabKernelStartBgResult, ColabOkResult, ColabReadinessReport,
    ColabRpcSchemaBundle, ColabSessionCreateParams, ColabSessionCreateResult, ColabSessionInfo,
    ColabSessionStopParams, ColabSessionStopResult, ColabSessionsListResult,
    ColabUploadChunkedParams, ColabUploadChunkedResult, ColabUsageResult, ColabUsageSummary,
    ColabVisionBatchItem, ColabVisionBatchParams, ColabVisionBatchResult,
    ColabVisionBatchResultItem, CollectionSceneSummary, CollectionSummary, ColorCalibrationItem,
    ColorCalibrationProfile, ColorCalibrationRegime, ColorCalibrationRegimeOption,
    ColorCalibrationWorkspace, ColorFilmicStats, ColorRegimeCentroid, ColorSkinAnchors,
    ComputeStatusSummary, CreateGrantPayload, CreateProposalPayload,
    CvExtractCharacterColorsParams, CvExtractCharacterColorsResult, CvRpcSchemaBundle,
    DatasetAuditIssue, DatasetAuditReport, DatasetAuditSummaryStats, DictionaryEntryDto,
    DictionaryLintRequest, DictionaryLookupRequest, DictionarySearchResult, DomainEvent,
    EffectiveAssetTagItem, EffectiveAssetTags, ErrorCode, GrantRequiredDetails, HealthResponse,
    InstanceDescriptor, InstanceHardware, InstanceKind, JobApprovePayload, JobId, JobInputPayload,
    JobInputPrompt, JobKind, JobLogEntry, JobSnapshot, JobStatus, LintDiagnostic, LintSeverity,
    LocalConfigSummary, LogParams, LoraPreset, LoraProjectDetail, LoraProjectItemDto,
    LoraProjectSummary, MediaPolicy, MediaSignedUrls, MintTokenRequest, MintTokenResponse,
    ModelEntry, ModelInventorySummary, ModelVerifyStatus, NsfwScanSummary, OutputStageInfo,
    PaletteSwatchDto, PredictionType, Principal, ProgressParams, PromptReplyParams,
    PromptRequestParams, ResourceKind, ResourceRef, RpcEnvelopeSchemaBundle, RpcError,
    RpcErrorData, RpcId, RpcNotification, RpcRequest, RpcResponse, RunDetail, RunOutputDto,
    RunSummary, RuntimeFileInfo, RuntimeMode, SavedColabTunnel, Sensitivity, SettingsChoiceSpec,
    SettingsMap, SettingsSchema, SubmitBatchRequest, SubmitBatchSceneItem, SubmitGenerationRequest,
    SystemInfoResponse, TagLookupItem, TagLookupResult, TaggedEvent, TrainingPlanConfig,
    TrainingProgressSnapshot, TunnelStatus, VisionAnalysisResult, VisionAnalyzeRequest,
    VisionDetectWatermarksParams, VisionDetectWatermarksResult, VisionOklabParams,
    VisionOklabResult, VisionRpcSchemaBundle, VisionSubjectMaskParams, VisionSubjectMaskResult,
    VisionTagParams, VisionTagResult, VisionUnloadParams, VisionUnloadResult, WatermarkBox,
    WatermarkCandidateDto, WatermarkRegionRect, WorkerErrorCode, WorkflowCompileRequest,
    WorkflowControlField, WorkflowSummary,
};

fn workspace_root() -> Result<PathBuf, Box<dyn Error>> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| "unable to resolve workspace root from CARGO_MANIFEST_DIR".into())
}

fn export_ts_type<T: TS + 'static>(cfg: &Config) -> Result<(), Box<dyn Error>> {
    T::export_all(cfg)?;
    Ok(())
}

fn collect_relative_files(
    root: &Path,
    current: &Path,
    files: &mut BTreeSet<PathBuf>,
) -> Result<(), Box<dyn Error>> {
    if !current.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(current)? {
        let path = entry?.path();
        if path.is_dir() {
            collect_relative_files(root, &path, files)?;
        } else if path.is_file() {
            files.insert(path.strip_prefix(root)?.to_path_buf());
        }
    }
    Ok(())
}

fn sync_directory(staging: &Path, target: &Path) -> Result<(), Box<dyn Error>> {
    fs::create_dir_all(target)?;
    let mut expected = BTreeSet::new();
    collect_relative_files(staging, staging, &mut expected)?;

    for rel in &expected {
        let src = staging.join(rel);
        let dst = target.join(rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        let next_bytes = fs::read(&src)?;
        let unchanged = fs::read(&dst).is_ok_and(|existing| existing == next_bytes);
        if !unchanged {
            fs::write(&dst, next_bytes)?;
        }
    }

    let mut existing = BTreeSet::new();
    collect_relative_files(target, target, &mut existing)?;
    for rel in existing.difference(&expected) {
        let stale = target.join(rel);
        if stale.is_file() {
            fs::remove_file(stale)?;
        }
    }
    Ok(())
}

fn collect_ts_modules(
    root: &Path,
    current: &Path,
    modules: &mut BTreeSet<(String, String)>,
) -> Result<(), Box<dyn Error>> {
    for entry in fs::read_dir(current)? {
        let path = entry?.path();
        if path.is_dir() {
            collect_ts_modules(root, &path, modules)?;
            continue;
        }
        if path.extension().and_then(|ext| ext.to_str()) != Some("ts") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|name| name.to_str()) else {
            continue;
        };
        if current == root && stem == "index" {
            continue;
        }
        let rel = path.strip_prefix(root)?;
        let rel_no_ext = rel.with_extension("");
        let import_path = rel_no_ext.to_string_lossy().replace('\\', "/");
        modules.insert((stem.to_owned(), import_path));
    }
    Ok(())
}

fn write_barrel_index(dir: &Path) -> Result<(), Box<dyn Error>> {
    let mut modules = BTreeSet::new();
    collect_ts_modules(dir, dir, &mut modules)?;

    let mut content =
        String::from("// This file was generated by `export-contracts`. Do not edit manually.\n");
    for (symbol, import_path) in modules {
        content.push_str("export type { ");
        content.push_str(&symbol);
        content.push_str(" } from \"./");
        content.push_str(&import_path);
        content.push_str("\";\n");
    }
    fs::write(dir.join("index.ts"), content)?;
    Ok(())
}

fn write_json_schema<T: schemars::JsonSchema>(
    dir: &Path,
    filename: &str,
) -> Result<(), Box<dyn Error>> {
    let schema = schema_for!(T);
    let mut rendered = serde_json::to_string_pretty(&schema)?;
    rendered.push('\n');
    let dst = dir.join(filename);
    let unchanged = fs::read(&dst).is_ok_and(|existing| existing == rendered.as_bytes());
    if !unchanged {
        fs::write(dst, rendered)?;
    }
    Ok(())
}

fn export_core_ts(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<ErrorCode>(cfg)?;
    export_ts_type::<GrantRequiredDetails>(cfg)?;
    export_ts_type::<ApiError>(cfg)?;
    export_ts_type::<AgentCapability>(cfg)?;
    export_ts_type::<ResourceKind>(cfg)?;
    export_ts_type::<AccessLevel>(cfg)?;
    export_ts_type::<MediaPolicy>(cfg)?;
    export_ts_type::<Principal>(cfg)?;
    export_ts_type::<AgentTokenSummary>(cfg)?;
    export_ts_type::<AgentGrant>(cfg)?;
    export_ts_type::<AgentProposalStatus>(cfg)?;
    export_ts_type::<AgentProposal>(cfg)?;
    export_ts_type::<AgentAuditDecision>(cfg)?;
    export_ts_type::<AgentAuditEntry>(cfg)?;
    export_ts_type::<JobId>(cfg)?;
    export_ts_type::<JobKind>(cfg)?;
    export_ts_type::<JobStatus>(cfg)?;
    export_ts_type::<JobInputPrompt>(cfg)?;
    export_ts_type::<JobSnapshot>(cfg)?;
    export_ts_type::<JobLogEntry>(cfg)?;
    export_ts_type::<Sensitivity>(cfg)?;
    export_ts_type::<ResourceRef>(cfg)?;
    export_ts_type::<DomainEvent>(cfg)?;
    export_ts_type::<TaggedEvent>(cfg)?;
    export_ts_type::<RuntimeMode>(cfg)?;
    export_ts_type::<HealthResponse>(cfg)?;
    export_ts_type::<RuntimeFileInfo>(cfg)?;
    export_ts_type::<SettingsChoiceSpec>(cfg)?;
    export_ts_type::<SettingsSchema>(cfg)?;
    export_ts_type::<SettingsMap>(cfg)?;
    export_ts_type::<MintTokenRequest>(cfg)?;
    export_ts_type::<MintTokenResponse>(cfg)?;
    export_ts_type::<CreateGrantPayload>(cfg)?;
    export_ts_type::<CreateProposalPayload>(cfg)?;
    export_ts_type::<SystemInfoResponse>(cfg)?;
    export_ts_type::<AuthSessionRequest>(cfg)?;
    export_ts_type::<AuthSessionResponse>(cfg)?;
    export_ts_type::<JobApprovePayload>(cfg)?;
    export_ts_type::<JobInputPayload>(cfg)?;
    export_ts_type::<DictionaryLookupRequest>(cfg)?;
    export_ts_type::<DictionaryLintRequest>(cfg)?;
    export_ts_type::<WorkflowCompileRequest>(cfg)?;
    export_ts_type::<ActiveInstanceRequest>(cfg)?;
    export_ts_type::<MediaSignedUrls>(cfg)?;
    Ok(())
}

fn export_domain_ts(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<AssetTag>(cfg)?;
    export_ts_type::<AssetUserTagState>(cfg)?;
    export_ts_type::<AssetUserTag>(cfg)?;
    export_ts_type::<AssetNsfwVerdict>(cfg)?;
    export_ts_type::<AssetPalette>(cfg)?;
    export_ts_type::<AssetSummary>(cfg)?;
    export_ts_type::<AssetDetail>(cfg)?;
    export_ts_type::<ModelVerifyStatus>(cfg)?;
    export_ts_type::<ModelEntry>(cfg)?;
    export_ts_type::<ModelInventorySummary>(cfg)?;
    export_ts_type::<DictionaryEntryDto>(cfg)?;
    export_ts_type::<DictionarySearchResult>(cfg)?;
    export_ts_type::<TagLookupItem>(cfg)?;
    export_ts_type::<TagLookupResult>(cfg)?;
    export_ts_type::<LintSeverity>(cfg)?;
    export_ts_type::<LintDiagnostic>(cfg)?;
    export_ts_type::<OutputStageInfo>(cfg)?;
    export_ts_type::<WorkflowControlField>(cfg)?;
    export_ts_type::<WorkflowSummary>(cfg)?;
    export_ts_type::<CollectionSceneSummary>(cfg)?;
    export_ts_type::<CollectionSummary>(cfg)?;
    export_ts_type::<RunOutputDto>(cfg)?;
    export_ts_type::<RunSummary>(cfg)?;
    export_ts_type::<RunDetail>(cfg)?;
    export_ts_type::<BatchItemSummary>(cfg)?;
    export_ts_type::<BatchSummary>(cfg)?;
    export_ts_type::<SubmitGenerationRequest>(cfg)?;
    export_ts_type::<SubmitBatchSceneItem>(cfg)?;
    export_ts_type::<SubmitBatchRequest>(cfg)?;
    export_ts_type::<InstanceKind>(cfg)?;
    export_ts_type::<InstanceHardware>(cfg)?;
    export_ts_type::<InstanceDescriptor>(cfg)?;
    export_ts_type::<TunnelStatus>(cfg)?;
    export_ts_type::<ColabAuthState>(cfg)?;
    export_ts_type::<SavedColabTunnel>(cfg)?;
    export_ts_type::<ColabUsageSummary>(cfg)?;
    export_ts_type::<LocalConfigSummary>(cfg)?;
    export_ts_type::<ComputeStatusSummary>(cfg)?;
    export_ts_type::<VisionAnalyzeRequest>(cfg)?;
    export_ts_type::<WatermarkRegionRect>(cfg)?;
    export_ts_type::<WatermarkCandidateDto>(cfg)?;
    export_ts_type::<CharacterColorDto>(cfg)?;
    export_ts_type::<EffectiveAssetTagItem>(cfg)?;
    export_ts_type::<EffectiveAssetTags>(cfg)?;
    export_ts_type::<VisionAnalysisResult>(cfg)?;
    export_ts_type::<NsfwScanSummary>(cfg)?;
    export_ts_type::<LoraPreset>(cfg)?;
    export_ts_type::<PredictionType>(cfg)?;
    export_ts_type::<LoraProjectSummary>(cfg)?;
    export_ts_type::<LoraProjectItemDto>(cfg)?;
    export_ts_type::<AuditCorruptFile>(cfg)?;
    export_ts_type::<AuditLowResFile>(cfg)?;
    export_ts_type::<AuditBucketEntry>(cfg)?;
    export_ts_type::<AuditFolderEntry>(cfg)?;
    export_ts_type::<AuditDuplicateMember>(cfg)?;
    export_ts_type::<AuditDuplicateCluster>(cfg)?;
    export_ts_type::<AuditCharacterEntry>(cfg)?;
    export_ts_type::<AuditTagFreqEntry>(cfg)?;
    export_ts_type::<AuditTagOutlier>(cfg)?;
    export_ts_type::<DatasetAuditSummaryStats>(cfg)?;
    export_ts_type::<DatasetAuditIssue>(cfg)?;
    export_ts_type::<DatasetAuditReport>(cfg)?;
    export_ts_type::<TrainingPlanConfig>(cfg)?;
    export_ts_type::<TrainingProgressSnapshot>(cfg)?;
    export_ts_type::<ColabReadinessReport>(cfg)?;
    export_ts_type::<ColorRegimeCentroid>(cfg)?;
    export_ts_type::<ColorSkinAnchors>(cfg)?;
    export_ts_type::<ColorFilmicStats>(cfg)?;
    export_ts_type::<ColorCalibrationRegime>(cfg)?;
    export_ts_type::<ColorCalibrationProfile>(cfg)?;
    export_ts_type::<ColorCalibrationRegimeOption>(cfg)?;
    export_ts_type::<ColorCalibrationItem>(cfg)?;
    export_ts_type::<ColorCalibrationWorkspace>(cfg)?;
    export_ts_type::<LoraProjectDetail>(cfg)?;
    Ok(())
}

fn export_worker_ts(cfg: &Config) -> Result<(), Box<dyn Error>> {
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

fn main() -> Result<(), Box<dyn Error>> {
    let root = workspace_root()?;
    let ts_dir = root.join("packages/protocol/src/generated");
    let schema_dir = root.join("python/workbench_worker/schemas");

    let staging =
        std::env::temp_dir().join(format!("comfy-workbench-contracts-{}", std::process::id()));
    if staging.exists() {
        fs::remove_dir_all(&staging)?;
    }
    fs::create_dir_all(&staging)?;

    let result = (|| -> Result<(), Box<dyn Error>> {
        let cfg = Config::from_env().with_out_dir(&staging);
        export_core_ts(&cfg)?;
        export_domain_ts(&cfg)?;
        export_worker_ts(&cfg)?;
        write_barrel_index(&staging)?;
        sync_directory(&staging, &ts_dir)?;
        Ok(())
    })();
    let _ = fs::remove_dir_all(&staging);
    result?;

    fs::create_dir_all(&schema_dir)?;
    write_json_schema::<RpcEnvelopeSchemaBundle>(&schema_dir, "rpc_envelope.schema.json")?;
    write_json_schema::<VisionRpcSchemaBundle>(&schema_dir, "vision_rpc.schema.json")?;
    write_json_schema::<CvRpcSchemaBundle>(&schema_dir, "cv_rpc.schema.json")?;
    write_json_schema::<ColabRpcSchemaBundle>(&schema_dir, "colab_rpc.schema.json")?;
    Ok(())
}

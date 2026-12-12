use std::error::Error;

use ts_rs::Config;
use workbench_contracts::{
    AssetDetail, AssetNsfwVerdict, AssetPalette, AssetSummary, AssetTag, AssetUserTag,
    AssetUserTagState, AuditBucketEntry, AuditCharacterEntry, AuditCorruptFile,
    AuditDuplicateCluster, AuditDuplicateMember, AuditFolderEntry, AuditLowResFile,
    AuditTagFreqEntry, AuditTagOutlier, BatchItemSummary, BatchSummary, BatchTagsPayload,
    BatchTagsResponse, BatchUpsertLoraItemEntry, BatchUpsertLoraItemsPayload,
    BatchUpsertLoraItemsResponse, CalibrateLoraProjectPayload, CalibrationOverridePayload,
    CharacterColorDto, CharacterColorsExtractPayload, CharacterColorsResponse,
    ColabAuthCompleteParams, ColabAuthStartResult, ColabAuthState, ColabFetchModelsPayload,
    ColabOkResult, ColabReadinessReport, ColabSessionStopResult, ColabSharePayload,
    ColabShareResponse, ColabStageKind, ColabStageOutcome, ColabStopPayload, ColabSyncPayload,
    ColabTrainOutcome, ColabTrainPayload, ColabTunnelPayload, ColabUpPayload, ColabUsageSummary,
    CollectionBundle, CollectionSceneSummary, CollectionShared, CollectionSummary,
    ColorCalibrationItem, ColorCalibrationProfile, ColorCalibrationRegime,
    ColorCalibrationRegimeOption, ColorCalibrationWorkspace, ColorFilmicStats, ColorRegimeCentroid,
    ColorSkinAnchors, CompiledScenePrompt, CompiledWorkflow, ComputePreflightResponse,
    ComputeReceipt, ComputeStatusSummary, CreateLoraProjectPayload, CreateSshKeyResponse,
    CustomTagEntryDto, CustomTagsResponse, DatasetAuditIssue, DatasetAuditReport,
    DatasetAuditSummaryStats, DeleteLoraItemsPayload, DeleteLoraItemsResponse,
    DetailedControlField, DetectWatermarksPayload, DetectWatermarksResponse, DictionaryEntryDto,
    DictionarySearchResult, EffectiveAssetTagItem, EffectiveAssetTags, ExportCollectionsPayload,
    ExtractedCharacterColorsResponse, ImportBundleResult, ImportCollectionsPayload, ImportedItem,
    InheritanceLayer, InstanceDescriptor, InstanceHardware, InstanceKind, ItemOrigin,
    LintDiagnostic, LintRule, LintRulesDocument, LintSeverity, LocalConfigSummary,
    LocalStopResponse, LoraBaseModelEntry, LoraConfigPatch, LoraPreset, LoraProjectConfig,
    LoraProjectDetail, LoraProjectItemDto, LoraProjectPaths, LoraProjectSummary, ModelBinding,
    ModelDownloadPayload, ModelEntry, ModelInventorySummary, ModelSlot, ModelVerifyStatus,
    NsfwCheckPayload, NsfwCheckResponse, NsfwScanPayload, NsfwScanSummary, OutputStageInfo,
    PlanLoraProjectPayload, PredictionType, PreflightGoogleAuthStatus, PreflightPathStatus,
    PrepareLoraProjectPayload, PrepareLoraProjectSummary, PresetSummary, PromptBasePreset,
    PromptCollection, PromptScene, QuickTagGroup, RecomputePalettePayload, ResolvedTokenEntry,
    RunActiveFlag, RunControlSnapshot, RunDetail, RunInputImageRef, RunListResponse, RunOutputDto,
    RunParamsSnapshot, RunParamsSummary, RunSummary, SavedColabTunnel, SceneFolder, SceneOverride,
    SceneWorkflowState, SetNsfwOverridePayload, SignedAssetSummary, SignedMediaUrlsResponse,
    SkippedItem, StageCatalog, StageModelCategory, StageModelOption, StageModelTier,
    StageProfileOption, StoredCollection, StoredPreset, SubmitBatchRequest, SubmitBatchSceneItem,
    SubmitGenerationRequest, TagGroupId, TagLookupItem, TagLookupResult, TagProjectPayload,
    TagProjectResponse, TagSection, TagToken, TokenPolarity, TrainingPlanConfig,
    TrainingProgressSnapshot, TunnelStatus, UpdateAssetTagsPayload, UpdateLoraProjectItemPayload,
    UpsertLoraProjectItemResponse, VisionAnalysisResult, VisionAnalyzePayload,
    VisionAnalyzeRequest, VisionComputeMode, WardrobeMode, WatermarkCandidateDto,
    WatermarkRegionRect, WatermarkScanPayload, WatermarksPayload, WatermarksResponse,
    WhitelistTagRequest, WhitelistTagResponse, WorkflowControlField, WorkflowSchema,
    WorkflowSummary,
};

use super::export_ts_type;

pub(crate) fn export_domain_ts(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_assets_and_vision(cfg)?;
    export_dictionary_and_workflows(cfg)?;
    export_generation_and_compute(cfg)?;
    export_training(cfg)?;
    Ok(())
}

fn export_assets_and_vision(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<AssetTag>(cfg)?;
    export_ts_type::<AssetUserTagState>(cfg)?;
    export_ts_type::<AssetUserTag>(cfg)?;
    export_ts_type::<AssetNsfwVerdict>(cfg)?;
    export_ts_type::<AssetPalette>(cfg)?;
    export_ts_type::<AssetSummary>(cfg)?;
    export_ts_type::<SignedAssetSummary>(cfg)?;
    export_ts_type::<SignedMediaUrlsResponse>(cfg)?;
    export_ts_type::<AssetDetail>(cfg)?;
    export_ts_type::<UpdateAssetTagsPayload>(cfg)?;
    export_ts_type::<ModelVerifyStatus>(cfg)?;
    export_ts_type::<ModelEntry>(cfg)?;
    export_ts_type::<ModelInventorySummary>(cfg)?;
    export_ts_type::<ComputeReceipt>(cfg)?;
    export_ts_type::<VisionComputeMode>(cfg)?;
    export_ts_type::<VisionAnalyzeRequest>(cfg)?;
    export_ts_type::<WatermarkRegionRect>(cfg)?;
    export_ts_type::<WatermarkCandidateDto>(cfg)?;
    export_ts_type::<CharacterColorDto>(cfg)?;
    export_ts_type::<EffectiveAssetTagItem>(cfg)?;
    export_ts_type::<EffectiveAssetTags>(cfg)?;
    export_ts_type::<VisionAnalysisResult>(cfg)?;
    export_ts_type::<NsfwScanSummary>(cfg)?;
    export_ts_type::<WatermarksResponse>(cfg)?;
    export_ts_type::<DetectWatermarksResponse>(cfg)?;
    export_ts_type::<CharacterColorsResponse>(cfg)?;
    export_ts_type::<ExtractedCharacterColorsResponse>(cfg)?;
    export_ts_type::<NsfwCheckResponse>(cfg)?;
    export_ts_type::<VisionAnalyzePayload>(cfg)?;
    export_ts_type::<RecomputePalettePayload>(cfg)?;
    export_ts_type::<WatermarksPayload>(cfg)?;
    export_ts_type::<CharacterColorsExtractPayload>(cfg)?;
    export_ts_type::<DetectWatermarksPayload>(cfg)?;
    export_ts_type::<NsfwScanPayload>(cfg)?;
    export_ts_type::<NsfwCheckPayload>(cfg)?;
    export_ts_type::<SetNsfwOverridePayload>(cfg)?;
    Ok(())
}

fn export_dictionary_and_workflows(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<TagGroupId>(cfg)?;
    export_ts_type::<DictionaryEntryDto>(cfg)?;
    export_ts_type::<DictionarySearchResult>(cfg)?;
    export_ts_type::<TagLookupItem>(cfg)?;
    export_ts_type::<TagLookupResult>(cfg)?;
    export_ts_type::<LintSeverity>(cfg)?;
    export_ts_type::<LintDiagnostic>(cfg)?;
    export_ts_type::<LintRule>(cfg)?;
    export_ts_type::<LintRulesDocument>(cfg)?;
    export_ts_type::<CustomTagEntryDto>(cfg)?;
    export_ts_type::<CustomTagsResponse>(cfg)?;
    export_ts_type::<WhitelistTagRequest>(cfg)?;
    export_ts_type::<WhitelistTagResponse>(cfg)?;
    export_ts_type::<OutputStageInfo>(cfg)?;
    export_ts_type::<WorkflowControlField>(cfg)?;
    export_ts_type::<DetailedControlField>(cfg)?;
    export_ts_type::<WorkflowSummary>(cfg)?;
    export_ts_type::<WorkflowSchema>(cfg)?;
    export_ts_type::<CompiledWorkflow>(cfg)?;
    export_ts_type::<CollectionSceneSummary>(cfg)?;
    export_ts_type::<CollectionSummary>(cfg)?;
    export_ts_type::<ItemOrigin>(cfg)?;
    export_ts_type::<TagToken>(cfg)?;
    export_ts_type::<ModelSlot>(cfg)?;
    export_ts_type::<ModelBinding>(cfg)?;
    export_ts_type::<CollectionShared>(cfg)?;
    export_ts_type::<TagSection>(cfg)?;
    export_ts_type::<WardrobeMode>(cfg)?;
    export_ts_type::<SceneOverride>(cfg)?;
    export_ts_type::<SceneWorkflowState>(cfg)?;
    export_ts_type::<PromptScene>(cfg)?;
    export_ts_type::<SceneFolder>(cfg)?;
    export_ts_type::<PromptCollection>(cfg)?;
    export_ts_type::<PromptBasePreset>(cfg)?;
    export_ts_type::<PresetSummary>(cfg)?;
    export_ts_type::<StoredCollection>(cfg)?;
    export_ts_type::<StoredPreset>(cfg)?;
    export_ts_type::<CollectionBundle>(cfg)?;
    export_ts_type::<ImportedItem>(cfg)?;
    export_ts_type::<SkippedItem>(cfg)?;
    export_ts_type::<ImportBundleResult>(cfg)?;
    export_ts_type::<ExportCollectionsPayload>(cfg)?;
    export_ts_type::<ImportCollectionsPayload>(cfg)?;
    export_ts_type::<InheritanceLayer>(cfg)?;
    export_ts_type::<TokenPolarity>(cfg)?;
    export_ts_type::<ResolvedTokenEntry>(cfg)?;
    export_ts_type::<CompiledScenePrompt>(cfg)?;
    Ok(())
}

fn export_generation_and_compute(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<RunInputImageRef>(cfg)?;
    export_ts_type::<RunActiveFlag>(cfg)?;
    export_ts_type::<RunParamsSummary>(cfg)?;
    export_ts_type::<RunControlSnapshot>(cfg)?;
    export_ts_type::<RunParamsSnapshot>(cfg)?;
    export_ts_type::<RunOutputDto>(cfg)?;
    export_ts_type::<RunSummary>(cfg)?;
    export_ts_type::<RunDetail>(cfg)?;
    export_ts_type::<RunListResponse>(cfg)?;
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
    export_ts_type::<StageModelCategory>(cfg)?;
    export_ts_type::<StageModelTier>(cfg)?;
    export_ts_type::<StageModelOption>(cfg)?;
    export_ts_type::<StageProfileOption>(cfg)?;
    export_ts_type::<StageCatalog>(cfg)?;
    export_ts_type::<ComputeStatusSummary>(cfg)?;
    export_ts_type::<PreflightPathStatus>(cfg)?;
    export_ts_type::<PreflightGoogleAuthStatus>(cfg)?;
    export_ts_type::<ComputePreflightResponse>(cfg)?;
    export_ts_type::<CreateSshKeyResponse>(cfg)?;
    export_ts_type::<LocalStopResponse>(cfg)?;
    export_ts_type::<ColabShareResponse>(cfg)?;
    export_ts_type::<ModelDownloadPayload>(cfg)?;
    export_ts_type::<ColabUpPayload>(cfg)?;
    export_ts_type::<ColabTunnelPayload>(cfg)?;
    export_ts_type::<ColabStopPayload>(cfg)?;
    export_ts_type::<ColabFetchModelsPayload>(cfg)?;
    export_ts_type::<ColabSyncPayload>(cfg)?;
    export_ts_type::<ColabAuthStartResult>(cfg)?;
    export_ts_type::<ColabAuthCompleteParams>(cfg)?;
    export_ts_type::<ColabOkResult>(cfg)?;
    export_ts_type::<ColabSessionStopResult>(cfg)?;
    export_ts_type::<ColabSharePayload>(cfg)?;
    Ok(())
}

fn export_training(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<LoraPreset>(cfg)?;
    export_ts_type::<PredictionType>(cfg)?;
    export_ts_type::<QuickTagGroup>(cfg)?;
    export_ts_type::<LoraProjectConfig>(cfg)?;
    export_ts_type::<LoraProjectPaths>(cfg)?;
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
    export_ts_type::<ColabStageKind>(cfg)?;
    export_ts_type::<TrainingPlanConfig>(cfg)?;
    export_ts_type::<TrainingProgressSnapshot>(cfg)?;
    export_ts_type::<ColabReadinessReport>(cfg)?;
    export_ts_type::<ColabTrainPayload>(cfg)?;
    export_ts_type::<ColabTrainOutcome>(cfg)?;
    export_ts_type::<ColabStageOutcome>(cfg)?;
    export_ts_type::<ColorRegimeCentroid>(cfg)?;
    export_ts_type::<ColorSkinAnchors>(cfg)?;
    export_ts_type::<ColorFilmicStats>(cfg)?;
    export_ts_type::<ColorCalibrationRegime>(cfg)?;
    export_ts_type::<ColorCalibrationProfile>(cfg)?;
    export_ts_type::<ColorCalibrationRegimeOption>(cfg)?;
    export_ts_type::<ColorCalibrationItem>(cfg)?;
    export_ts_type::<ColorCalibrationWorkspace>(cfg)?;
    export_ts_type::<LoraProjectDetail>(cfg)?;
    export_ts_type::<LoraBaseModelEntry>(cfg)?;
    export_ts_type::<CreateLoraProjectPayload>(cfg)?;
    export_ts_type::<LoraConfigPatch>(cfg)?;
    export_ts_type::<UpdateLoraProjectItemPayload>(cfg)?;
    export_ts_type::<UpsertLoraProjectItemResponse>(cfg)?;
    export_ts_type::<BatchUpsertLoraItemEntry>(cfg)?;
    export_ts_type::<BatchUpsertLoraItemsPayload>(cfg)?;
    export_ts_type::<BatchUpsertLoraItemsResponse>(cfg)?;
    export_ts_type::<DeleteLoraItemsPayload>(cfg)?;
    export_ts_type::<DeleteLoraItemsResponse>(cfg)?;
    export_ts_type::<BatchTagsPayload>(cfg)?;
    export_ts_type::<BatchTagsResponse>(cfg)?;
    export_ts_type::<TagProjectPayload>(cfg)?;
    export_ts_type::<TagProjectResponse>(cfg)?;
    export_ts_type::<PrepareLoraProjectPayload>(cfg)?;
    export_ts_type::<PrepareLoraProjectSummary>(cfg)?;
    export_ts_type::<PlanLoraProjectPayload>(cfg)?;
    export_ts_type::<WatermarkScanPayload>(cfg)?;
    export_ts_type::<CalibrateLoraProjectPayload>(cfg)?;
    export_ts_type::<CalibrationOverridePayload>(cfg)?;
    Ok(())
}

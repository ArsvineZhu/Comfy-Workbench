use std::error::Error;

use ts_rs::Config;
use workbench_contracts::{
    AccessLevel, ActiveInstanceRequest, AddMediaToVisionResponse, AgentAuditDecision,
    AgentAuditEntry, AgentCapability, AgentGrant, AgentProposal, AgentProposalPatch,
    AgentProposalStatus, AgentTokenSummary, ApiError, ApiErrorDetails, ApplyProposalResponse,
    AuthSessionLogoutResponse, AuthSessionRequest, AuthSessionResponse, AuthWhoamiResponse,
    BatchCreateProposalsPayload, BatchCreateProposalsResponse, BatchJobResponse,
    BatchResolveProposalsPayload, BatchResolveProposalsResponse, CancelBatchResponse,
    ComfyNodeErrorDetail, ConfigAudience, ConfigDescriptor, ConfigMutability, ConfigSource,
    ConfigValueKind, CreateGrantPayload, CreateProposalPayload, DeleteMediaFileResponse,
    DeleteResourceResponse, DictionaryLintRequest, DictionaryLookupRequest, DomainEvent, ErrorCode,
    GrantRequiredDetails, HealthResponse, JobApprovePayload, JobId, JobInputPayload,
    JobInputPrompt, JobKind, JobLogEntry, JobProgressSnapshot, JobResultPayload, JobSnapshot,
    JobStatus, LlmConnectionTestResponse, LlmSettingsView, MediaPolicy, MediaSignedUrls,
    MintTokenRequest, MintTokenResponse, OkResponse, Principal, ProposalTagSection,
    PurgeCountResponse, ResourceKind, ResourceRef, RevokeAllTokensResponse, RevokeResourceResponse,
    RuntimeFileInfo, RuntimeMode, SceneToTagsGroup, SceneToTagsMatch, SceneToTagsPayload,
    SceneToTagsResponse, Sensitivity, SettingEntry, SettingsMap, SettingsSchema,
    StageOutputPayload, StageOutputResponse, StudioMediaItem, StudioMediaListResponse,
    StudioMediaMetadataResponse, StudioMediaModelsResponse, StudioModelOption, SyncMediaPayload,
    SyncMediaResponse, SystemFontsResponse, SystemInfoResponse, TaggedEvent,
    UpdateLlmSettingsPayload, UploadMediaResponse, VisionImportPayload, WorkflowCompileRequest,
};

use super::export_ts_type;

pub(crate) fn export_core_ts(cfg: &Config) -> Result<(), Box<dyn Error>> {
    export_ts_type::<ErrorCode>(cfg)?;
    export_ts_type::<GrantRequiredDetails>(cfg)?;
    export_ts_type::<ComfyNodeErrorDetail>(cfg)?;
    export_ts_type::<ApiErrorDetails>(cfg)?;
    export_ts_type::<ApiError>(cfg)?;
    export_ts_type::<AgentCapability>(cfg)?;
    export_ts_type::<ResourceKind>(cfg)?;
    export_ts_type::<AccessLevel>(cfg)?;
    export_ts_type::<MediaPolicy>(cfg)?;
    export_ts_type::<Principal>(cfg)?;
    export_ts_type::<AgentTokenSummary>(cfg)?;
    export_ts_type::<AgentGrant>(cfg)?;
    export_ts_type::<AgentProposalStatus>(cfg)?;
    export_ts_type::<ProposalTagSection>(cfg)?;
    export_ts_type::<AgentProposalPatch>(cfg)?;
    export_ts_type::<AgentProposal>(cfg)?;
    export_ts_type::<AgentAuditDecision>(cfg)?;
    export_ts_type::<AgentAuditEntry>(cfg)?;
    export_ts_type::<JobId>(cfg)?;
    export_ts_type::<JobKind>(cfg)?;
    export_ts_type::<JobStatus>(cfg)?;
    export_ts_type::<JobInputPrompt>(cfg)?;
    export_ts_type::<JobProgressSnapshot>(cfg)?;
    export_ts_type::<JobResultPayload>(cfg)?;
    export_ts_type::<JobSnapshot>(cfg)?;
    export_ts_type::<JobLogEntry>(cfg)?;
    export_ts_type::<Sensitivity>(cfg)?;
    export_ts_type::<ResourceRef>(cfg)?;
    export_ts_type::<DomainEvent>(cfg)?;
    export_ts_type::<TaggedEvent>(cfg)?;
    export_ts_type::<RuntimeMode>(cfg)?;
    export_ts_type::<HealthResponse>(cfg)?;
    export_ts_type::<RuntimeFileInfo>(cfg)?;
    export_ts_type::<ConfigValueKind>(cfg)?;
    export_ts_type::<ConfigAudience>(cfg)?;
    export_ts_type::<ConfigMutability>(cfg)?;
    export_ts_type::<ConfigSource>(cfg)?;
    export_ts_type::<ConfigDescriptor>(cfg)?;
    export_ts_type::<SettingEntry>(cfg)?;
    export_ts_type::<SettingsSchema>(cfg)?;
    export_ts_type::<SettingsMap>(cfg)?;
    export_ts_type::<MintTokenRequest>(cfg)?;
    export_ts_type::<MintTokenResponse>(cfg)?;
    export_ts_type::<CreateGrantPayload>(cfg)?;
    export_ts_type::<CreateProposalPayload>(cfg)?;
    export_ts_type::<ApplyProposalResponse>(cfg)?;
    export_ts_type::<AuthWhoamiResponse>(cfg)?;
    export_ts_type::<BatchCreateProposalsPayload>(cfg)?;
    export_ts_type::<BatchCreateProposalsResponse>(cfg)?;
    export_ts_type::<BatchResolveProposalsPayload>(cfg)?;
    export_ts_type::<BatchResolveProposalsResponse>(cfg)?;
    export_ts_type::<SystemInfoResponse>(cfg)?;
    export_ts_type::<SystemFontsResponse>(cfg)?;
    export_ts_type::<AuthSessionRequest>(cfg)?;
    export_ts_type::<AuthSessionResponse>(cfg)?;
    export_ts_type::<AuthSessionLogoutResponse>(cfg)?;
    export_ts_type::<JobApprovePayload>(cfg)?;
    export_ts_type::<JobInputPayload>(cfg)?;
    export_ts_type::<DictionaryLookupRequest>(cfg)?;
    export_ts_type::<DictionaryLintRequest>(cfg)?;
    export_ts_type::<WorkflowCompileRequest>(cfg)?;
    export_ts_type::<ActiveInstanceRequest>(cfg)?;
    export_ts_type::<MediaSignedUrls>(cfg)?;
    export_ts_type::<OkResponse>(cfg)?;
    export_ts_type::<DeleteResourceResponse>(cfg)?;
    export_ts_type::<RevokeResourceResponse>(cfg)?;
    export_ts_type::<RevokeAllTokensResponse>(cfg)?;
    export_ts_type::<PurgeCountResponse>(cfg)?;
    export_ts_type::<BatchJobResponse>(cfg)?;
    export_ts_type::<CancelBatchResponse>(cfg)?;
    export_ts_type::<LlmSettingsView>(cfg)?;
    export_ts_type::<UpdateLlmSettingsPayload>(cfg)?;
    export_ts_type::<LlmConnectionTestResponse>(cfg)?;
    export_ts_type::<SceneToTagsPayload>(cfg)?;
    export_ts_type::<SceneToTagsMatch>(cfg)?;
    export_ts_type::<SceneToTagsGroup>(cfg)?;
    export_ts_type::<SceneToTagsResponse>(cfg)?;
    export_ts_type::<StudioMediaItem>(cfg)?;
    export_ts_type::<StudioMediaListResponse>(cfg)?;
    export_ts_type::<StudioMediaMetadataResponse>(cfg)?;
    export_ts_type::<DeleteMediaFileResponse>(cfg)?;
    export_ts_type::<StudioModelOption>(cfg)?;
    export_ts_type::<StudioMediaModelsResponse>(cfg)?;
    export_ts_type::<StageOutputPayload>(cfg)?;
    export_ts_type::<StageOutputResponse>(cfg)?;
    export_ts_type::<UploadMediaResponse>(cfg)?;
    export_ts_type::<SyncMediaPayload>(cfg)?;
    export_ts_type::<SyncMediaResponse>(cfg)?;
    export_ts_type::<VisionImportPayload>(cfg)?;
    export_ts_type::<AddMediaToVisionResponse>(cfg)?;
    Ok(())
}

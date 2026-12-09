use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AgentCapability {
    MetaRead,
    SceneRead,
    ScenePropose,
    SceneWrite,
    RunRead,
    RunSubmit,
    AssetRead,
    LoraRead,
    LoraWrite,
    ComputeRead,
    ComputeControl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ResourceKind {
    Collection,
    Scene,
    Run,
    Asset,
    LoraProject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AccessLevel {
    Read,
    Propose,
    Run,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum MediaPolicy {
    MetadataOnly,
    SafeImagesOnly,
    IncludeNsfw,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Principal {
    Owner,
    #[serde(rename_all = "camelCase")]
    Agent {
        token_id: String,
        capabilities: Vec<AgentCapability>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        expires_at: Option<DateTime<Utc>>,
    },
}

impl Principal {
    pub fn id(&self) -> &str {
        match self {
            Self::Owner => "owner",
            Self::Agent { token_id, .. } => token_id.as_str(),
        }
    }

    pub fn is_owner(&self) -> bool {
        matches!(self, Self::Owner)
    }

    pub fn has_capability(&self, capability: AgentCapability) -> bool {
        match self {
            Self::Owner => true,
            Self::Agent { capabilities, .. } => capabilities.contains(&capability),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentTokenSummary {
    pub id: String,
    pub name: String,
    pub capabilities: Vec<AgentCapability>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentGrant {
    pub id: String,
    pub token_id: String,
    pub resource_kind: ResourceKind,
    pub resource_id: String,
    pub access_level: AccessLevel,
    pub media_policy: MediaPolicy,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AgentProposalStatus {
    Pending,
    Applied,
    Discarded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProposalTagSection {
    pub title: String,
    #[serde(default)]
    pub tokens: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum AgentProposalPatch {
    #[serde(rename_all = "camelCase")]
    SetCaptionOverride {
        project_name: String,
        sha256: String,
        caption_override: String,
    },
    #[serde(rename_all = "camelCase")]
    PatchScene {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        scene_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        collection_title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        section_title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        sections: Option<Vec<ProposalTagSection>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        positive: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        add_tokens: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        remove_tokens: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        negative: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        add_negative: Option<Vec<String>>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentProposal {
    pub id: String,
    pub token_id: String,
    pub resource_kind: ResourceKind,
    pub resource_id: String,
    pub summary: String,
    pub patch: AgentProposalPatch,
    pub status: AgentProposalStatus,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resolved_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AgentAuditDecision {
    Allow,
    Deny,
    Redacted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentAuditEntry {
    pub id: i64,
    pub token_id: String,
    pub transport: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resource_kind: Option<ResourceKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resource_id: Option<String>,
    pub decision: AgentAuditDecision,
    pub created_at: DateTime<Utc>,
}

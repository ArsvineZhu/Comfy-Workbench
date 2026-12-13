use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::auth::{AgentProposal, ResourceKind};
use crate::jobs::{JobId, JobInputPrompt, JobKind, JobLogEntry, JobProgressSnapshot, JobStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Sensitivity {
    Public,
    UserContent,
    SensitiveMedia,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResourceRef {
    pub kind: ResourceKind,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DomainEvent {
    #[serde(rename_all = "camelCase")]
    JobStateChanged {
        job_id: JobId,
        kind: JobKind,
        status: JobStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        pending_prompt: Option<JobInputPrompt>,
    },
    #[serde(rename_all = "camelCase")]
    JobProgress {
        job_id: JobId,
        progress: JobProgressSnapshot,
    },
    #[serde(rename_all = "camelCase")]
    JobLogAppended { entry: JobLogEntry },
    #[serde(rename_all = "camelCase")]
    BatchStatusChanged {
        batch_id: String,
        updated_at: DateTime<Utc>,
        output_changed: bool,
    },
    #[serde(rename_all = "camelCase")]
    RunUpdated {
        submission_id: String,
        state: String,
        updated_at: DateTime<Utc>,
    },
    #[serde(rename_all = "camelCase")]
    InstanceStatusChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        active_url: Option<String>,
        online: bool,
    },
    #[serde(rename_all = "camelCase")]
    ComfyProgress {
        prompt_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        node_id: Option<String>,
        value: u32,
        max: u32,
    },
    #[serde(rename_all = "camelCase")]
    ComfyPreview {
        prompt_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        node_id: Option<String>,
        mime_type: String,
        data_url: String,
    },
    #[serde(rename_all = "camelCase")]
    NsfwVerdictResolved {
        cache_key: String,
        is_nsfw: bool,
        level: String,
        score: f64,
        source: String,
    },
    #[serde(rename_all = "camelCase")]
    CollectionUpdated {
        collection_id: String,
        revision: String,
        updated_at: DateTime<Utc>,
    },
    #[serde(rename_all = "camelCase")]
    AgentGrantChanged {
        token_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        grant_id: Option<String>,
        action: String,
    },
    #[serde(rename_all = "camelCase")]
    AgentProposalCreated { proposal: Box<AgentProposal> },
    #[serde(rename_all = "camelCase")]
    SettingsChanged {
        keys: Vec<String>,
        updated_at: DateTime<Utc>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaggedEvent {
    pub id: u64,
    pub timestamp_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resource_ref: Option<ResourceRef>,
    pub sensitivity: Sensitivity,
    pub event: DomainEvent,
}

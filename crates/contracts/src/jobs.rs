mod payloads;

use std::collections::BTreeMap;
use std::fmt;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::training::{
    ColabStageOutcome, ColabTrainOutcome, TagProjectResponse, TrainingProgressSnapshot,
};
use crate::vision::NsfwScanSummary;

pub use payloads::{ColabSyncJobPayload, ColabTrainJobPayload, ColabUpJobPayload, JobPayload};

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(transparent)]
#[ts(as = "String")]
pub struct JobId(pub String);

impl JobId {
    pub fn new() -> Self {
        Self(Uuid::new_v4().simple().to_string())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Default for JobId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for JobId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<String> for JobId {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for JobId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum JobKind {
    ColabUp,
    ColabSync,
    ColabFetchModels,
    ColabTrain,
    ColabAttachTrain,
    LocalSync,
    ModelDownload,
    LoraTag,
    LoraWatermarkScan,
    StudioBatch,
    VisionAnalyze,
}

impl JobKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ColabUp => "colabUp",
            Self::ColabSync => "colabSync",
            Self::ColabFetchModels => "colabFetchModels",
            Self::ColabTrain => "colabTrain",
            Self::ColabAttachTrain => "colabAttachTrain",
            Self::LocalSync => "localSync",
            Self::ModelDownload => "modelDownload",
            Self::LoraTag => "loraTag",
            Self::LoraWatermarkScan => "loraWatermarkScan",
            Self::StudioBatch => "studioBatch",
            Self::VisionAnalyze => "visionAnalyze",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum JobStatus {
    Queued,
    Running,
    AwaitingApproval,
    WaitingInput,
    Cancelling,
    Cancelled,
    Succeeded,
    Failed,
    Reconciling,
}

impl JobStatus {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Cancelled | Self::Succeeded | Self::Failed)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::AwaitingApproval => "awaitingApproval",
            Self::WaitingInput => "waitingInput",
            Self::Cancelling => "cancelling",
            Self::Cancelled => "cancelled",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Reconciling => "reconciling",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobInputPrompt {
    pub prompt_id: String,
    pub kind: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JobProgressSnapshot {
    #[serde(rename_all = "camelCase")]
    WatermarkScan {
        scanned: usize,
        failed: usize,
        total: usize,
    },
    #[serde(rename_all = "camelCase")]
    ModelDownload {
        downloaded_bytes: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        total_bytes: Option<u64>,
        #[serde(default)]
        resumed_from_bytes: u64,
    },
    #[serde(rename_all = "camelCase")]
    LoraTag {
        current: usize,
        total: usize,
        newly_tagged: usize,
        cached_hits: usize,
        failed: usize,
        backend: String,
    },
    #[serde(rename_all = "camelCase")]
    NsfwScan {
        current: usize,
        total: usize,
    },
    #[serde(rename_all = "camelCase")]
    TrainingStage {
        stage: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        session: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        prepared_count: Option<usize>,
    },
    TrainingMetrics(TrainingProgressSnapshot),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JobResultPayload {
    #[serde(rename_all = "camelCase")]
    WatermarkScan {
        scanned: usize,
        failed: usize,
        total: usize,
    },
    #[serde(rename_all = "camelCase")]
    ColabShare {
        url: String,
        session: String,
        remote_port: u16,
    },
    #[serde(rename_all = "camelCase")]
    LocalSync {
        nodes: BTreeMap<String, Vec<String>>,
        file_count: usize,
    },
    #[serde(rename_all = "camelCase")]
    ColabUp {
        session: String,
        tunnel_active: bool,
        online: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        url: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ColabSync {
        session: String,
        workflows: Vec<String>,
        bundled_nodes: BTreeMap<String, usize>,
        restarted: bool,
    },
    #[serde(rename_all = "camelCase")]
    ColabFetchModels {
        session: String,
        model_count: usize,
    },
    #[serde(rename_all = "camelCase")]
    StudioBatch {
        batch_id: String,
        run_ids: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    ModelDownload {
        model_id: String,
        bytes: u64,
        sha256: String,
        #[serde(default)]
        resumed_from_bytes: u64,
    },
    NsfwScan(NsfwScanSummary),
    LoraTag(TagProjectResponse),
    ColabTrain(ColabTrainOutcome),
    ColabStage(ColabStageOutcome),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobSnapshot {
    pub id: JobId,
    pub kind: JobKind,
    pub label: String,
    pub status: JobStatus,
    pub origin_principal_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trace_id: Option<String>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finished_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub progress: Option<JobProgressSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub result: Option<JobResultPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pending_prompt: Option<JobInputPrompt>,
    pub next_log_seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobLogEntry {
    pub job_id: JobId,
    pub seq: i64,
    pub timestamp: DateTime<Utc>,
    pub level: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trace_id: Option<String>,
}

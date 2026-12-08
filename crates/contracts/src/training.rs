use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::dictionary::LintSeverity;
use crate::vision::WatermarkRegionRect;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum LoraPreset {
    Lora,
    Locon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PredictionType {
    Eps,
    Vpred,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectSummary {
    pub name: String,
    pub preset: LoraPreset,
    pub base_model: String,
    pub prediction_type: PredictionType,
    pub trigger_word: String,
    pub item_count: u32,
    pub excluded_count: u32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectItemDto {
    pub sha256: String,
    pub group_folder: String,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub caption_override: Option<String>,
    pub effective_caption: String,
    pub excluded: bool,
    pub mask_rects: Vec<WatermarkRegionRect>,
    pub is_nsfw: bool,
    pub redacted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub media_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thumb_url: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectDetail {
    pub summary: LoraProjectSummary,
    pub config: serde_json::Value,
    pub items: Vec<LoraProjectItemDto>,
    pub redacted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DatasetAuditIssue {
    pub code: String,
    pub severity: LintSeverity,
    pub message: String,
    pub sha256s: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tag: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DatasetAuditSummary {
    pub project_name: String,
    pub total_items: u32,
    pub included_items: u32,
    pub excluded_items: u32,
    pub duplicate_groups: Vec<Vec<String>>,
    pub trigger_word_coverage: f64,
    pub top_tags: BTreeMap<String, u32>,
    pub issues: Vec<DatasetAuditIssue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrainingPlanConfig {
    pub project_name: String,
    pub preset: LoraPreset,
    pub base_model: String,
    pub prediction_type: PredictionType,
    pub trigger_word: String,
    pub vram_gb: u32,
    pub network_dim: u32,
    pub network_alpha: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub conv_dim: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub conv_alpha: Option<u32>,
    pub resolution: u32,
    pub batch_size: u32,
    pub max_train_steps: u32,
    pub epochs: u32,
    pub learning_rate: f64,
    pub text_encoder_lr: f64,
    pub optimizer: String,
    pub lr_scheduler: String,
    pub save_every_n_epochs: u32,
    pub seed: u64,
    pub keep_last_n_states: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrainingProgressSnapshot {
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub epoch: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub total_epochs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub step: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub total_steps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub loss: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub learning_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub latest_checkpoint: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColabReadinessReport {
    pub project_name: String,
    pub raw_item_count: u32,
    pub active_item_count: u32,
    pub authenticated: bool,
    pub session_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_name: Option<String>,
    #[serde(default)]
    pub sessions: Vec<String>,
    pub drive_mounted: bool,
    pub venv_ready: bool,
    pub sd_scripts_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gpu_name: Option<String>,
    #[serde(default)]
    pub vram_total_mib: u32,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorCalibrationProfile {
    pub schema_version: u32,
    pub name: String,
    pub sample_count: u32,
    pub target_l_mean: f64,
    pub target_a_mean: f64,
    pub target_b_mean: f64,
    pub target_l_std: f64,
    pub target_a_std: f64,
    pub target_b_std: f64,
    pub source_l_mean: f64,
    pub source_a_mean: f64,
    pub source_b_mean: f64,
    pub source_l_std: f64,
    pub source_a_std: f64,
    pub source_b_std: f64,
    pub l_shift: f64,
    pub a_shift: f64,
    pub b_shift: f64,
    pub l_scale: f64,
    pub a_scale: f64,
    pub b_scale: f64,
    pub created_at: DateTime<Utc>,
}

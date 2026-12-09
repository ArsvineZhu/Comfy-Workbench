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
    #[serde(default)]
    pub auto_tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rating: Option<String>,
    #[serde(default)]
    pub watermark_candidates: u32,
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
pub struct DatasetAuditSummaryStats {
    pub total_raw: u32,
    pub excluded_count: u32,
    pub corrupt_count: u32,
    pub active_count: u32,
    pub gold_res_count: u32,
    pub medium_res_count: u32,
    pub low_res_count: u32,
    pub downscale_count: u32,
    pub duplicate_cluster_count: u32,
    pub untagged_count: u32,
    pub tagged_count: u32,
    pub lighting_covered_count: u32,
    pub unique_tag_count: u32,
    pub avg_tags_per_image: f64,
    pub char_quota_warn_pct: f64,
    pub min_short_side_warn: u32,
    pub max_long_side: u32,
    pub dhash_max_distance: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditCorruptFile {
    pub sha256: String,
    pub rel_path: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditLowResFile {
    pub sha256: String,
    pub rel_path: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditBucketEntry {
    pub width: u32,
    pub height: u32,
    pub label: String,
    pub count: u32,
    pub percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditFolderEntry {
    pub folder: String,
    pub count: u32,
    pub percent: f64,
    pub warn: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditDuplicateMember {
    pub sha256: String,
    pub rel_path: String,
    pub width: u32,
    pub height: u32,
    pub min_distance: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditDuplicateCluster {
    pub index: u32,
    pub members: Vec<AuditDuplicateMember>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditCharacterEntry {
    pub name: String,
    pub count: u32,
    pub percent: f64,
    pub warn: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditTagFreqEntry {
    pub name: String,
    pub count: u32,
    pub percent: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditTagOutlier {
    pub sha256: String,
    pub rel_path: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DatasetAuditReport {
    pub project_name: String,
    pub summary: DatasetAuditSummaryStats,
    pub corrupt_files: Vec<AuditCorruptFile>,
    pub low_res_files: Vec<AuditLowResFile>,
    pub buckets: Vec<AuditBucketEntry>,
    pub folders: Vec<AuditFolderEntry>,
    pub duplicate_clusters: Vec<AuditDuplicateCluster>,
    pub characters: Vec<AuditCharacterEntry>,
    pub styles: Vec<AuditTagFreqEntry>,
    pub lighting: Vec<AuditTagFreqEntry>,
    pub tag_stats: Vec<AuditTagFreqEntry>,
    pub no_lighting_files: Vec<String>,
    pub tag_outliers: Vec<AuditTagOutlier>,
    pub trigger_word_coverage: f64,
    pub top_tags: BTreeMap<String, u32>,
    pub issues: Vec<DatasetAuditIssue>,
}

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrainingPlanConfig {
    pub project_name: String,
    pub preset: LoraPreset,
    pub base_model: String,
    pub prediction_type: PredictionType,
    pub trigger_word: String,
    pub vram_gb: u32,
    #[serde(default)]
    pub image_count: u32,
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
    #[serde(default)]
    pub grad_accum: u32,
    #[serde(default)]
    pub steps_per_epoch: u32,
    pub max_train_steps: u32,
    pub epochs: u32,
    #[serde(default)]
    pub lr_warmup_steps: u32,
    pub learning_rate: f64,
    pub text_encoder_lr: f64,
    pub optimizer: String,
    pub lr_scheduler: String,
    pub save_every_n_epochs: u32,
    #[serde(default)]
    pub masked_loss: bool,
    #[serde(default)]
    pub gradient_checkpointing: bool,
    #[serde(default)]
    pub scale_v_pred_loss: bool,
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
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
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
    #[serde(default)]
    pub base_model_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_model_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gpu_name: Option<String>,
    #[serde(default)]
    pub vram_used_mib: u32,
    #[serde(default)]
    pub vram_free_mib: u32,
    #[serde(default)]
    pub vram_total_mib: u32,
    #[serde(default)]
    pub comfy_running: bool,
    #[serde(default)]
    pub comfy_queue_running: u32,
    #[serde(default)]
    pub train_running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub train_pid: Option<u32>,
    #[serde(default)]
    pub remote_checkpoints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub train_progress: Option<TrainingProgressSnapshot>,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorRegimeCentroid {
    pub bg_l50: f64,
    pub bg_l90: f64,
    pub highlight_ratio: f64,
    pub ambient_a: f64,
    pub ambient_b: f64,
    pub skin_l50: f64,
    pub skin_contrast: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorSkinAnchors {
    pub quantiles: Vec<f64>,
    pub luma: Vec<f64>,
    pub chroma: Vec<f64>,
    pub hue_deg: Vec<f64>,
    pub swatches: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorFilmicStats {
    pub black_floor_l: f64,
    pub highlight_ceiling_l: f64,
    pub shadow_floor: f64,
    pub highlight_rolloff: f64,
    pub sun_halation: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorCalibrationRegime {
    pub id: String,
    pub label: String,
    pub sample_count: u32,
    pub low_confidence: bool,
    pub centroid: ColorRegimeCentroid,
    pub skin_anchors: ColorSkinAnchors,
    pub filmic: ColorFilmicStats,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorCalibrationProfile {
    pub version: u32,
    pub name: String,
    pub strategy: String,
    pub cluster_count: u32,
    pub source_count: u32,
    pub used_count: u32,
    pub skipped_count: u32,
    pub override_count: u32,
    pub regimes: Vec<ColorCalibrationRegime>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorCalibrationRegimeOption {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorCalibrationItem {
    pub rel_path: String,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub auto_regime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effective_regime: Option<String>,
    pub overridden: bool,
    pub reason: String,
    pub skipped: bool,
    pub skin_coverage: f64,
    pub bg_l50: f64,
    pub ambient_b: f64,
    pub skin_l50: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColorCalibrationWorkspace {
    pub profile: ColorCalibrationProfile,
    pub available_regimes: Vec<ColorCalibrationRegimeOption>,
    pub items: Vec<ColorCalibrationItem>,
    #[serde(default)]
    pub published_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectDetail {
    pub summary: LoraProjectSummary,
    pub config: serde_json::Value,
    pub items: Vec<LoraProjectItemDto>,
    pub redacted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub audit_data: Option<DatasetAuditReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub plan_summary: Option<TrainingPlanConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub calibration: Option<ColorCalibrationWorkspace>,
}

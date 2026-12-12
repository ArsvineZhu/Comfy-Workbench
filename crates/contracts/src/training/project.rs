use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use ts_rs::TS;

use super::{ColorCalibrationWorkspace, DatasetAuditReport, TrainingPlanConfig};
use crate::vision::{VisionComputeMode, WatermarkRegionRect};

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
pub struct QuickTagGroup {
    pub name: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

const fn default_target_steps() -> u32 {
    1800
}
const fn default_effective_batch() -> u32 {
    4
}
const fn default_general_threshold() -> f64 {
    0.35
}
const fn default_min_short_side_warn() -> u32 {
    512
}
const fn default_max_long_side() -> u32 {
    1536
}
const fn default_dhash_max_distance() -> u32 {
    6
}
const fn default_char_quota_warn_pct() -> f64 {
    25.0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectConfig {
    #[serde(default = "default_target_steps")]
    pub target_steps: u32,
    #[serde(default = "default_effective_batch")]
    pub effective_batch: u32,
    #[serde(default = "default_general_threshold")]
    pub general_threshold: f64,
    #[serde(default = "default_min_short_side_warn")]
    pub min_short_side_warn: u32,
    #[serde(default = "default_max_long_side")]
    pub max_long_side: u32,
    #[serde(default = "default_dhash_max_distance")]
    pub dhash_max_distance: u32,
    #[serde(default = "default_char_quota_warn_pct")]
    pub char_quota_warn_pct: f64,
    #[serde(default)]
    pub extra_blacklist: Vec<String>,
    #[serde(default)]
    pub keep_tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub network_dim: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub network_alpha: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub conv_dim: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub conv_alpha: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unet_lr: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quick_tag_groups: Option<Vec<QuickTagGroup>>,
}

impl Default for LoraProjectConfig {
    fn default() -> Self {
        Self {
            target_steps: default_target_steps(),
            effective_batch: default_effective_batch(),
            general_threshold: default_general_threshold(),
            min_short_side_warn: default_min_short_side_warn(),
            max_long_side: default_max_long_side(),
            dhash_max_distance: default_dhash_max_distance(),
            char_quota_warn_pct: default_char_quota_warn_pct(),
            extra_blacklist: Vec::new(),
            keep_tags: Vec::new(),
            network_dim: None,
            network_alpha: None,
            conv_dim: None,
            conv_alpha: None,
            unet_lr: None,
            quick_tag_groups: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectPaths {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub staging_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dataset_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reports_dir: Option<String>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectDetail {
    pub summary: LoraProjectSummary,
    #[serde(default)]
    pub config: LoraProjectConfig,
    #[serde(default)]
    pub paths: LoraProjectPaths,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraBaseModelEntry {
    pub id: String,
    pub filename: String,
    pub group: String,
    pub prediction_type: PredictionType,
    pub size_hint: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateLoraProjectPayload {
    pub name: String,
    pub preset: LoraPreset,
    pub base_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prediction_type: Option<PredictionType>,
    #[serde(default)]
    pub trigger_word: String,
    #[serde(default)]
    pub config: LoraProjectConfig,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraConfigPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub preset: Option<LoraPreset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub base_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prediction_type: Option<PredictionType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trigger_word: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_steps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effective_batch: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub general_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub min_short_side_warn: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_long_side: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dhash_max_distance: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub char_quota_warn_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub extra_blacklist: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub keep_tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub network_dim: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub network_alpha: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub conv_dim: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub conv_alpha: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unet_lr: Option<f64>,
    #[serde(default, skip_serializing_if = "NullablePatch::is_keep")]
    #[ts(optional = nullable, as = "Option<Vec<QuickTagGroup>>")]
    #[schemars(with = "Option<Vec<QuickTagGroup>>")]
    pub quick_tag_groups: NullablePatch<Vec<QuickTagGroup>>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub enum NullablePatch<T> {
    #[default]
    Keep,
    Clear,
    Set(T),
}

impl<T> NullablePatch<T> {
    pub const fn is_keep(&self) -> bool {
        matches!(self, Self::Keep)
    }
}

impl<T: Serialize> Serialize for NullablePatch<T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Keep | Self::Clear => serializer.serialize_none(),
            Self::Set(val) => serializer.serialize_some(val),
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for NullablePatch<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Option::<T>::deserialize(deserializer).map(|opt| opt.map_or(Self::Clear, Self::Set))
    }
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateLoraProjectItemPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub group_folder: Option<String>,
    #[serde(default, skip_serializing_if = "NullablePatch::is_keep")]
    #[ts(optional = nullable, as = "Option<String>")]
    #[schemars(with = "Option<String>")]
    pub caption_override: NullablePatch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub excluded: Option<bool>,
    #[serde(default, skip_serializing_if = "NullablePatch::is_keep")]
    #[ts(optional = nullable, as = "Option<Vec<WatermarkRegionRect>>")]
    #[schemars(with = "Option<Vec<WatermarkRegionRect>>")]
    pub mask_rects: NullablePatch<Vec<WatermarkRegionRect>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpsertLoraProjectItemResponse {
    pub updated: bool,
    pub project: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpsertLoraItemEntry {
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub group_folder: Option<String>,
    #[serde(default, skip_serializing_if = "NullablePatch::is_keep")]
    #[ts(optional = nullable, as = "Option<String>")]
    #[schemars(with = "Option<String>")]
    pub caption_override: NullablePatch<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub excluded: Option<bool>,
    #[serde(default, skip_serializing_if = "NullablePatch::is_keep")]
    #[ts(optional = nullable, as = "Option<Vec<WatermarkRegionRect>>")]
    #[schemars(with = "Option<Vec<WatermarkRegionRect>>")]
    pub mask_rects: NullablePatch<Vec<WatermarkRegionRect>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpsertLoraItemsPayload {
    pub items: Vec<BatchUpsertLoraItemEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpsertLoraItemsResponse {
    pub ok: bool,
    pub updated_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteLoraItemsPayload {
    pub sha256s: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteLoraItemsResponse {
    pub ok: bool,
    pub deleted_count: usize,
    pub remaining_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BatchTagsPayload {
    pub sha256s: Vec<String>,
    #[serde(default)]
    pub add_tags: Vec<String>,
    #[serde(default)]
    pub remove_tags: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BatchTagsResponse {
    pub ok: bool,
    pub updated_count: usize,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TagProjectPayload {
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub compute_mode: VisionComputeMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub raw_threshold: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TagProjectResponse {
    pub newly_tagged: usize,
    pub cached_hits: usize,
    pub failed: usize,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrepareLoraProjectPayload {
    #[serde(default)]
    pub allow_untagged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrepareLoraProjectSummary {
    pub prepared_count: usize,
    pub skipped_excluded: usize,
    pub skipped_corrupt: usize,
    pub downscaled_count: usize,
    pub masked_count: usize,
    pub has_alpha_masks: bool,
    pub dataset_dir: String,
    pub manifest_path: String,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanLoraProjectPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub preset: Option<LoraPreset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_steps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub vram_gb: Option<f64>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkScanPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub threshold: Option<f64>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CalibrateLoraProjectPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub strategy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cluster_count: Option<u32>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub recompute: bool,
    #[serde(default)]
    pub reset_overrides: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationOverridePayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rel_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub regime: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub overrides: BTreeMap<String, Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub strategy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cluster_count: Option<u32>,
}

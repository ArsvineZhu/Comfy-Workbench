use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::assets::{AssetNsfwVerdict, AssetPalette, AssetTag};
use crate::jobs::JobId;

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct VisionAnalyzeRequest {
    #[serde(default = "default_true")]
    pub tag: bool,
    #[serde(default = "default_true")]
    pub palette: bool,
    #[serde(default)]
    pub character_colors: bool,
    #[serde(default)]
    pub watermarks: bool,
    #[serde(default = "default_true")]
    pub use_subject_mask: bool,
    #[serde(default)]
    pub prefer_cloud: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub raw_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub color_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub watermark_threshold: Option<f64>,
}

impl Default for VisionAnalyzeRequest {
    fn default() -> Self {
        Self {
            tag: true,
            palette: true,
            character_colors: false,
            watermarks: false,
            use_subject_mask: true,
            prefer_cloud: false,
            raw_threshold: None,
            color_count: None,
            watermark_threshold: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkRegionRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkCandidateDto {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub confidence: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CharacterColorDto {
    pub hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveAssetTagItem {
    pub tag: String,
    pub category: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub score: Option<f64>,
    pub source: String,
    pub zh: String,
    pub group: String,
    pub is_nsfw: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveAssetTags {
    pub sha256: String,
    pub tags: Vec<EffectiveAssetTagItem>,
    pub removed_tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub nsfw: Option<AssetNsfwVerdict>,
    pub redacted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VisionAnalysisResult {
    pub sha256: String,
    pub tags: Vec<AssetTag>,
    pub palettes: Vec<AssetPalette>,
    pub character_colors: Vec<CharacterColorDto>,
    pub watermark_candidates: Vec<WatermarkCandidateDto>,
    pub watermark_regions: Vec<WatermarkRegionRect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub nsfw: Option<AssetNsfwVerdict>,
    pub used_cloud: bool,
    pub redacted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NsfwScanSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub job_id: Option<JobId>,
    pub total: u32,
    pub scanned: u32,
    pub nsfw_count: u32,
    pub safe_count: u32,
    pub failed: u32,
}

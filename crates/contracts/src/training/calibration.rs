use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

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

use schemars::JsonSchema;
use serde::Deserialize;
use workbench_contracts::{LoraConfigPatch, LoraPreset};

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectParams {
    pub project_name: String,
    #[serde(default)]
    pub redact_images: Option<bool>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProposeCaptionParams {
    pub project_name: String,
    pub sha256: String,
    pub caption: String,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraBatchCaptionEntry {
    pub sha256: String,
    pub caption: String,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProposeCaptionsBatchParams {
    pub project_name: String,
    pub items: Vec<LoraBatchCaptionEntry>,
    #[serde(default)]
    pub allow_missing_trigger: Option<bool>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraReadinessParams {
    pub project_name: String,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraPlanParams {
    pub project_name: String,
    #[serde(default)]
    pub preset: Option<LoraPreset>,
    #[serde(default)]
    pub target_steps: Option<u32>,
    #[serde(default)]
    pub vram_gb: Option<f64>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraPrepareParams {
    pub project_name: String,
    #[serde(default)]
    pub allow_untagged: Option<bool>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraStartTrainingParams {
    pub project_name: String,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub gpu: Option<String>,
    #[serde(default)]
    pub preset: Option<LoraPreset>,
    #[serde(default)]
    pub resume: Option<bool>,
    #[serde(default)]
    pub target_steps: Option<u32>,
    #[serde(default)]
    pub auto_deploy: Option<bool>,
    #[serde(default)]
    pub allow_untagged: Option<bool>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraStageSessionParams {
    pub project_name: String,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub checkpoint_name: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraWatermarkScanParams {
    pub project_name: String,
    #[serde(default)]
    pub threshold: Option<f64>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraItemExcludeParams {
    pub project_name: String,
    pub sha256: String,
    pub excluded: bool,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraConfigUpdateParams {
    pub project_name: String,
    pub patch: LoraConfigPatch,
}

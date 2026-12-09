use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use super::{TagToken, WorkflowControlField, WorkflowSummary};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DetailedControlField {
    pub key: String,
    pub node_id: String,
    pub input_name: String,
    pub label: String,
    pub label_en: String,
    pub group: String,
    pub scope: String,
    pub kind: String,
    pub default_value: Value,
    pub value: Value,
    pub advanced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub binding_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub enabled_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub step: Option<f64>,
}

impl From<DetailedControlField> for WorkflowControlField {
    fn from(field: DetailedControlField) -> Self {
        Self {
            key: field.key,
            label: field.label,
            group: field.group,
            scope: field.scope,
            control_type: field.kind,
            default_value: field.default_value,
            options: field
                .options
                .map(|opts| opts.into_iter().map(Value::String).collect()),
            min: field.min,
            max: field.max,
            step: field.step,
            binding_key: field.binding_key,
            enabled_by: field.enabled_by,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSchema {
    pub summary: WorkflowSummary,
    pub has_prompt_node: bool,
    pub has_modes_node: bool,
    pub is_vpred: bool,
    pub bindings: BTreeMap<String, String>,
    pub controls: Vec<DetailedControlField>,
    pub state: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompiledWorkflow {
    pub prompt: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub seed_used: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum InheritanceLayer {
    Preset,
    Shared,
    Scene,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum TokenPolarity {
    Positive,
    Negative,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedTokenEntry {
    pub token: TagToken,
    pub layer: InheritanceLayer,
    pub source_label: String,
    pub suppressed: bool,
    pub polarity: TokenPolarity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub section_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shared_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompiledScenePrompt {
    pub positive: String,
    pub negative: String,
    pub display_positive: String,
    pub display_negative: String,
    pub positive_tokens: Vec<ResolvedTokenEntry>,
    pub negative_tokens: Vec<ResolvedTokenEntry>,
    pub suppressed_count: usize,
}

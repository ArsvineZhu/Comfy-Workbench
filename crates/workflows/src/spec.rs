use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::Value;

use crate::error::WorkflowError;

pub const WORKFLOW_MODES_SPEC_JSON: &str = include_str!("../spec/workflow_modes.json");
pub const NODE_SPECS_JSON: &str = include_str!("../spec/node_specs.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowModesSpec {
    pub schema_version: u32,
    pub mode_class: String,
    pub switch_class: String,
    pub primitive_float_class: String,
    pub shared_number_inputs: Vec<String>,
    pub inputs: Vec<ModeInputSpec>,
    pub outputs: Vec<ModeOutputSpec>,
    pub post_fold_rules: Vec<PostFoldRuleSpec>,
    pub default_output_classes: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeInputSpec {
    pub name: String,
    pub kind: ModeInputKind,
    #[serde(default)]
    pub allowed: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModeInputKind {
    Enum,
    Bool,
    Ratio,
    Number,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeOutputSpec {
    pub slot: usize,
    pub name: String,
    pub kind: ModeOutputKind,
    pub expr: ModeOutputExpr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModeOutputKind {
    Bool,
    Float,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ModeOutputExpr {
    Eq {
        input: String,
        value: String,
    },
    AndNonzero {
        flag: String,
        number: String,
    },
    Gt {
        input: String,
        value: f64,
    },
    Input {
        input: String,
    },
    #[serde(rename_all = "camelCase")]
    IfOutputElse {
        condition: String,
        then_input: String,
        else_value: f64,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostFoldRuleSpec {
    pub class_type: String,
    pub when_input_false: String,
    pub drop_linked_input: String,
    #[serde(default)]
    pub set_inputs: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumericConstraint {
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeSpecs {
    pub schema_version: u32,
    pub seed_inputs: BTreeSet<String>,
    pub subgraph_widget_types: BTreeSet<String>,
    pub combo_object_info_map: BTreeMap<String, [String; 2]>,
    pub static_widget_slots: BTreeMap<String, Vec<Option<String>>>,
    pub static_option_hints: BTreeMap<String, Vec<String>>,
    pub labels: BTreeMap<String, String>,
    pub labels_en: BTreeMap<String, String>,
    pub group_rules: BTreeMap<String, String>,
    pub node_class_groups: BTreeMap<String, String>,
    pub postprocess_subgraph_classes: BTreeSet<String>,
    pub postprocess_subgraph_bindings: BTreeSet<String>,
    pub postprocess_subgraph_mode_slots: BTreeSet<usize>,
    pub primary_keys: BTreeSet<String>,
    pub constraints: BTreeMap<String, NumericConstraint>,
    pub collection_scoped_groups: BTreeSet<String>,
    pub collection_scoped_bindings: BTreeSet<String>,
    pub collection_scoped_inputs: BTreeSet<String>,
    pub image_bindings: BTreeSet<String>,
    pub image_toggle_inputs: BTreeMap<String, String>,
    pub vpred_node_classes: BTreeSet<String>,
}

static WORKFLOW_MODES_SPEC: OnceLock<Result<WorkflowModesSpec, String>> = OnceLock::new();
static NODE_SPECS: OnceLock<Result<NodeSpecs, String>> = OnceLock::new();

pub fn workflow_modes_spec() -> Result<&'static WorkflowModesSpec, WorkflowError> {
    let loaded = WORKFLOW_MODES_SPEC.get_or_init(|| {
        serde_json::from_str::<WorkflowModesSpec>(WORKFLOW_MODES_SPEC_JSON)
            .map_err(|err| err.to_string())
    });
    match loaded {
        Ok(spec) => Ok(spec),
        Err(msg) => Err(WorkflowError::InvalidWorkflow(format!(
            "failed to parse embedded workflow_modes.json: {msg}"
        ))),
    }
}

pub fn node_specs() -> Result<&'static NodeSpecs, WorkflowError> {
    let loaded = NODE_SPECS.get_or_init(|| {
        serde_json::from_str::<NodeSpecs>(NODE_SPECS_JSON).map_err(|err| err.to_string())
    });
    match loaded {
        Ok(spec) => Ok(spec),
        Err(msg) => Err(WorkflowError::InvalidWorkflow(format!(
            "failed to parse embedded node_specs.json: {msg}"
        ))),
    }
}

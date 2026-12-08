use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use workbench_contracts::WorkflowSummary;

use crate::controls::{DetailedControlField, extract_controls, extract_detailed_controls};
use crate::error::WorkflowError;
use crate::graph::{iter_workflow_nodes, normalize_workflow_state, trace_binding_map};
use crate::spec::{node_specs, workflow_modes_spec};
use crate::stages::list_output_stages;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
    pub updated_at: Option<String>,
}

pub fn summarize_workflow(
    name: &str,
    workflow: &Value,
    object_info: Option<&Value>,
) -> Result<WorkflowSummary, WorkflowError> {
    let controls = extract_controls(workflow, object_info);
    let control_count = u32::try_from(controls.len()).unwrap_or(u32::MAX);
    let title = name.strip_suffix(".json").unwrap_or(name).to_owned();
    Ok(WorkflowSummary {
        name: name.to_owned(),
        title,
        control_count,
        output_stages: list_output_stages(workflow),
    })
}

pub fn build_workflow_schema(
    name: &str,
    workflow: &Value,
    saved_state: &BTreeMap<String, Value>,
    updated_at: Option<String>,
    object_info: Option<&Value>,
) -> Result<WorkflowSchema, WorkflowError> {
    let specs = node_specs()?;
    let mode_spec = workflow_modes_spec()?;
    let canonical_state = normalize_workflow_state(workflow, saved_state);
    let controls = extract_detailed_controls(workflow, &canonical_state, object_info, None, None)?;

    let mut state = canonical_state;
    for field in &controls {
        state.insert(field.key.clone(), field.value.clone());
    }

    let all_nodes = iter_workflow_nodes(workflow);
    let types: BTreeSet<&str> = all_nodes
        .iter()
        .filter_map(|n| n.get("type").and_then(Value::as_str))
        .collect();
    let is_vpred = specs
        .vpred_node_classes
        .iter()
        .any(|cls| types.contains(cls.as_str()))
        || name.to_ascii_lowercase().contains("vpred");

    let control_count = u32::try_from(controls.len()).unwrap_or(u32::MAX);
    let summary = WorkflowSummary {
        name: name.to_owned(),
        title: name.strip_suffix(".json").unwrap_or(name).to_owned(),
        control_count,
        output_stages: list_output_stages(workflow),
    };

    Ok(WorkflowSchema {
        summary,
        has_prompt_node: types.contains("PromptIDE"),
        has_modes_node: types.contains(mode_spec.mode_class.as_str()),
        is_vpred,
        bindings: trace_binding_map(workflow),
        controls,
        state,
        updated_at,
    })
}

#[must_use]
pub fn build_run_params_snapshot(
    workflow: &Value,
    prompt: &Map<String, Value>,
    overrides: &BTreeMap<String, Value>,
    seed_used: Option<u64>,
) -> Map<String, Value> {
    let mut snapshot = Map::new();
    let bindings = trace_binding_map(workflow);
    for (bkey, canonical) in &bindings {
        if let Some(val) = overrides.get(canonical).or_else(|| overrides.get(bkey)) {
            snapshot.insert(bkey.clone(), val.clone());
        }
    }
    if let Some(seed) = seed_used {
        snapshot.insert("seed".to_owned(), Value::from(seed));
    }
    snapshot.insert("compiledNodeCount".to_owned(), Value::from(prompt.len()));
    snapshot
}

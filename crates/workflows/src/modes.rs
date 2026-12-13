use std::collections::{BTreeMap, BTreeSet};

use petgraph::graphmap::DiGraphMap;
use petgraph::visit::Dfs;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::WorkflowError;
use crate::spec::{
    ModeInputKind, ModeOutputExpr, ModeOutputKind, WorkflowModesSpec, workflow_modes_spec,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct ModeValues {
    pub use_scene: bool,
    pub use_estimated_pose: bool,
    pub use_controlnet: bool,
    pub use_ipadapter: bool,
    pub use_lower_erase: bool,
    pub use_mask_erase: bool,
    pub use_wash: bool,
    pub use_upscale: bool,
    pub use_face: bool,
    pub main_denoise: f64,
}

impl ModeValues {
    #[must_use]
    pub fn outputs(&self) -> Vec<Value> {
        vec![
            Value::Bool(self.use_scene),
            Value::Bool(self.use_estimated_pose),
            Value::Bool(self.use_controlnet),
            Value::Bool(self.use_ipadapter),
            Value::Bool(self.use_lower_erase),
            Value::Bool(self.use_mask_erase),
            Value::Bool(self.use_wash),
            Value::Bool(self.use_upscale),
            Value::Bool(self.use_face),
            Value::from(self.main_denoise),
        ]
    }
}

#[derive(Debug, Clone)]
enum ParsedInput {
    Str(String),
    Bool(bool),
    Float(f64),
}

fn parse_finite_number(value: Option<&Value>, field: &str) -> Result<f64, WorkflowError> {
    value
        .filter(|v| !v.is_boolean())
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .ok_or_else(|| WorkflowError::mode_invalid(field, "must be a finite number"))
}

fn validate_inputs(
    inputs: &Map<String, Value>,
    spec: &WorkflowModesSpec,
) -> Result<BTreeMap<String, ParsedInput>, WorkflowError> {
    let mut parsed = BTreeMap::new();
    for item in &spec.inputs {
        let raw = inputs.get(&item.name);
        let value = match item.kind {
            ModeInputKind::Enum => {
                let Some(text) = raw.and_then(Value::as_str) else {
                    return Err(WorkflowError::mode_invalid(
                        &item.name,
                        format!("must be one of: {}", item.allowed.join(", ")),
                    ));
                };
                if !item.allowed.iter().any(|allowed| allowed == text) {
                    return Err(WorkflowError::mode_invalid(
                        &item.name,
                        format!("must be one of: {}", item.allowed.join(", ")),
                    ));
                }
                ParsedInput::Str(text.to_owned())
            }
            ModeInputKind::Bool => {
                let Some(flag) = raw.and_then(Value::as_bool) else {
                    return Err(WorkflowError::mode_invalid(&item.name, "must be a boolean"));
                };
                ParsedInput::Bool(flag)
            }
            ModeInputKind::Ratio => {
                let num = parse_finite_number(raw, &item.name)?;
                if !(0.0..=1.0).contains(&num) {
                    return Err(WorkflowError::mode_invalid(
                        &item.name,
                        "must be between 0.0 and 1.0",
                    ));
                }
                ParsedInput::Float(num)
            }
            ModeInputKind::Number => ParsedInput::Float(parse_finite_number(raw, &item.name)?),
        };
        parsed.insert(item.name.clone(), value);
    }
    Ok(parsed)
}

fn eval_outputs(
    parsed: &BTreeMap<String, ParsedInput>,
    spec: &WorkflowModesSpec,
) -> Result<BTreeMap<String, Value>, WorkflowError> {
    let mut by_name: BTreeMap<String, Value> = BTreeMap::new();
    for out in &spec.outputs {
        let evaluated = match &out.expr {
            ModeOutputExpr::Eq { input, value } => match parsed.get(input) {
                Some(ParsedInput::Str(actual)) => Value::Bool(actual == value),
                _ => return Err(WorkflowError::mode_invalid(input, "missing enum input")),
            },
            ModeOutputExpr::AndNonzero { flag, number } => {
                let flag_val = match parsed.get(flag) {
                    Some(ParsedInput::Bool(b)) => *b,
                    _ => return Err(WorkflowError::mode_invalid(flag, "missing bool input")),
                };
                let num_val = match parsed.get(number) {
                    Some(ParsedInput::Float(n)) => *n,
                    _ => return Err(WorkflowError::mode_invalid(number, "missing number input")),
                };
                Value::Bool(flag_val && num_val != 0.0)
            }
            ModeOutputExpr::Gt { input, value } => match parsed.get(input) {
                Some(ParsedInput::Float(n)) => Value::Bool(*n > *value),
                _ => return Err(WorkflowError::mode_invalid(input, "missing number input")),
            },
            ModeOutputExpr::Input { input } => match parsed.get(input) {
                Some(ParsedInput::Bool(b)) => Value::Bool(*b),
                Some(ParsedInput::Float(n)) => Value::from(*n),
                Some(ParsedInput::Str(s)) => Value::String(s.clone()),
                None => return Err(WorkflowError::mode_invalid(input, "missing input")),
            },
            ModeOutputExpr::IfOutputElse {
                condition,
                then_input,
                else_value,
            } => {
                let cond = by_name
                    .get(condition)
                    .and_then(Value::as_bool)
                    .ok_or_else(|| {
                        WorkflowError::mode_invalid(condition, "missing boolean output condition")
                    })?;
                if cond {
                    match parsed.get(then_input) {
                        Some(ParsedInput::Float(n)) => Value::from(*n),
                        _ => {
                            return Err(WorkflowError::mode_invalid(
                                then_input,
                                "missing float input",
                            ));
                        }
                    }
                } else {
                    Value::from(*else_value)
                }
            }
        };
        by_name.insert(out.name.clone(), evaluated);
    }
    Ok(by_name)
}

pub fn compute_modes(inputs: &Map<String, Value>) -> Result<ModeValues, WorkflowError> {
    let spec = workflow_modes_spec()?;
    let parsed = validate_inputs(inputs, spec)?;
    let outputs = eval_outputs(&parsed, spec)?;

    let get_bool = |name: &str| -> Result<bool, WorkflowError> {
        outputs
            .get(name)
            .and_then(Value::as_bool)
            .ok_or_else(|| WorkflowError::mode_invalid(name, "expected bool output"))
    };
    let get_f64 = |name: &str| -> Result<f64, WorkflowError> {
        outputs
            .get(name)
            .and_then(Value::as_f64)
            .ok_or_else(|| WorkflowError::mode_invalid(name, "expected float output"))
    };

    Ok(ModeValues {
        use_scene: get_bool("use_scene")?,
        use_estimated_pose: get_bool("use_estimated_pose")?,
        use_controlnet: get_bool("use_controlnet")?,
        use_ipadapter: get_bool("use_ipadapter")?,
        use_lower_erase: get_bool("use_lower_erase")?,
        use_mask_erase: get_bool("use_mask_erase")?,
        use_wash: get_bool("use_wash")?,
        use_upscale: get_bool("use_upscale")?,
        use_face: get_bool("use_face")?,
        main_denoise: get_f64("main_denoise")?,
    })
}

struct SwitchPlan {
    outputs: Vec<Value>,
    resolved_switches: BTreeMap<String, bool>,
    candidate_roots: BTreeSet<String>,
}

fn parse_link(value: Option<&Value>) -> Option<(String, usize)> {
    let arr = value?.as_array()?;
    if arr.len() != 2 {
        return None;
    }
    let node_id = arr.first()?.as_str()?;
    let slot = usize::try_from(arr.get(1)?.as_u64()?).ok()?;
    Some((node_id.to_owned(), slot))
}

fn node_inputs(node: &Value) -> Option<&Map<String, Value>> {
    node.get("inputs").and_then(Value::as_object)
}

fn node_class_type(node: &Value) -> Option<&str> {
    node.get("class_type").and_then(Value::as_str)
}

fn collect_ancestors(prompt: &Map<String, Value>, roots: &BTreeSet<String>) -> BTreeSet<String> {
    let mut graph: DiGraphMap<&str, ()> = DiGraphMap::new();
    for node_id in prompt.keys() {
        graph.add_node(node_id.as_str());
    }
    for (node_id, node) in prompt {
        let Some(inputs) = node_inputs(node) else {
            continue;
        };
        for value in inputs.values() {
            if let Some((src, _slot)) = parse_link(Some(value))
                && let Some((src_key, _)) = prompt.get_key_value(&src)
            {
                graph.add_edge(node_id.as_str(), src_key.as_str(), ());
            }
        }
    }

    let mut seen = BTreeSet::new();
    for root in roots {
        if let Some((root_key, _)) = prompt.get_key_value(root) {
            let mut dfs = Dfs::new(&graph, root_key.as_str());
            while let Some(visited) = dfs.next(&graph) {
                seen.insert(visited.to_owned());
            }
        }
    }
    seen
}

fn build_switch_plan(
    prompt: &Map<String, Value>,
    mode_id: &str,
    spec: &WorkflowModesSpec,
) -> Result<SwitchPlan, WorkflowError> {
    let mut mode_inputs = prompt
        .get(mode_id)
        .and_then(node_inputs)
        .cloned()
        .unwrap_or_default();
    let mut controlled = BTreeMap::new();
    let mut literal_switches = BTreeMap::new();
    for (node_id, node) in prompt {
        if node_class_type(node) == Some(spec.switch_class.as_str()) {
            let switch_val = node_inputs(node).and_then(|inp| inp.get("switch"));
            if let Some((src, slot)) = parse_link(switch_val) {
                if src == mode_id {
                    controlled.insert(node_id.clone(), slot);
                }
            } else if let Some(flag) = switch_val.and_then(Value::as_bool) {
                literal_switches.insert(node_id.clone(), flag);
            }
        }
    }

    let mut candidate_roots = BTreeSet::from([mode_id.to_owned()]);
    for field in &spec.shared_number_inputs {
        if let Some((src, slot)) = parse_link(mode_inputs.get(field)) {
            let primitive = prompt.get(&src);
            let is_valid = slot == 0
                && primitive
                    .and_then(node_class_type)
                    .is_some_and(|ct| ct == spec.primitive_float_class);
            if !is_valid {
                return Err(WorkflowError::mode_invalid(
                    field,
                    format!(
                        "requires a literal or {} output",
                        spec.primitive_float_class
                    ),
                ));
            }
            let val = primitive
                .and_then(node_inputs)
                .and_then(|inp| inp.get("value"))
                .cloned()
                .unwrap_or(Value::Null);
            mode_inputs.insert(field.clone(), val);
            candidate_roots.insert(src);
        }
    }

    let outputs = compute_modes(&mode_inputs)?.outputs();
    let bool_slots: BTreeSet<usize> = spec
        .outputs
        .iter()
        .filter(|out| out.kind == ModeOutputKind::Bool)
        .map(|out| out.slot)
        .collect();

    let mut resolved_switches = literal_switches;
    for (node_id, slot) in &controlled {
        if !bool_slots.contains(slot) {
            return Err(WorkflowError::mode_invalid(
                format!("{node_id}.switch"),
                "switch requires a boolean output from PromptIDEWorkflowModes",
            ));
        }
        let active = outputs.get(*slot).and_then(Value::as_bool).ok_or_else(|| {
            WorkflowError::mode_invalid(
                format!("{node_id}.switch"),
                "switch output slot is not boolean",
            )
        })?;
        resolved_switches.insert(node_id.clone(), active);
    }

    for (node_id, &active) in &resolved_switches {
        let Some(inputs) = prompt.get(node_id).and_then(node_inputs) else {
            return Err(WorkflowError::mode_input_missing(
                format!("{node_id}.inputs"),
                "switch node missing inputs",
            ));
        };
        let selected = if active { "on_true" } else { "on_false" };
        let Some((src, _)) = parse_link(inputs.get(selected)) else {
            return Err(WorkflowError::mode_input_missing(
                format!("{node_id}.{selected}"),
                "selected switch branch is not connected",
            ));
        };
        if !prompt.contains_key(&src) {
            return Err(WorkflowError::mode_input_missing(
                format!("{node_id}.{selected}"),
                "selected switch branch target node is missing",
            ));
        }
        for branch in ["on_true", "on_false"] {
            if let Some((branch_src, _)) = parse_link(inputs.get(branch)) {
                candidate_roots.insert(branch_src);
            }
        }
    }

    Ok(SwitchPlan {
        outputs,
        resolved_switches,
        candidate_roots,
    })
}

fn rewrite_mode_links_and_rules(
    prompt: &Map<String, Value>,
    normalized: &mut Map<String, Value>,
    mode_id: &str,
    outputs: &[Value],
    candidate_roots: &mut BTreeSet<String>,
    spec: &WorkflowModesSpec,
) -> Result<(), WorkflowError> {
    for (node_id, node) in normalized.iter_mut() {
        let ctype = node_class_type(node).map(ToOwned::to_owned);
        let Some(node_in) = node.get_mut("inputs").and_then(Value::as_object_mut) else {
            continue;
        };
        let keys: Vec<String> = node_in.keys().cloned().collect();
        for name in keys {
            if let Some((src, slot)) = parse_link(node_in.get(&name))
                && src == mode_id
            {
                let replacement = outputs.get(slot).cloned().ok_or_else(|| {
                    WorkflowError::mode_invalid(
                        format!("{node_id}.{name}"),
                        "mode output slot does not exist",
                    )
                })?;
                node_in.insert(name, replacement);
            }
        }
        if let Some(class_name) = ctype.as_deref() {
            for rule in &spec.post_fold_rules {
                if rule.class_type == class_name
                    && node_in.get(&rule.when_input_false).and_then(Value::as_bool) == Some(false)
                {
                    let dropped = node_in.remove(&rule.drop_linked_input);
                    if let Some((ref_src, _)) = parse_link(dropped.as_ref())
                        && prompt.contains_key(&ref_src)
                    {
                        candidate_roots.insert(ref_src);
                    }
                    for (k, v) in &rule.set_inputs {
                        node_in.insert(k.clone(), v.clone());
                    }
                }
            }
        }
    }
    Ok(())
}

pub fn evaluate_workflow_modes(
    prompt: Map<String, Value>,
    object_info: Option<&Value>,
) -> Result<Map<String, Value>, WorkflowError> {
    evaluate_workflow_modes_with_targets(prompt, object_info, None)
}

pub fn evaluate_workflow_modes_with_targets(
    prompt: Map<String, Value>,
    object_info: Option<&Value>,
    partial_execution_targets: Option<&[String]>,
) -> Result<Map<String, Value>, WorkflowError> {
    let spec = workflow_modes_spec()?;
    let mode_ids: Vec<String> = prompt
        .iter()
        .filter(|(_, node)| node_class_type(node) == Some(spec.mode_class.as_str()))
        .map(|(id, _)| id.clone())
        .collect();
    if mode_ids.is_empty() {
        return Ok(prompt);
    }
    if mode_ids.len() > 1 {
        return Err(WorkflowError::mode_invalid(
            &spec.mode_class,
            "at most one PromptIDEWorkflowModes node is allowed per workflow",
        ));
    }
    let Some(mode_id) = mode_ids.into_iter().next() else {
        return Ok(prompt);
    };

    let mut plan = build_switch_plan(&prompt, &mode_id, spec)?;
    let mut normalized = prompt.clone();
    rewrite_mode_links_and_rules(
        &prompt,
        &mut normalized,
        &mode_id,
        &plan.outputs,
        &mut plan.candidate_roots,
        spec,
    )?;

    let candidates = collect_ancestors(&prompt, &plan.candidate_roots);
    for (node_id, &active) in &plan.resolved_switches {
        let discard = if active { "on_false" } else { "on_true" };
        if let Some(node_in) = normalized
            .get_mut(node_id)
            .and_then(|node| node.get_mut("inputs"))
            .and_then(Value::as_object_mut)
        {
            node_in.remove(discard);
        }
    }
    normalized.remove(&mode_id);

    let mut output_types: BTreeSet<String> = spec.default_output_classes.iter().cloned().collect();
    let info_map = object_info.and_then(Value::as_object);
    if let Some(info) = info_map {
        for (ctype, meta) in info {
            if meta
                .get("output_node")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                output_types.insert(ctype.clone());
            }
        }
    }

    let mut preserve: BTreeSet<String> = normalized
        .keys()
        .filter(|id| !candidates.contains(*id))
        .cloned()
        .collect();
    if let Some(targets) = partial_execution_targets {
        for target in targets {
            if normalized.contains_key(target) {
                preserve.insert(target.clone());
            }
        }
    }
    for (node_id, node) in &normalized {
        if let Some(ctype) = node_class_type(node) {
            let is_output = partial_execution_targets.is_none() && output_types.contains(ctype);
            let is_unknown = info_map.is_some_and(|info| !info.contains_key(ctype));
            if is_output || is_unknown {
                preserve.insert(node_id.clone());
            }
        }
    }

    let needed = collect_ancestors(&normalized, &preserve);
    Ok(normalized
        .into_iter()
        .filter(|(node_id, _)| !candidates.contains(node_id) || needed.contains(node_id))
        .collect())
}

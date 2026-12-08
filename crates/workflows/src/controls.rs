use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use workbench_contracts::WorkflowControlField;

use crate::error::WorkflowError;
use crate::graph::{
    LinkTuple, as_node_id, extract_subgraphs, extract_widget_dict, normalize_workflow_state,
    parse_links, spec_metadata, subgraph_member_classes, subgraph_widget_names, trace_binding_map,
    widget_slot_names,
};
use crate::spec::{NodeSpecs, node_specs, workflow_modes_spec};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
    pub binding_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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

struct ExtractContext<'a> {
    subgraphs: BTreeMap<String, Map<String, Value>>,
    reverse_binding: BTreeMap<String, String>,
    canonical_state: BTreeMap<String, Value>,
    root_links: BTreeMap<i64, LinkTuple>,
    mode_node_ids: BTreeSet<String>,
    object_info: Option<&'a Value>,
    calibration_profiles: Option<&'a [String]>,
    image_options: Option<&'a [String]>,
    specs: &'a NodeSpecs,
}

fn infer_kind(
    input_name: &str,
    value: &Value,
    binding_key: Option<&str>,
    options: Option<&[String]>,
    specs: &NodeSpecs,
) -> String {
    if binding_key.is_some_and(|b| specs.image_bindings.contains(b)) || input_name == "image" {
        return "image".to_owned();
    }
    if value.is_boolean() {
        return "boolean".to_owned();
    }
    if options.is_some() {
        return "combo".to_owned();
    }
    if value.is_i64() || value.is_u64() {
        return "int".to_owned();
    }
    if value.is_f64() {
        return "float".to_owned();
    }
    "string".to_owned()
}

fn is_postprocess_subgraph(
    nid: &str,
    outer_node: &Map<String, Value>,
    sg: &Map<String, Value>,
    ctx: &ExtractContext<'_>,
) -> bool {
    if subgraph_member_classes(sg)
        .iter()
        .any(|c| ctx.specs.postprocess_subgraph_classes.contains(c))
    {
        return true;
    }
    let prefix = format!("{nid}:");
    if ctx.reverse_binding.iter().any(|(target, bkey)| {
        target.starts_with(&prefix) && ctx.specs.postprocess_subgraph_bindings.contains(bkey)
    }) {
        return true;
    }
    outer_node
        .get("inputs")
        .and_then(Value::as_array)
        .is_some_and(|inputs| {
            inputs.iter().any(|inp| {
                inp.get("link")
                    .and_then(Value::as_i64)
                    .and_then(|lid| ctx.root_links.get(&lid))
                    .is_some_and(|(orig_id, orig_slot, _, _)| {
                        ctx.mode_node_ids.contains(orig_id)
                            && usize::try_from(*orig_slot).is_ok_and(|slot| {
                                ctx.specs.postprocess_subgraph_mode_slots.contains(&slot)
                            })
                    })
            })
        })
}

fn infer_group(
    input_name: &str,
    binding_key: Option<&str>,
    node_type: &str,
    sg: Option<&Map<String, Value>>,
    specs: &NodeSpecs,
) -> String {
    if let Some(group) = binding_key
        .and_then(|b| specs.group_rules.get(b))
        .or_else(|| specs.group_rules.get(input_name))
    {
        return group.clone();
    }
    if let Some(subgraph) = sg {
        let classes = subgraph_member_classes(subgraph);
        for priority_group in ["postprocess", "references", "models"] {
            if classes.iter().any(|cls| {
                specs
                    .node_class_groups
                    .get(cls)
                    .is_some_and(|g| g == priority_group)
            }) {
                return priority_group.to_owned();
            }
        }
        return "other".to_owned();
    }
    specs
        .node_class_groups
        .get(node_type)
        .cloned()
        .unwrap_or_else(|| "other".to_owned())
}

fn infer_scope(
    kind: &str,
    group: &str,
    input_name: &str,
    binding_key: Option<&str>,
    specs: &NodeSpecs,
) -> String {
    if kind == "image" {
        return "scene".to_owned();
    }
    if specs.collection_scoped_groups.contains(group)
        || binding_key.is_some_and(|b| specs.collection_scoped_bindings.contains(b))
        || specs.collection_scoped_inputs.contains(input_name)
    {
        return "collection".to_owned();
    }
    "scene".to_owned()
}

fn resolve_options(
    input_name: &str,
    binding_key: Option<&str>,
    meta_options: Option<Vec<String>>,
    ctx: &ExtractContext<'_>,
) -> Option<Vec<String>> {
    if input_name == "calibration_profile" {
        let mut merged = BTreeSet::new();
        if let Some(profiles) = ctx.calibration_profiles {
            for p in profiles {
                if p != "none" {
                    merged.insert(p.clone());
                }
            }
        }
        if let Some(opts) = spec_metadata(
            "PromptIDESkinLightingGrade",
            "calibration_profile",
            ctx.object_info,
        )
        .options
        {
            for opt in opts {
                if opt != "none" {
                    merged.insert(opt);
                }
            }
        }
        let mut out = vec!["none".to_owned()];
        out.extend(merged);
        return Some(out);
    }
    if let Some(opts) = meta_options {
        return Some(opts);
    }
    let target = binding_key
        .and_then(|b| ctx.specs.combo_object_info_map.get(b))
        .or_else(|| ctx.specs.combo_object_info_map.get(input_name));
    if let Some([class_name, field_name]) = target {
        if let Some(opts) = spec_metadata(class_name, field_name, ctx.object_info).options {
            return Some(opts);
        }
        if class_name == "LoadImage"
            && let Some(images) = ctx.image_options
        {
            return Some(images.to_vec());
        }
    }
    ctx.specs.static_option_hints.get(input_name).cloned()
}

struct NodeControlMeta<'a> {
    nid_str: &'a str,
    node_type: &'a str,
    node_title: &'a str,
    sg_opt: Option<&'a Map<String, Value>>,
    is_post_sub: bool,
}

fn build_control_field(
    input_name: String,
    raw_default: Value,
    meta_ctx: &NodeControlMeta<'_>,
    ctx: &ExtractContext<'_>,
) -> DetailedControlField {
    let key = format!("{}:{input_name}", meta_ctx.nid_str);
    let binding_key = ctx.reverse_binding.get(&key).cloned();
    let current_val = ctx
        .canonical_state
        .get(&key)
        .cloned()
        .unwrap_or_else(|| raw_default.clone());
    let meta = if meta_ctx.sg_opt.is_some() {
        crate::graph::ObjectInfoFieldMeta::default()
    } else {
        spec_metadata(meta_ctx.node_type, &input_name, ctx.object_info)
    };
    let options = resolve_options(&input_name, binding_key.as_deref(), meta.options, ctx);
    let kind = infer_kind(
        &input_name,
        &raw_default,
        binding_key.as_deref(),
        options.as_deref(),
        ctx.specs,
    );
    let base_label = binding_key
        .as_deref()
        .and_then(|b| ctx.specs.labels.get(b))
        .or_else(|| ctx.specs.labels.get(&input_name));
    let label = match base_label {
        Some(bl) if meta_ctx.is_post_sub && input_name != "upscale_by" => {
            format!("{} / {bl}", meta_ctx.node_title)
        }
        Some(bl) => bl.clone(),
        None => format!("{} / {input_name}", meta_ctx.node_title),
    };
    let label_en = binding_key
        .as_deref()
        .and_then(|b| ctx.specs.labels_en.get(b))
        .or_else(|| ctx.specs.labels_en.get(&input_name))
        .cloned()
        .unwrap_or_else(|| input_name.clone());
    let group = if meta_ctx.is_post_sub {
        "postprocess".to_owned()
    } else {
        infer_group(
            &input_name,
            binding_key.as_deref(),
            meta_ctx.node_type,
            meta_ctx.sg_opt,
            ctx.specs,
        )
    };
    let lookup_key = binding_key.as_deref().unwrap_or(input_name.as_str());
    let is_primary = (!meta_ctx.is_post_sub && ctx.specs.primary_keys.contains(lookup_key))
        || input_name == "upscale_by";
    let constraint = binding_key
        .as_deref()
        .and_then(|b| ctx.specs.constraints.get(b))
        .or_else(|| ctx.specs.constraints.get(&input_name));

    DetailedControlField {
        key,
        node_id: meta_ctx.nid_str.to_owned(),
        scope: infer_scope(
            &kind,
            &group,
            &input_name,
            binding_key.as_deref(),
            ctx.specs,
        ),
        input_name,
        label,
        label_en,
        group,
        kind,
        default_value: raw_default,
        value: current_val,
        advanced: !is_primary,
        binding_key,
        enabled_by: None,
        options,
        min: meta.min.or_else(|| constraint.and_then(|c| c.min)),
        max: meta.max.or_else(|| constraint.and_then(|c| c.max)),
        step: meta.step.or_else(|| constraint.and_then(|c| c.step)),
    }
}

fn extract_node_controls(
    node: &Map<String, Value>,
    ctx: &ExtractContext<'_>,
    controls: &mut Vec<DetailedControlField>,
    node_types_by_key: &mut BTreeMap<String, String>,
) {
    if node.get("mode").and_then(Value::as_i64).unwrap_or(0) != 0 {
        return;
    }
    let Some(node_type) = node.get("type").and_then(Value::as_str) else {
        return;
    };
    let Some(nid_str) = as_node_id(node.get("id")) else {
        return;
    };
    if node_type == "PromptIDE" {
        return;
    }

    let mut node_title = node
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or(node_type)
        .to_owned();
    let linked_names: BTreeSet<String> = node
        .get("inputs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .filter(|obj| obj.get("link").and_then(Value::as_i64).is_some())
        .filter_map(|obj| {
            obj.get("name")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .collect();

    let sg_opt = ctx.subgraphs.get(node_type);
    let widgets = if let Some(sg) = sg_opt {
        if let Some(sg_name) = sg.get("name").and_then(Value::as_str) {
            sg_name.clone_into(&mut node_title);
        }
        extract_widget_dict(node, &subgraph_widget_names(sg, node, ctx.specs))
    } else {
        extract_widget_dict(
            node,
            &widget_slot_names(node_type, node, ctx.object_info, ctx.specs),
        )
    };
    let is_post_sub = sg_opt.is_some_and(|sg| is_postprocess_subgraph(&nid_str, node, sg, ctx));
    let meta_ctx = NodeControlMeta {
        nid_str: &nid_str,
        node_type,
        node_title: &node_title,
        sg_opt,
        is_post_sub,
    };

    for (input_name, raw_default) in widgets {
        if linked_names.contains(&input_name)
            || !(raw_default.is_string() || raw_default.is_number() || raw_default.is_boolean())
        {
            continue;
        }
        let field = build_control_field(input_name, raw_default, &meta_ctx, ctx);
        node_types_by_key.insert(field.key.clone(), node_type.to_owned());
        controls.push(field);
    }
}

pub fn extract_detailed_controls(
    workflow: &Value,
    saved_state: &BTreeMap<String, Value>,
    object_info: Option<&Value>,
    calibration_profiles: Option<&[String]>,
    image_options: Option<&[String]>,
) -> Result<Vec<DetailedControlField>, WorkflowError> {
    let specs = node_specs()?;
    let mode_spec = workflow_modes_spec()?;
    let Some(root_nodes) = workflow.get("nodes").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };

    let bindings = trace_binding_map(workflow);
    let reverse_binding = bindings
        .iter()
        .map(|(bkey, target)| (target.clone(), bkey.clone()))
        .collect();
    let mode_node_ids = root_nodes
        .iter()
        .filter_map(Value::as_object)
        .filter(|n| n.get("type").and_then(Value::as_str) == Some(mode_spec.mode_class.as_str()))
        .filter_map(|n| as_node_id(n.get("id")))
        .collect();
    let ctx = ExtractContext {
        subgraphs: extract_subgraphs(workflow),
        reverse_binding,
        canonical_state: normalize_workflow_state(workflow, saved_state),
        root_links: parse_links(workflow.get("links")),
        mode_node_ids,
        object_info,
        calibration_profiles,
        image_options,
        specs,
    };

    let mut controls = Vec::new();
    let mut node_types_by_key = BTreeMap::new();
    for raw_node in root_nodes {
        if let Some(node) = raw_node.as_object() {
            extract_node_controls(node, &ctx, &mut controls, &mut node_types_by_key);
        }
    }

    let mut toggle_key_by_input = BTreeMap::new();
    for field in &controls {
        if field.kind != "boolean" {
            continue;
        }
        let is_modes_node = node_types_by_key
            .get(&field.key)
            .is_some_and(|t| t == &mode_spec.mode_class);
        if is_modes_node || !toggle_key_by_input.contains_key(&field.input_name) {
            toggle_key_by_input.insert(field.input_name.clone(), field.key.clone());
        }
    }
    for field in &mut controls {
        if field.kind == "image"
            && let Some(bkey) = field.binding_key.as_deref()
            && let Some(toggle_input) = specs.image_toggle_inputs.get(bkey)
        {
            field.enabled_by = toggle_key_by_input.get(toggle_input).cloned();
        }
    }
    Ok(controls)
}

#[must_use]
pub fn extract_controls(
    workflow: &Value,
    object_info: Option<&Value>,
) -> Vec<WorkflowControlField> {
    let empty = BTreeMap::new();
    extract_detailed_controls(workflow, &empty, object_info, None, None)
        .unwrap_or_default()
        .into_iter()
        .map(WorkflowControlField::from)
        .collect()
}

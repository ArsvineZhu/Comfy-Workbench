use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::spec::NodeSpecs;

pub type LinkTuple = (String, i64, String, i64);

pub const MODE_ACTIVE: i64 = 0;
pub const MODE_MUTED: i64 = 2;
pub const MODE_BYPASSED: i64 = 4;

#[must_use]
pub fn node_mode(node: &Map<String, Value>) -> i64 {
    node.get("mode")
        .and_then(Value::as_i64)
        .unwrap_or(MODE_ACTIVE)
}

pub fn as_node_id(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(s) => Some(s.clone()),
        Value::Number(num) => num
            .as_i64()
            .map(|v| v.to_string())
            .or_else(|| num.as_u64().map(|v| v.to_string())),
        _ => None,
    }
}

pub fn extract_subgraphs(workflow: &Value) -> BTreeMap<String, Map<String, Value>> {
    let mut subgraphs = BTreeMap::new();
    let Some(list) = workflow
        .get("definitions")
        .and_then(|defs| defs.get("subgraphs"))
        .and_then(Value::as_array)
    else {
        return subgraphs;
    };
    for item in list {
        if let Some(obj) = item.as_object()
            && let Some(id) = obj.get("id").and_then(Value::as_str)
        {
            subgraphs.insert(id.to_owned(), obj.clone());
        }
    }
    subgraphs
}

pub fn iter_workflow_nodes(workflow: &Value) -> Vec<&Map<String, Value>> {
    let mut nodes = Vec::new();
    if let Some(root_nodes) = workflow.get("nodes").and_then(Value::as_array) {
        for node in root_nodes {
            if let Some(obj) = node.as_object() {
                nodes.push(obj);
            }
        }
    }
    if let Some(subgraphs) = workflow
        .get("definitions")
        .and_then(|defs| defs.get("subgraphs"))
        .and_then(Value::as_array)
    {
        for sg in subgraphs {
            if let Some(sg_nodes) = sg.get("nodes").and_then(Value::as_array) {
                for node in sg_nodes {
                    if let Some(obj) = node.as_object() {
                        nodes.push(obj);
                    }
                }
            }
        }
    }
    nodes
}

pub fn trace_binding_map(workflow: &Value) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();
    let Some(bindings) = workflow
        .get("extra")
        .and_then(|extra| extra.get("prompt_ide"))
        .and_then(|ide| ide.get("bindings"))
        .and_then(Value::as_object)
    else {
        return result;
    };
    for (key, spec) in bindings {
        let Some(obj) = spec.as_object() else {
            continue;
        };
        let locator = as_node_id(obj.get("nodeLocatorId"));
        let input_name = obj.get("inputName").and_then(Value::as_str);
        if let (Some(loc), Some(inp)) = (locator, input_name) {
            result.insert(key.clone(), format!("{loc}:{inp}"));
        }
    }
    result
}

pub fn parse_links(raw_links: Option<&Value>) -> BTreeMap<i64, LinkTuple> {
    let mut links = BTreeMap::new();
    let Some(items) = raw_links.and_then(Value::as_array) else {
        return links;
    };
    for item in items {
        let parsed = if let Some(arr) = item.as_array()
            && arr.len() >= 5
        {
            (
                arr.first().and_then(Value::as_i64),
                as_node_id(arr.get(1)),
                arr.get(2).and_then(Value::as_i64),
                as_node_id(arr.get(3)),
                arr.get(4).and_then(Value::as_i64),
            )
        } else if let Some(obj) = item.as_object() {
            (
                obj.get("id").and_then(Value::as_i64),
                as_node_id(obj.get("origin_id")),
                obj.get("origin_slot").and_then(Value::as_i64),
                as_node_id(obj.get("target_id")),
                obj.get("target_slot").and_then(Value::as_i64),
            )
        } else {
            continue;
        };
        if let (Some(lid), Some(oid), Some(oslot), Some(tid), Some(tslot)) = parsed {
            links.insert(lid, (oid, oslot, tid, tslot));
        }
    }
    links
}

pub fn subgraph_widget_names(
    sg: &Map<String, Value>,
    outer_node: &Map<String, Value>,
    specs: &NodeSpecs,
) -> Vec<Option<String>> {
    let mut outer_inputs: BTreeMap<&str, &Map<String, Value>> = BTreeMap::new();
    if let Some(raw_outer) = outer_node.get("inputs").and_then(Value::as_array) {
        for inp in raw_outer {
            if let Some(obj) = inp.as_object()
                && let Some(name) = obj.get("name").and_then(Value::as_str)
            {
                outer_inputs.insert(name, obj);
            }
        }
    }

    let mut names = Vec::new();
    let Some(sg_inputs) = sg.get("inputs").and_then(Value::as_array) else {
        return names;
    };
    for sg_in in sg_inputs {
        let Some(obj) = sg_in.as_object() else {
            continue;
        };
        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            continue;
        };
        if let Some(outer_inp) = outer_inputs.get(name) {
            if outer_inp.get("widget").is_some_and(|w| !w.is_null()) {
                names.push(Some(name.to_owned()));
            }
        } else if obj
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|kind| specs.subgraph_widget_types.contains(kind))
        {
            names.push(Some(name.to_owned()));
        }
    }
    names
}

pub fn extract_widget_dict(
    node: &Map<String, Value>,
    slot_names: &[Option<String>],
) -> Map<String, Value> {
    let mut result = Map::new();
    let Some(raw_wv) = node.get("widgets_values") else {
        return result;
    };
    if let Some(obj) = raw_wv.as_object() {
        let allowed: BTreeSet<&str> = slot_names.iter().filter_map(Option::as_deref).collect();
        for (key, value) in obj {
            if allowed.is_empty() || allowed.contains(key.as_str()) {
                result.insert(key.clone(), value.clone());
            }
        }
        return result;
    }
    if let Some(arr) = raw_wv.as_array() {
        for (idx, value) in arr.iter().enumerate() {
            let Some(slot) = slot_names.get(idx) else {
                break;
            };
            if let Some(slot_name) = slot {
                result.insert(slot_name.clone(), value.clone());
            }
        }
    }
    result
}

fn is_widget_spec(spec: &Value) -> (bool, bool) {
    let Some(arr) = spec.as_array() else {
        return (false, false);
    };
    let Some(kind) = arr.first() else {
        return (false, false);
    };
    let meta = arr.get(1).and_then(Value::as_object);
    if meta
        .and_then(|m| m.get("forceInput"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return (false, false);
    }
    if kind.is_array() {
        let image_upload = meta
            .and_then(|m| m.get("image_upload"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        return (true, image_upload);
    }
    if let Some(kind_str) = kind.as_str()
        && matches!(kind_str, "INT" | "FLOAT" | "BOOLEAN" | "STRING" | "COMBO")
    {
        let ctrl_after = meta
            .and_then(|m| m.get("control_after_generate"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        return (true, ctrl_after);
    }
    (false, false)
}

fn slots_from_input_types(spec_map: &Map<String, Value>, specs: &NodeSpecs) -> Vec<Option<String>> {
    let mut slots = Vec::new();
    for section in ["required", "optional"] {
        let Some(group) = spec_map.get(section).and_then(Value::as_object) else {
            continue;
        };
        for (name, spec) in group {
            let (is_widget, has_extra) = is_widget_spec(spec);
            if !is_widget {
                continue;
            }
            slots.push(Some(name.clone()));
            if has_extra || specs.seed_inputs.contains(name) {
                slots.push(None);
            }
        }
    }
    slots
}

pub fn widget_slot_names(
    class_type: &str,
    node: &Map<String, Value>,
    object_info: Option<&Value>,
    specs: &NodeSpecs,
) -> Vec<Option<String>> {
    if let Some(static_slots) = specs.static_widget_slots.get(class_type) {
        return static_slots.clone();
    }
    if let Some(spec_map) = object_info
        .and_then(|info| info.get(class_type))
        .and_then(|node_spec| node_spec.get("input"))
        .and_then(Value::as_object)
    {
        return slots_from_input_types(spec_map, specs);
    }
    let mut inferred = Vec::new();
    if let Some(raw_inputs) = node.get("inputs").and_then(Value::as_array) {
        for inp in raw_inputs {
            if let Some(obj) = inp.as_object()
                && obj.get("widget").is_some_and(|w| !w.is_null())
                && let Some(name) = obj.get("name").and_then(Value::as_str)
            {
                inferred.push(Some(name.to_owned()));
            }
        }
    }
    inferred
}

#[derive(Debug, Clone, Default)]
pub struct ObjectInfoFieldMeta {
    pub options: Option<Vec<String>>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
}

pub fn spec_metadata(
    class_type: &str,
    input_name: &str,
    object_info: Option<&Value>,
) -> ObjectInfoFieldMeta {
    let mut out = ObjectInfoFieldMeta::default();
    let Some(spec_map) = object_info
        .and_then(|info| info.get(class_type))
        .and_then(|node_spec| node_spec.get("input"))
        .and_then(Value::as_object)
    else {
        return out;
    };
    for section in ["required", "optional"] {
        let Some(spec) = spec_map
            .get(section)
            .and_then(Value::as_object)
            .and_then(|group| group.get(input_name))
            .and_then(Value::as_array)
        else {
            continue;
        };
        if let Some(head) = spec.first().and_then(Value::as_array)
            && head.iter().all(Value::is_string)
        {
            out.options = Some(
                head.iter()
                    .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                    .collect(),
            );
        }
        if let Some(meta) = spec.get(1).and_then(Value::as_object) {
            out.min = meta.get("min").and_then(Value::as_f64);
            out.max = meta.get("max").and_then(Value::as_f64);
            out.step = meta.get("step").and_then(Value::as_f64);
        }
        return out;
    }
    out
}

pub fn subgraph_member_classes(sg: &Map<String, Value>) -> BTreeSet<String> {
    let mut classes = BTreeSet::new();
    if let Some(nodes) = sg.get("nodes").and_then(Value::as_array) {
        for node in nodes {
            if let Some(kind) = node.get("type").and_then(Value::as_str) {
                classes.insert(kind.to_owned());
            }
        }
    }
    classes
}

#[must_use]
pub fn normalize_workflow_state(
    workflow: &Value,
    values: &BTreeMap<String, Value>,
) -> BTreeMap<String, Value> {
    let bindings = trace_binding_map(workflow);
    let mut normalized = BTreeMap::new();
    let mut binding_fallbacks = BTreeMap::new();
    for (key, val) in values {
        if !(val.is_string() || val.is_number() || val.is_boolean()) {
            continue;
        }
        if let Some(canonical) = bindings.get(key) {
            binding_fallbacks.insert(canonical.clone(), val.clone());
        } else {
            normalized.insert(key.clone(), val.clone());
        }
    }
    for (canonical, val) in binding_fallbacks {
        normalized.entry(canonical).or_insert(val);
    }
    normalized
}

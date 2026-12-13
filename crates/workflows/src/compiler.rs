use std::collections::{BTreeMap, BTreeSet};

use rand::RngExt;
use serde_json::{Map, Value};
pub use workbench_contracts::CompiledWorkflow;

use crate::error::WorkflowError;
use crate::graph::{
    LinkTuple, MODE_ACTIVE, MODE_BYPASSED, MODE_MUTED, as_node_id, extract_subgraphs,
    extract_widget_dict, node_mode, parse_links, subgraph_widget_names, trace_binding_map,
    widget_slot_names,
};
use crate::modes::evaluate_workflow_modes;
use crate::spec::{NodeSpecs, node_specs};

type Endpoint = (String, i64);

#[derive(Debug, Clone)]
enum BoundaryValue {
    Endpoint(Endpoint),
    Literal(Value),
}

#[derive(Debug, Clone, Default)]
pub struct CompileOptions {
    pub positive: String,
    pub negative: String,
    pub overrides: BTreeMap<String, Value>,
    pub random_seed: bool,
    pub random_seed_value: Option<u64>,
    pub normalize: bool,
}

struct CompileContext<'a> {
    subgraphs: &'a BTreeMap<String, Map<String, Value>>,
    overrides: &'a BTreeMap<String, Value>,
    positive: &'a str,
    negative: &'a str,
    object_info: Option<&'a Value>,
    specs: &'a NodeSpecs,
}

struct LevelView<'a> {
    nodes_by_id: BTreeMap<String, &'a Map<String, Value>>,
    ordered_ids: Vec<String>,
    links_by_id: BTreeMap<i64, LinkTuple>,
    prefix: &'a str,
    outer_boundaries: &'a BTreeMap<i64, BoundaryValue>,
}

fn resolve_bypass_origin(
    node_id: &str,
    nodes_by_id: &BTreeMap<String, &Map<String, Value>>,
    links_by_id: &BTreeMap<i64, LinkTuple>,
    outer_boundaries: &BTreeMap<i64, BoundaryValue>,
    visited: &mut BTreeSet<String>,
) -> Option<Endpoint> {
    if !visited.insert(node_id.to_owned()) {
        return None;
    }
    let raw_inputs = nodes_by_id.get(node_id)?.get("inputs")?.as_array()?;
    for inp in raw_inputs {
        let Some(lid) = inp.get("link").and_then(Value::as_i64) else {
            continue;
        };
        let Some((origin_id, origin_slot, _, _)) = links_by_id.get(&lid) else {
            continue;
        };
        if origin_id == "-10" {
            return match outer_boundaries.get(origin_slot) {
                Some(BoundaryValue::Endpoint(ep)) => Some(ep.clone()),
                _ => None,
            };
        }
        let Some(origin_node) = nodes_by_id.get(origin_id) else {
            continue;
        };
        match node_mode(origin_node) {
            MODE_BYPASSED => {
                return resolve_bypass_origin(
                    origin_id,
                    nodes_by_id,
                    links_by_id,
                    outer_boundaries,
                    visited,
                );
            }
            MODE_MUTED => {}
            _ => return Some((origin_id.clone(), *origin_slot)),
        }
    }
    None
}

fn resolve_local_input(
    inp: &Map<String, Value>,
    level: &LevelView<'_>,
    endpoint_map: &BTreeMap<Endpoint, Endpoint>,
) -> Option<BoundaryValue> {
    let lid = inp.get("link").and_then(Value::as_i64)?;
    let (origin_id, origin_slot, _, _) = level.links_by_id.get(&lid)?;
    if origin_id == "-10" {
        return level.outer_boundaries.get(origin_slot).cloned();
    }
    let origin_node = level.nodes_by_id.get(origin_id)?;
    match node_mode(origin_node) {
        MODE_MUTED => None,
        MODE_BYPASSED => {
            let mut visited = BTreeSet::new();
            let bypass_ep = resolve_bypass_origin(
                origin_id,
                &level.nodes_by_id,
                &level.links_by_id,
                level.outer_boundaries,
                &mut visited,
            )?;
            endpoint_map
                .get(&bypass_ep)
                .cloned()
                .map(BoundaryValue::Endpoint)
        }
        _ => endpoint_map
            .get(&(origin_id.clone(), *origin_slot))
            .cloned()
            .map(BoundaryValue::Endpoint),
    }
}

fn prepare_subgraph_boundaries(
    nid: &str,
    node: &Map<String, Value>,
    sg: &Map<String, Value>,
    level: &LevelView<'_>,
    endpoint_map: &BTreeMap<Endpoint, Endpoint>,
    pending_set: &BTreeSet<&str>,
    ctx: &CompileContext<'_>,
) -> Option<BTreeMap<i64, BoundaryValue>> {
    let sg_inputs = sg
        .get("inputs")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let outer_widgets = extract_widget_dict(node, &subgraph_widget_names(sg, node, ctx.specs));
    let mut outer_ins: BTreeMap<&str, &Map<String, Value>> = BTreeMap::new();
    if let Some(raw_node_ins) = node.get("inputs").and_then(Value::as_array) {
        for inp in raw_node_ins {
            if let Some(obj) = inp.as_object()
                && let Some(name) = obj.get("name").and_then(Value::as_str)
            {
                outer_ins.insert(name, obj);
            }
        }
    }

    let mut child_boundaries = BTreeMap::new();
    for (slot_idx, sg_in) in sg_inputs.iter().enumerate() {
        let Ok(slot_i64) = i64::try_from(slot_idx) else {
            continue;
        };
        let Some(in_name) = sg_in.get("name").and_then(Value::as_str) else {
            continue;
        };
        let full_key = format!("{}{nid}:{in_name}", level.prefix);
        if let Some(outer_inp) = outer_ins.get(in_name)
            && let Some(lid) = outer_inp.get("link").and_then(Value::as_i64)
        {
            if let Some(resolved) = resolve_local_input(outer_inp, level, endpoint_map) {
                child_boundaries.insert(slot_i64, resolved);
                continue;
            }
            if let Some((orig, _, _, _)) = level.links_by_id.get(&lid)
                && pending_set.contains(orig.as_str())
            {
                return None;
            }
        }
        if let Some(override_val) = ctx.overrides.get(&full_key) {
            child_boundaries.insert(slot_i64, BoundaryValue::Literal(override_val.clone()));
        } else if let Some(widget_val) = outer_widgets.get(in_name) {
            child_boundaries.insert(slot_i64, BoundaryValue::Literal(widget_val.clone()));
        }
    }
    Some(child_boundaries)
}

fn wire_subgraph_outputs(
    nid: &str,
    sg: &Map<String, Value>,
    child_boundaries: &BTreeMap<i64, BoundaryValue>,
    child_map: &BTreeMap<Endpoint, Endpoint>,
    endpoint_map: &mut BTreeMap<Endpoint, Endpoint>,
) {
    let sg_links = parse_links(sg.get("links"));
    let mut sg_nodes: BTreeMap<String, &Map<String, Value>> = BTreeMap::new();
    for raw_n in sg
        .get("nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(obj) = raw_n.as_object()
            && let Some(child_id) = as_node_id(obj.get("id"))
        {
            sg_nodes.insert(child_id, obj);
        }
    }
    for (origin_id, origin_slot, target_id, target_slot) in sg_links.values() {
        if target_id != "-20" {
            continue;
        }
        let target_ep = if sg_nodes
            .get(origin_id)
            .is_some_and(|n| node_mode(n) == MODE_BYPASSED)
        {
            let mut visited = BTreeSet::new();
            resolve_bypass_origin(
                origin_id,
                &sg_nodes,
                &sg_links,
                child_boundaries,
                &mut visited,
            )
            .and_then(|ep| child_map.get(&ep))
        } else {
            child_map.get(&(origin_id.clone(), *origin_slot))
        };
        if let Some(mapped) = target_ep {
            endpoint_map.insert((nid.to_owned(), *target_slot), mapped.clone());
        }
    }
}

fn compile_subgraph_instances(
    level: &LevelView<'_>,
    ctx: &CompileContext<'_>,
    endpoint_map: &mut BTreeMap<Endpoint, Endpoint>,
    compiled: &mut Map<String, Value>,
) {
    let mut pending_sgs: Vec<String> = level
        .ordered_ids
        .iter()
        .filter(|nid| {
            level.nodes_by_id.get(*nid).is_some_and(|node| {
                node_mode(node) == MODE_ACTIVE
                    && node
                        .get("type")
                        .and_then(Value::as_str)
                        .is_some_and(|t| ctx.subgraphs.contains_key(t))
            })
        })
        .cloned()
        .collect();

    let max_passes = pending_sgs.len() + 1;
    for _ in 0..max_passes {
        if pending_sgs.is_empty() {
            break;
        }
        let pending_set: BTreeSet<&str> = pending_sgs.iter().map(String::as_str).collect();
        let mut remaining = Vec::new();
        for nid in &pending_sgs {
            let Some(node) = level.nodes_by_id.get(nid) else {
                continue;
            };
            let Some(sg) = node
                .get("type")
                .and_then(Value::as_str)
                .and_then(|t| ctx.subgraphs.get(t))
            else {
                continue;
            };
            let Some(child_boundaries) =
                prepare_subgraph_boundaries(nid, node, sg, level, endpoint_map, &pending_set, ctx)
            else {
                remaining.push(nid.clone());
                continue;
            };
            let child_prefix = format!("{}{nid}:", level.prefix);
            let child_map = compile_level(
                sg.get("nodes"),
                sg.get("links"),
                &child_prefix,
                &child_boundaries,
                ctx,
                compiled,
            );
            wire_subgraph_outputs(nid, sg, &child_boundaries, &child_map, endpoint_map);
        }
        if remaining.len() == pending_sgs.len() {
            break;
        }
        pending_sgs = remaining;
    }
}

fn emit_leaf_nodes(
    level: &LevelView<'_>,
    ctx: &CompileContext<'_>,
    endpoint_map: &BTreeMap<Endpoint, Endpoint>,
    compiled: &mut Map<String, Value>,
) {
    for nid in &level.ordered_ids {
        let Some(node) = level.nodes_by_id.get(nid) else {
            continue;
        };
        let Some(node_type) = node.get("type").and_then(Value::as_str) else {
            continue;
        };
        if node_mode(node) != MODE_ACTIVE || ctx.subgraphs.contains_key(node_type) {
            continue;
        }
        let exec_id = format!("{}{nid}", level.prefix);
        let slot_names = widget_slot_names(node_type, node, ctx.object_info, ctx.specs);
        let mut node_inputs = extract_widget_dict(node, &slot_names);

        if let Some(raw_ins) = node.get("inputs").and_then(Value::as_array) {
            for inp in raw_ins {
                let Some(obj) = inp.as_object() else {
                    continue;
                };
                let Some(in_name) = obj.get("name").and_then(Value::as_str) else {
                    continue;
                };
                if obj.get("link").and_then(Value::as_i64).is_some()
                    && let Some(resolved) = resolve_local_input(obj, level, endpoint_map)
                {
                    let mapped = match resolved {
                        BoundaryValue::Endpoint((src, slot)) => {
                            Value::Array(vec![Value::String(src), Value::from(slot)])
                        }
                        BoundaryValue::Literal(val) => val,
                    };
                    node_inputs.insert(in_name.to_owned(), mapped);
                }
            }
        }

        let prefix_key = format!("{exec_id}:");
        for (key, value) in ctx.overrides {
            if let Some(target_input) = key.strip_prefix(&prefix_key)
                && !target_input.is_empty()
                && !node_inputs.get(target_input).is_some_and(Value::is_array)
            {
                node_inputs.insert(target_input.to_owned(), value.clone());
            }
        }

        if node_type == "PromptIDE" {
            node_inputs.insert(
                "positive".to_owned(),
                Value::String(ctx.positive.to_owned()),
            );
            node_inputs.insert(
                "negative".to_owned(),
                Value::String(ctx.negative.to_owned()),
            );
        }

        let mut node_entry = Map::new();
        node_entry.insert("class_type".to_owned(), Value::String(node_type.to_owned()));
        node_entry.insert("inputs".to_owned(), Value::Object(node_inputs));
        if let Some(title) = node.get("title").and_then(Value::as_str)
            && !title.is_empty()
        {
            let mut meta = Map::new();
            meta.insert("title".to_owned(), Value::String(title.to_owned()));
            node_entry.insert("_meta".to_owned(), Value::Object(meta));
        }
        compiled.insert(exec_id, Value::Object(node_entry));
    }
}

fn compile_level(
    nodes_raw: Option<&Value>,
    links_raw: Option<&Value>,
    prefix: &str,
    outer_boundaries: &BTreeMap<i64, BoundaryValue>,
    ctx: &CompileContext<'_>,
    compiled: &mut Map<String, Value>,
) -> BTreeMap<Endpoint, Endpoint> {
    let mut endpoint_map = BTreeMap::new();
    let Some(nodes_list) = nodes_raw.and_then(Value::as_array) else {
        return endpoint_map;
    };

    let mut nodes_by_id = BTreeMap::new();
    let mut ordered_ids = Vec::new();
    for raw_node in nodes_list {
        if let Some(obj) = raw_node.as_object()
            && let Some(nid) = as_node_id(obj.get("id"))
        {
            nodes_by_id.insert(nid.clone(), obj);
            ordered_ids.push(nid);
        }
    }
    for nid in &ordered_ids {
        let Some(node) = nodes_by_id.get(nid) else {
            continue;
        };
        let Some(node_type) = node.get("type").and_then(Value::as_str) else {
            continue;
        };
        if matches!(node_mode(node), MODE_MUTED | MODE_BYPASSED)
            || ctx.subgraphs.contains_key(node_type)
        {
            continue;
        }
        let exec_id = format!("{prefix}{nid}");
        let count = node
            .get("outputs")
            .and_then(Value::as_array)
            .map_or(1, Vec::len)
            .max(1);
        for slot_idx in 0..count {
            if let Ok(slot_i64) = i64::try_from(slot_idx) {
                endpoint_map.insert((nid.clone(), slot_i64), (exec_id.clone(), slot_i64));
            }
        }
    }

    let level = LevelView {
        nodes_by_id,
        ordered_ids,
        links_by_id: parse_links(links_raw),
        prefix,
        outer_boundaries,
    };
    compile_subgraph_instances(&level, ctx, &mut endpoint_map, compiled);
    emit_leaf_nodes(&level, ctx, &endpoint_map, compiled);
    endpoint_map
}

pub fn compile_workflow(
    workflow: &Value,
    options: &CompileOptions,
    object_info: Option<&Value>,
) -> Result<CompiledWorkflow, WorkflowError> {
    if !workflow.get("nodes").is_some_and(Value::is_array) {
        return Err(WorkflowError::InvalidWorkflow(
            "workflow is missing a top-level `nodes` array".to_owned(),
        ));
    }

    let specs = node_specs()?;
    let subgraphs = extract_subgraphs(workflow);
    let bindings = trace_binding_map(workflow);
    let resolved_overrides = resolve_overrides(&options.overrides, &bindings);

    let ctx = CompileContext {
        subgraphs: &subgraphs,
        overrides: &resolved_overrides,
        positive: &options.positive,
        negative: &options.negative,
        object_info,
        specs,
    };

    let mut compiled = Map::new();
    let root_boundaries = BTreeMap::new();
    let _ = compile_level(
        workflow.get("nodes"),
        workflow.get("links"),
        "",
        &root_boundaries,
        &ctx,
        &mut compiled,
    );

    let seed_used = apply_primary_seed(
        &mut compiled,
        &bindings,
        options.random_seed,
        options.random_seed_value,
    );

    let final_prompt = if options.normalize {
        evaluate_workflow_modes(compiled, object_info)?
    } else {
        compiled
    };
    Ok(CompiledWorkflow {
        prompt: final_prompt.into_iter().collect(),
        seed_used,
    })
}

fn resolve_overrides(
    overrides: &BTreeMap<String, Value>,
    bindings: &BTreeMap<String, String>,
) -> BTreeMap<String, Value> {
    let mut resolved = BTreeMap::new();
    for (key, val) in overrides {
        let target = bindings.get(key).cloned().unwrap_or_else(|| key.clone());
        resolved.insert(target, val.clone());
    }
    resolved
}

fn find_primary_seed_node_id(
    prompt: &Map<String, Value>,
    bindings: &BTreeMap<String, String>,
) -> Option<String> {
    let is_ksampler = |n: &Value| {
        n.get("class_type").and_then(Value::as_str) == Some("KSampler")
            && n.get("inputs")
                .and_then(Value::as_object)
                .is_some_and(|i| i.contains_key("seed"))
    };
    if let Some(seed_node) = bindings
        .get("seed")
        .and_then(|s| s.split(':').next())
        .filter(|s| !s.is_empty())
    {
        let prefix = format!("{seed_node}:");
        if let Some((id, _)) = prompt
            .iter()
            .find(|(id, n)| is_ksampler(n) && (*id == seed_node || id.starts_with(&prefix)))
        {
            return Some(id.clone());
        }
    }
    prompt
        .iter()
        .find(|(id, n)| is_ksampler(n) && !id.contains(':'))
        .or_else(|| prompt.iter().find(|(_, n)| is_ksampler(n)))
        .map(|(id, _)| id.clone())
}

fn apply_primary_seed(
    compiled: &mut Map<String, Value>,
    bindings: &BTreeMap<String, String>,
    random_seed: bool,
    random_seed_value: Option<u64>,
) -> Option<u64> {
    let seed_node_id = find_primary_seed_node_id(compiled, bindings)?;
    let seed_inputs = compiled
        .get_mut(&seed_node_id)
        .and_then(|n| n.get_mut("inputs"))
        .and_then(Value::as_object_mut)?;

    if random_seed {
        let chosen = random_seed_value.unwrap_or_else(|| {
            let mut rng = rand::rng();
            rng.random_range(1..=(1_u64 << 48) - 1)
        });
        seed_inputs.insert("seed".to_owned(), Value::from(chosen));
        Some(chosen)
    } else {
        seed_inputs.get("seed").and_then(Value::as_u64)
    }
}

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::error::WorkflowError;
use crate::graph::{as_node_id, parse_links};

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const PRIVATE_PNG_TEXT_KEYWORDS: &[&str] = &["prompt", "workflow", "parameters", "comment"];

fn scrub_image_value(value: &Value) -> Value {
    if let Some(text) = value.as_str() {
        let normalized = text.replace('\\', "/");
        if normalized.starts_with("prompt-ide/") || normalized == "example.png" {
            return value.clone();
        }
        return Value::String("example.png".to_owned());
    }
    value.clone()
}

fn scrub_prompt_ide_node(node: &mut Map<String, Value>) {
    if let Some(widgets) = node.get_mut("widgets_values") {
        if let Some(arr) = widgets.as_array_mut() {
            for item in arr.iter_mut().take(2) {
                if item.is_string() {
                    *item = Value::String(String::new());
                }
            }
        } else if let Some(obj) = widgets.as_object_mut() {
            for field in ["positive", "negative"] {
                if obj.get(field).is_some_and(Value::is_string) {
                    obj.insert(field.to_owned(), Value::String(String::new()));
                }
            }
        }
    }
    if let Some(named) = node
        .get_mut("widgets_values_named")
        .and_then(Value::as_object_mut)
    {
        for field in ["positive", "negative"] {
            if named.get(field).is_some_and(Value::is_string) {
                named.insert(field.to_owned(), Value::String(String::new()));
            }
        }
    }
}

fn is_linked_input(node: &Map<String, Value>, input_name: &str) -> bool {
    node.get("inputs")
        .and_then(Value::as_array)
        .is_some_and(|inputs| {
            inputs.iter().any(|inp| {
                inp.as_object().is_some_and(|obj| {
                    obj.get("name").and_then(Value::as_str) == Some(input_name)
                        && obj.get("link").and_then(Value::as_i64).is_some()
                })
            })
        })
}

fn scrub_linked_clip_text_node(node: &mut Map<String, Value>) {
    if !is_linked_input(node, "text") {
        return;
    }
    if let Some(widgets) = node.get_mut("widgets_values") {
        if let Some(arr) = widgets.as_array_mut()
            && arr.first().is_some_and(Value::is_string)
        {
            arr[0] = Value::String(String::new());
        } else if let Some(obj) = widgets.as_object_mut()
            && obj.get("text").is_some_and(Value::is_string)
        {
            obj.insert("text".to_owned(), Value::String(String::new()));
        }
    }
}

fn scrub_load_image_node(node: &mut Map<String, Value>) {
    if let Some(props) = node.get_mut("properties").and_then(Value::as_object_mut) {
        props.remove("image");
    }
    if let Some(widgets) = node.get_mut("widgets_values") {
        if let Some(arr) = widgets.as_array_mut()
            && let Some(first) = arr.first_mut()
            && first.is_string()
        {
            *first = scrub_image_value(first);
        } else if let Some(obj) = widgets.as_object_mut()
            && let Some(image_val) = obj.get("image").cloned()
        {
            obj.insert("image".to_owned(), scrub_image_value(&image_val));
        }
    }
}

fn scrub_node_list(nodes: &mut [Value], scrub_private_images: bool) {
    for raw in nodes {
        let Some(node) = raw.as_object_mut() else {
            continue;
        };
        let Some(node_type) = node
            .get("type")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        match node_type.as_str() {
            "PromptIDE" => scrub_prompt_ide_node(node),
            "CLIPTextEncode" => scrub_linked_clip_text_node(node),
            "LoadImage" if scrub_private_images => scrub_load_image_node(node),
            _ => {}
        }
    }
}

fn subgraph_text_slots_for_clip(subgraph: &Map<String, Value>) -> BTreeSet<String> {
    let mut clip_ids = BTreeSet::new();
    if let Some(nodes) = subgraph.get("nodes").and_then(Value::as_array) {
        for raw in nodes {
            if let Some(node) = raw.as_object()
                && node.get("type").and_then(Value::as_str) == Some("CLIPTextEncode")
                && let Some(nid) = as_node_id(node.get("id"))
            {
                clip_ids.insert(nid);
            }
        }
    }
    if clip_ids.is_empty() {
        return BTreeSet::new();
    }

    let mut proxy_slots = BTreeSet::new();
    let links = parse_links(subgraph.get("links"));
    for (origin_id, origin_slot, target_id, _) in links.values() {
        if origin_id == "-10"
            && clip_ids.contains(target_id)
            && let Ok(slot_idx) = usize::try_from(*origin_slot)
        {
            proxy_slots.insert(slot_idx);
        }
    }

    let mut names = BTreeSet::new();
    if let Some(sg_inputs) = subgraph.get("inputs").and_then(Value::as_array) {
        for (idx, raw_inp) in sg_inputs.iter().enumerate() {
            if proxy_slots.contains(&idx)
                && let Some(inp) = raw_inp.as_object()
                && inp.get("type").and_then(Value::as_str) == Some("STRING")
                && let Some(name) = inp.get("name").and_then(Value::as_str)
            {
                names.insert(name.to_owned());
            }
        }
    }
    names
}

fn scrub_outer_subgraph_text_proxies(workflow: &mut Map<String, Value>) {
    let mut sg_text_slots: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    if let Some(subgraphs) = workflow
        .get("definitions")
        .and_then(|d| d.get("subgraphs"))
        .and_then(Value::as_array)
    {
        for raw_sg in subgraphs {
            if let Some(sg) = raw_sg.as_object()
                && let Some(sg_id) = sg.get("id").and_then(Value::as_str)
            {
                let slots = subgraph_text_slots_for_clip(sg);
                if !slots.is_empty() {
                    sg_text_slots.insert(sg_id.to_owned(), slots);
                }
            }
        }
    }
    if sg_text_slots.is_empty() {
        return;
    }

    let Some(nodes) = workflow.get_mut("nodes").and_then(Value::as_array_mut) else {
        return;
    };
    for raw_node in nodes {
        let Some(node) = raw_node.as_object_mut() else {
            continue;
        };
        let Some(node_type) = node
            .get("type")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let Some(target_slots) = sg_text_slots.get(&node_type) else {
            continue;
        };

        let mut linked_widget_indices = Vec::new();
        let mut widget_idx: usize = 0;
        if let Some(inputs) = node.get("inputs").and_then(Value::as_array) {
            for raw_inp in inputs {
                let Some(inp) = raw_inp.as_object() else {
                    continue;
                };
                if inp.get("widget").is_some_and(|w| !w.is_null()) {
                    let is_target = inp
                        .get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|n| target_slots.contains(n));
                    let is_linked = inp.get("link").and_then(Value::as_i64).is_some();
                    if is_target && is_linked {
                        linked_widget_indices.push(widget_idx);
                    }
                    widget_idx += 1;
                }
            }
        }

        let linked_target_names: BTreeSet<String> = target_slots
            .iter()
            .filter(|slot_name| is_linked_input(node, slot_name))
            .cloned()
            .collect();

        if let Some(widgets) = node.get_mut("widgets_values") {
            if let Some(arr) = widgets.as_array_mut() {
                for idx in linked_widget_indices {
                    if let Some(slot) = arr.get_mut(idx)
                        && slot.is_string()
                    {
                        *slot = Value::String(String::new());
                    }
                }
            } else if let Some(obj) = widgets.as_object_mut() {
                for slot_name in &linked_target_names {
                    if obj.get(slot_name).is_some_and(Value::is_string) {
                        obj.insert(slot_name.clone(), Value::String(String::new()));
                    }
                }
            }
        }
    }
}

#[must_use]
pub fn sanitize_workflow(workflow: &Value, scrub_private_images: bool) -> Value {
    let mut cleaned = workflow.clone();
    let Some(root) = cleaned.as_object_mut() else {
        return cleaned;
    };
    if let Some(nodes) = root.get_mut("nodes").and_then(Value::as_array_mut) {
        scrub_node_list(nodes, scrub_private_images);
    }
    if let Some(subgraphs) = root
        .get_mut("definitions")
        .and_then(Value::as_object_mut)
        .and_then(|d| d.get_mut("subgraphs"))
        .and_then(Value::as_array_mut)
    {
        for raw_sg in subgraphs {
            if let Some(sg_nodes) = raw_sg
                .as_object_mut()
                .and_then(|sg| sg.get_mut("nodes"))
                .and_then(Value::as_array_mut)
            {
                scrub_node_list(sg_nodes, scrub_private_images);
            }
        }
    }
    scrub_outer_subgraph_text_proxies(root);
    if let Some(prompt_ide) = root
        .get_mut("extra")
        .and_then(Value::as_object_mut)
        .and_then(|extra| extra.get_mut("prompt_ide"))
        .and_then(Value::as_object_mut)
    {
        prompt_ide.remove("run");
    }
    cleaned
}

#[must_use]
pub fn sanitize_prompt_json(
    prompt: &BTreeMap<String, Value>,
    scrub_private_images: bool,
) -> BTreeMap<String, Value> {
    let mut cleaned = prompt.clone();
    for node in cleaned.values_mut() {
        let Some(obj) = node.as_object_mut() else {
            continue;
        };
        let Some(ctype) = obj
            .get("class_type")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let Some(inputs) = obj.get_mut("inputs").and_then(Value::as_object_mut) else {
            continue;
        };
        match ctype.as_str() {
            "PromptIDE" => {
                for field in ["positive", "negative"] {
                    if inputs.get(field).is_some_and(Value::is_string) {
                        inputs.insert(field.to_owned(), Value::String(String::new()));
                    }
                }
            }
            "CLIPTextEncode" => {
                if inputs.get("text").is_some_and(Value::is_string) {
                    inputs.insert("text".to_owned(), Value::String(String::new()));
                }
            }
            "LoadImage" if scrub_private_images => {
                if let Some(img) = inputs.get("image").cloned() {
                    inputs.insert("image".to_owned(), scrub_image_value(&img));
                }
            }
            _ => {}
        }
    }
    cleaned
}

fn is_private_text_chunk(chunk_type: [u8; 4], data: &[u8]) -> bool {
    if &chunk_type != b"tEXt" && &chunk_type != b"iTXt" && &chunk_type != b"zTXt" {
        return false;
    }
    let nul_pos = data.iter().position(|&b| b == 0).unwrap_or(data.len());
    let Ok(keyword) = std::str::from_utf8(&data[..nul_pos]) else {
        return false;
    };
    let lower = keyword.to_ascii_lowercase();
    PRIVATE_PNG_TEXT_KEYWORDS.contains(&lower.as_str())
}

/// Strip ComfyUI `prompt` / `workflow` / `parameters` / `Comment` metadata chunks from a PNG byte stream.
pub fn sanitize_png_bytes(png_bytes: &[u8]) -> Result<Vec<u8>, WorkflowError> {
    if png_bytes.len() < PNG_SIGNATURE.len() || &png_bytes[..8] != PNG_SIGNATURE {
        return Err(WorkflowError::Validation(
            "input bytes do not start with a valid PNG signature".to_owned(),
        ));
    }

    let mut out = Vec::with_capacity(png_bytes.len());
    out.extend_from_slice(PNG_SIGNATURE);

    let mut cursor = 8_usize;
    while cursor < png_bytes.len() {
        if cursor + 12 > png_bytes.len() {
            return Err(WorkflowError::Validation(
                "truncated PNG chunk header".to_owned(),
            ));
        }
        let len_bytes: [u8; 4] = png_bytes[cursor..cursor + 4]
            .try_into()
            .map_err(|_| WorkflowError::Validation("invalid PNG chunk length".to_owned()))?;
        let data_len = usize::try_from(u32::from_be_bytes(len_bytes))
            .map_err(|_| WorkflowError::Validation("PNG chunk length overflow".to_owned()))?;
        let chunk_type: [u8; 4] = png_bytes[cursor + 4..cursor + 8]
            .try_into()
            .map_err(|_| WorkflowError::Validation("invalid PNG chunk type".to_owned()))?;
        let data_start = cursor + 8;
        let Some(chunk_end) = data_start
            .checked_add(data_len)
            .and_then(|v| v.checked_add(4))
        else {
            return Err(WorkflowError::Validation(
                "PNG chunk offset overflow".to_owned(),
            ));
        };
        if chunk_end > png_bytes.len() {
            return Err(WorkflowError::Validation(
                "truncated PNG chunk payload".to_owned(),
            ));
        }
        let data = &png_bytes[data_start..data_start + data_len];
        if !is_private_text_chunk(chunk_type, data) {
            out.extend_from_slice(&png_bytes[cursor..chunk_end]);
        }
        cursor = chunk_end;
        if &chunk_type == b"IEND" {
            break;
        }
    }

    Ok(out)
}

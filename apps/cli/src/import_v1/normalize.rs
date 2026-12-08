use std::collections::HashMap;
use std::fs;
use std::path::Path;

use serde_json::{Map, Value, json};
use workbench_platform::files::validate_sha256;
use workbench_workflows::output_stage;

pub(crate) fn normalize_sha(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    validate_sha256(&lower).is_ok().then_some(lower)
}

pub(crate) fn normalize_palette_swatches_json(raw: &str) -> String {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw.trim()) else {
        return "[]".to_owned();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        match item {
            Value::Array(tup) if tup.len() >= 5 && tup[0].is_string() => {
                out.push(json!({
                    "hex": tup[0],
                    "r": tup[1],
                    "g": tup[2],
                    "b": tup[3],
                    "fraction": tup[4],
                }));
            }
            Value::Object(_) => out.push(item),
            _ => {}
        }
    }
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_owned())
}

pub(crate) fn normalize_run_state(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "completed" | "succeeded" => "succeeded",
        "failed" => "failed",
        _ => "interrupted",
    }
}

pub(crate) fn normalize_batch_item_status(raw: &str, error: &str) -> (&'static str, String) {
    match raw.trim().to_ascii_lowercase().as_str() {
        "completed" | "succeeded" => ("completed", error.to_owned()),
        "failed" => ("failed", error.to_owned()),
        _ => (
            "cancelled",
            if error.trim().is_empty() {
                "Interrupted before v2 import".to_owned()
            } else {
                error.to_owned()
            },
        ),
    }
}

pub(crate) fn snake_to_camel(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut upper_next = false;
    for ch in key.chars() {
        if ch == '_' {
            upper_next = !out.is_empty();
        } else if upper_next {
            out.extend(ch.to_uppercase());
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

pub(crate) fn snake_to_camel_value(val: Value) -> Value {
    match val {
        Value::Object(map) => {
            let converted: Map<String, Value> = map
                .into_iter()
                .map(|(k, v)| (snake_to_camel(&k), snake_to_camel_value(v)))
                .collect();
            Value::Object(converted)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(snake_to_camel_value).collect()),
        other => other,
    }
}

pub(crate) fn load_workflows_map(workflows_dir: &Path) -> HashMap<String, Value> {
    let mut out = HashMap::new();
    let Ok(entries) = fs::read_dir(workflows_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") || !path.is_file() {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if let Ok(raw) = fs::read_to_string(&path)
            && let Ok(val @ Value::Object(_)) = serde_json::from_str::<Value>(&raw)
        {
            out.insert(stem.to_owned(), val);
        }
    }
    out
}

pub(crate) fn resolve_imported_stage(
    workflows: &HashMap<String, Value>,
    workflow_id: &str,
    raw_stage: Option<&str>,
    node_id: &str,
    image_type: &str,
) -> String {
    if let Some(stage) = raw_stage.map(str::trim)
        && matches!(stage, "final" | "base" | "pose" | "wash" | "refined")
    {
        return stage.to_owned();
    }
    let clean_wf = workflow_id.trim();
    let wf_key = clean_wf.strip_suffix(".json").unwrap_or(clean_wf);
    output_stage(workflows.get(wf_key), node_id, image_type)
}

pub(crate) fn strip_llm_secrets(raw_json: &str, report: &mut super::ImportV1Report) -> String {
    let Ok(mut val) = serde_json::from_str::<Value>(raw_json) else {
        return raw_json.to_owned();
    };
    if let Some(obj) = val.as_object_mut() {
        for secret_key in ["apiKey", "api_key", "token", "secret"] {
            if let Some(existing) = obj.remove(secret_key) {
                let non_empty = existing.as_str().is_some_and(|s| !s.trim().is_empty())
                    || (!existing.is_null() && !existing.is_string());
                if non_empty {
                    report
                        .redacted_secret_fields
                        .push(format!("llm_settings.{secret_key}"));
                }
            }
        }
    }
    serde_json::to_string(&val).unwrap_or_else(|_| "{}".to_owned())
}

pub(crate) fn extract_collection_indexes(
    payload_json: &str,
) -> (Option<String>, i64, Option<String>) {
    let Ok(val) = serde_json::from_str::<Value>(payload_json) else {
        return (None, 0, None);
    };
    let workflow_name = val
        .get("workflowName")
        .or_else(|| val.get("workflow_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let scene_count = val
        .get("scenes")
        .and_then(Value::as_array)
        .map_or(0_i64, |arr| i64::try_from(arr.len()).unwrap_or(0));

    let char_lora = val
        .get("workflowParams")
        .and_then(Value::as_object)
        .and_then(|map| {
            map.get("112:character_lora")
                .or_else(|| {
                    map.iter()
                        .find(|(k, _)| {
                            let low = k.to_ascii_lowercase();
                            low.contains("character_lora") || low.contains("characterlora")
                        })
                        .map(|(_, v)| v)
                })
                .and_then(Value::as_str)
        })
        .or_else(|| {
            val.get("modelBinding")
                .and_then(|mb| mb.get("characterLora"))
                .and_then(|cl| cl.get("name"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"))
        .map(ToOwned::to_owned);

    (workflow_name, scene_count, char_lora)
}

use std::collections::HashSet;

use serde_json::Value;

use crate::comfy_client::{ComfyOutputRef, extract_history_outputs};
use crate::error::GenerationError;

fn extract_history_error_message(entry: &Value) -> Option<String> {
    let messages = entry
        .pointer("/status/messages")
        .and_then(Value::as_array)?;
    for msg in messages {
        let Some(arr) = msg.as_array() else {
            continue;
        };
        if arr.first().and_then(Value::as_str) == Some("execution_error")
            && let Some(data) = arr.get(1)
        {
            let exc = data
                .get("exception_message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let node = data
                .get("node_type")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            return Some(match (node, exc) {
                (Some(n), Some(m)) => format!("{n}: {m}"),
                (None, Some(m)) => m.to_owned(),
                _ => "ComfyUI execution error".to_owned(),
            });
        }
    }
    None
}

fn history_has_interrupted(entry: &Value) -> bool {
    if entry
        .pointer("/status/status_str")
        .and_then(Value::as_str)
        .is_some_and(|s| s.eq_ignore_ascii_case("interrupted"))
    {
        return true;
    }
    entry
        .pointer("/status/messages")
        .and_then(Value::as_array)
        .is_some_and(|msgs| {
            msgs.iter().any(|m| {
                m.as_array()
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
                    == Some("execution_interrupted")
            })
        })
}

/// Inspects a ComfyUI `/history/{prompt_id}` entry and returns `Some(...)` once the
/// execution has reached a terminal state (completed, errored, or interrupted).
pub(crate) fn resolve_history_completion(
    entry: &Value,
    prompt_id: &str,
) -> Option<Result<Vec<ComfyOutputRef>, GenerationError>> {
    if history_has_interrupted(entry) {
        return Some(Err(GenerationError::Cancelled));
    }
    let status_str = entry.pointer("/status/status_str").and_then(Value::as_str);
    if status_str.is_some_and(|s| s.eq_ignore_ascii_case("error")) {
        let msg = extract_history_error_message(entry)
            .unwrap_or_else(|| format!("ComfyUI execution failed for '{prompt_id}'"));
        return Some(Err(GenerationError::ComfyExecution(msg)));
    }
    let completed = entry.pointer("/status/completed").and_then(Value::as_bool);
    let outputs = extract_history_outputs(entry);
    if completed == Some(true)
        || status_str.is_some_and(|s| s.eq_ignore_ascii_case("success"))
        || (completed.is_none() && !outputs.is_empty())
    {
        return Some(Ok(outputs));
    }
    None
}

pub(crate) fn merge_unique_outputs(dest: &mut Vec<ComfyOutputRef>, incoming: Vec<ComfyOutputRef>) {
    let mut seen: HashSet<(String, String, String, String)> = dest
        .iter()
        .map(|o| {
            (
                o.node_execution_id.clone(),
                o.image_type.clone(),
                o.subfolder.clone(),
                o.filename.clone(),
            )
        })
        .collect();
    for item in incoming {
        let key = (
            item.node_execution_id.clone(),
            item.image_type.clone(),
            item.subfolder.clone(),
            item.filename.clone(),
        );
        if seen.insert(key) {
            dest.push(item);
        }
    }
}

use std::collections::BTreeMap;

use serde_json::Value;
use workbench_contracts::{
    RunActiveFlag, RunControlSnapshot, RunInputImageRef, RunParamsSnapshot, RunParamsSummary,
};

use crate::controls::{DetailedControlField, extract_detailed_controls};
use crate::error::WorkflowError;
use crate::graph::trace_binding_map;

#[derive(Debug, Clone)]
pub struct RunParamsSnapshotInput<'a> {
    pub workflow_name: &'a str,
    pub workflow: &'a Value,
    pub overrides: &'a BTreeMap<String, Value>,
    pub compiled: &'a BTreeMap<String, Value>,
    pub seed_used: Option<u64>,
    pub random_seed: bool,
    pub batch_size: u32,
    pub prompt_id: &'a str,
    pub collection_id: Option<&'a str>,
    pub collection_title: Option<&'a str>,
    pub scene_id: Option<&'a str>,
    pub scene_title: Option<&'a str>,
    pub input_assets: &'a BTreeMap<String, String>,
    pub object_info: Option<&'a Value>,
}

#[derive(Default)]
struct ExtractedSummaryFields {
    checkpoint: Option<String>,
    loras: Vec<String>,
    width: Option<i64>,
    height: Option<i64>,
    steps: Option<i64>,
    cfg: Option<f64>,
    sampler: Option<String>,
    scheduler: Option<String>,
    denoise: Option<f64>,
    input_images: Vec<RunInputImageRef>,
    active_flags: Vec<RunActiveFlag>,
}

fn is_scalar_value(val: &Value) -> bool {
    val.is_string() || val.is_number() || val.is_boolean()
}

fn as_int(val: &Value) -> Option<i64> {
    val.as_i64().or_else(|| {
        val.as_f64()
            .filter(|v| v.is_finite())
            .map(|v| v.round() as i64)
    })
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn find_control_key_by_input(
    controls: &[DetailedControlField],
    preferred_binding: &str,
    input_name: &str,
) -> Option<String> {
    controls
        .iter()
        .find(|f| f.binding_key.as_deref() == Some(preferred_binding))
        .or_else(|| {
            controls
                .iter()
                .find(|f| f.group == "sampling" && f.input_name == input_name)
        })
        .or_else(|| controls.iter().find(|f| f.input_name == input_name))
        .map(|f| f.key.clone())
}

#[must_use]
pub fn find_primary_batch_key(workflow: &Value, object_info: Option<&Value>) -> Option<String> {
    let controls =
        extract_detailed_controls(workflow, &BTreeMap::new(), object_info, None, None).ok()?;
    find_control_key_by_input(&controls, "batch_size", "batch_size")
}

pub fn apply_batch_size_override(
    workflow: &Value,
    overrides: &mut BTreeMap<String, Value>,
    batch_size: Option<u32>,
    object_info: Option<&Value>,
) -> u32 {
    if let Some(n) = batch_size.filter(|&v| v >= 1) {
        if let Some(key) = find_primary_batch_key(workflow, object_info) {
            overrides.insert(key, Value::from(n));
        }
        let bindings = trace_binding_map(workflow);
        if bindings.contains_key("batch_size") || overrides.contains_key("batch_size") {
            overrides.insert("batch_size".to_owned(), Value::from(n));
        }
        return n;
    }
    if let Some(key) = find_primary_batch_key(workflow, object_info)
        && let Some(val) = overrides.get(&key).and_then(Value::as_u64)
        && let Ok(n) = u32::try_from(val)
        && n >= 1
    {
        return n;
    }
    overrides
        .get("batch_size")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .unwrap_or(1)
}

fn push_unique_lora(loras: &mut Vec<String>, candidate: &str) {
    let clean = candidate.trim();
    if clean.is_empty() || clean.eq_ignore_ascii_case("none") {
        return;
    }
    let base = clean.split(" (").next().unwrap_or(clean);
    if !loras
        .iter()
        .any(|existing| existing.split(" (").next().unwrap_or(existing) == base)
    {
        loras.push(clean.to_owned());
    }
}

fn resolve_compiled_scalar<'a>(
    compiled: &'a BTreeMap<String, Value>,
    raw: &'a Value,
) -> Option<&'a Value> {
    if is_scalar_value(raw) {
        return Some(raw);
    }
    let arr = raw.as_array()?;
    let link_id = arr.first()?.as_str()?;
    let target_inputs = compiled.get(link_id)?.get("inputs")?.as_object()?;
    target_inputs.get("value").filter(|v| is_scalar_value(v))
}

fn collect_control_field(
    field: &DetailedControlField,
    value_by_key: &BTreeMap<String, Value>,
    input_assets: &BTreeMap<String, String>,
    out: &mut ExtractedSummaryFields,
) {
    let val = &field.value;
    if !is_scalar_value(val) {
        return;
    }
    let bkey = field.binding_key.as_deref().unwrap_or("");
    let iname = field.input_name.as_str();
    let bkey_lower = bkey.to_ascii_lowercase();
    let iname_lower = iname.to_ascii_lowercase();

    if (bkey == "checkpoint" || iname == "ckpt_name")
        && let Some(s) = val.as_str().map(str::trim).filter(|s| !s.is_empty())
    {
        if out.checkpoint.is_none() {
            out.checkpoint = Some(s.to_owned());
        }
        return;
    }
    if (iname == "lora_name"
        || (bkey_lower.contains("lora") && matches!(field.kind.as_str(), "combo" | "string"))
        || (iname_lower.contains("lora") && matches!(field.kind.as_str(), "combo" | "string")))
        && let Some(s) = val.as_str()
    {
        push_unique_lora(&mut out.loras, s);
        return;
    }
    if (bkey == "width" || iname == "width")
        && let Some(n) = as_int(val)
    {
        out.width.get_or_insert(n);
    } else if (bkey == "height" || iname == "height")
        && let Some(n) = as_int(val)
    {
        out.height.get_or_insert(n);
    } else if (bkey == "steps" || iname == "steps")
        && let Some(n) = as_int(val)
    {
        out.steps.get_or_insert(n);
    } else if (bkey == "cfg" || iname == "cfg")
        && let Some(n) = val.as_f64()
    {
        out.cfg.get_or_insert_with(|| round3(n));
    } else if (bkey == "sampler_name" || iname == "sampler_name")
        && let Some(s) = val.as_str().map(str::trim).filter(|s| !s.is_empty())
    {
        if out.sampler.is_none() {
            out.sampler = Some(s.to_owned());
        }
    } else if (bkey == "scheduler" || iname == "scheduler")
        && let Some(s) = val.as_str().map(str::trim).filter(|s| !s.is_empty())
    {
        if out.scheduler.is_none() {
            out.scheduler = Some(s.to_owned());
        }
    } else if (bkey == "denoise" || iname == "denoise")
        && let Some(n) = val.as_f64()
    {
        out.denoise.get_or_insert_with(|| round3(n));
    } else if field.kind == "image"
        && let Some(s) = val.as_str().map(str::trim).filter(|s| !s.is_empty())
    {
        let enabled = field
            .enabled_by
            .as_deref()
            .and_then(|ek| value_by_key.get(ek))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        out.input_images.push(RunInputImageRef {
            key: field.key.clone(),
            label: field.label.clone(),
            label_en: field.label_en.clone(),
            value: s.to_owned(),
            enabled,
            sha256: input_assets
                .get(&field.key)
                .filter(|v| !v.is_empty())
                .cloned(),
        });
    } else if field.kind == "boolean" && val.as_bool() == Some(true) {
        out.active_flags.push(RunActiveFlag {
            key: field.key.clone(),
            label: field.label.clone(),
            label_en: field.label_en.clone(),
            value: true,
        });
    }
}

fn fill_compiled_fallbacks(compiled: &BTreeMap<String, Value>, out: &mut ExtractedSummaryFields) {
    let mut sorted_keys: Vec<&String> = compiled.keys().collect();
    sorted_keys.sort();

    for key in sorted_keys {
        let Some(node) = compiled.get(key).and_then(Value::as_object) else {
            continue;
        };
        let class_type = node.get("class_type").and_then(Value::as_str).unwrap_or("");
        let Some(inputs) = node.get("inputs").and_then(Value::as_object) else {
            continue;
        };

        if let Some(ckpt) = inputs
            .get("ckpt_name")
            .and_then(|v| resolve_compiled_scalar(compiled, v))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"))
            && out.checkpoint.is_none()
        {
            out.checkpoint = Some(ckpt.to_owned());
        }
        if let Some(lora) = inputs
            .get("lora_name")
            .and_then(|v| resolve_compiled_scalar(compiled, v))
            .and_then(Value::as_str)
        {
            push_unique_lora(&mut out.loras, lora);
        }
        if matches!(
            class_type,
            "EmptyLatentImage" | "EmptySD3LatentImage" | "EmptyImage"
        ) {
            if out.width.is_none() {
                out.width = inputs
                    .get("width")
                    .and_then(|v| resolve_compiled_scalar(compiled, v))
                    .and_then(as_int);
            }
            if out.height.is_none() {
                out.height = inputs
                    .get("height")
                    .and_then(|v| resolve_compiled_scalar(compiled, v))
                    .and_then(as_int);
            }
        }
        if class_type.starts_with("KSampler") {
            if out.steps.is_none() {
                out.steps = inputs
                    .get("steps")
                    .and_then(|v| resolve_compiled_scalar(compiled, v))
                    .and_then(as_int);
            }
            if out.cfg.is_none() {
                out.cfg = inputs
                    .get("cfg")
                    .and_then(|v| resolve_compiled_scalar(compiled, v))
                    .and_then(Value::as_f64)
                    .map(round3);
            }
            if out.sampler.is_none() {
                out.sampler = inputs
                    .get("sampler_name")
                    .and_then(|v| resolve_compiled_scalar(compiled, v))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            if out.scheduler.is_none() {
                out.scheduler = inputs
                    .get("scheduler")
                    .and_then(|v| resolve_compiled_scalar(compiled, v))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            if out.denoise.is_none() {
                out.denoise = inputs
                    .get("denoise")
                    .and_then(|v| resolve_compiled_scalar(compiled, v))
                    .and_then(Value::as_f64)
                    .map(round3);
            }
        }
    }
}

pub fn build_run_params_snapshot(
    input: &RunParamsSnapshotInput<'_>,
) -> Result<RunParamsSnapshot, WorkflowError> {
    let mut clean_overrides: BTreeMap<String, Value> = input
        .overrides
        .iter()
        .filter(|(_, val)| is_scalar_value(val))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let clean_assets: BTreeMap<String, String> = input
        .input_assets
        .iter()
        .filter(|(k, v)| !k.trim().is_empty() && !v.trim().is_empty())
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    let mut controls = extract_detailed_controls(
        input.workflow,
        &clean_overrides,
        input.object_info,
        None,
        None,
    )?;

    if let Some(seed) = input.seed_used {
        if clean_overrides.contains_key("seed") {
            clean_overrides.insert("seed".to_owned(), Value::from(seed));
        }
        if let Some(seed_key) = find_control_key_by_input(&controls, "seed", "seed") {
            for field in &mut controls {
                if field.key == seed_key {
                    field.value = Value::from(seed);
                }
            }
            clean_overrides.insert(seed_key, Value::from(seed));
        }
    }

    let mut value_by_key = BTreeMap::new();
    for field in &controls {
        if is_scalar_value(&field.value) {
            value_by_key.insert(field.key.clone(), field.value.clone());
        }
    }

    let mut exact_overrides = clean_overrides;
    let mut control_snapshots = Vec::with_capacity(controls.len());
    let mut extracted = ExtractedSummaryFields::default();

    for field in &controls {
        let val_opt = is_scalar_value(&field.value).then_some(&field.value);
        let default_opt = is_scalar_value(&field.default_value).then_some(&field.default_value);
        if !field.key.is_empty()
            && let Some(val) = val_opt
        {
            exact_overrides.insert(field.key.clone(), val.clone());
        }
        control_snapshots.push(RunControlSnapshot {
            key: field.key.clone(),
            label: field.label.clone(),
            label_en: field.label_en.clone(),
            group: field.group.clone(),
            kind: field.kind.clone(),
            value: val_opt
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
            default_value: default_opt
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
            changed: val_opt != default_opt,
        });
        collect_control_field(field, &value_by_key, &clean_assets, &mut extracted);
    }

    fill_compiled_fallbacks(input.compiled, &mut extracted);

    Ok(RunParamsSnapshot {
        workflow_name: input.workflow_name.to_owned(),
        prompt_id: input.prompt_id.to_owned(),
        seed_used: input.seed_used,
        random_seed: input.random_seed,
        batch_size: input.batch_size.max(1),
        collection_id: input.collection_id.map(ToOwned::to_owned),
        collection_title: input.collection_title.map(ToOwned::to_owned),
        scene_id: input.scene_id.map(ToOwned::to_owned),
        scene_title: input.scene_title.map(ToOwned::to_owned),
        preview_method: None,
        duration_ms: None,
        error_message: None,
        summary: RunParamsSummary {
            checkpoint: extracted.checkpoint,
            loras: extracted.loras,
            width: extracted.width,
            height: extracted.height,
            steps: extracted.steps,
            cfg: extracted.cfg,
            sampler: extracted.sampler,
            scheduler: extracted.scheduler,
            denoise: extracted.denoise,
            input_images: extracted.input_images,
            active_flags: extracted.active_flags,
        },
        controls: control_snapshots,
        overrides: exact_overrides,
        input_assets: clean_assets,
    })
}

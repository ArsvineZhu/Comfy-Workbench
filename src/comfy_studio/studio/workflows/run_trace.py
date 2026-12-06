"""Structured parameter snapshot builder for traceable and observable workflow runs."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

from comfy_studio.studio.media.metadata import extract_prompt_summary_fields
from comfy_studio.studio.types import ControlValue, JsonObject

from .catalog import extract_controls


def _as_control_value(raw: object) -> ControlValue | None:
    return raw if isinstance(raw, str | int | float | bool) else None


def _find_primary_seed_control(controls: list[JsonObject]) -> JsonObject | None:
    for field in controls:
        if field.get("bindingKey") == "seed":
            return field
    for field in controls:
        if field.get("group") == "sampling" and field.get("inputName") == "seed":
            return field
    for field in controls:
        if field.get("inputName") == "seed":
            return field
    return None


def build_run_params_snapshot(
    *,
    workflow_name: str,
    workflow: Mapping[str, object],
    overrides: Mapping[str, object],
    compiled: Mapping[str, object],
    seed_used: int | None,
    random_seed: bool,
    batch_size: int,
    prompt_id: str,
    collection_id: str | None = None,
    collection_title: str | None = None,
    scene_id: str | None = None,
    scene_title: str | None = None,
    input_assets: Mapping[str, str] | None = None,
    object_info: Mapping[str, object] | None = None,
    comfy_root: Path | None = None,
    data_dir: Path | None = None,
) -> JsonObject:
    clean_overrides: dict[str, ControlValue] = {
        k: v for k, v in overrides.items() if isinstance(v, str | int | float | bool)
    }
    resolved_input_assets: dict[str, str] = {k: v for k, v in (input_assets or {}).items() if k and v}

    controls = extract_controls(
        workflow, clean_overrides, object_info=object_info, comfy_root=comfy_root, data_dir=data_dir
    )
    if seed_used is not None:
        if "seed" in clean_overrides:
            clean_overrides["seed"] = seed_used
        primary_seed_field = _find_primary_seed_control(controls)
        if primary_seed_field is not None:
            primary_seed_field["value"] = seed_used
            fkey = primary_seed_field.get("key")
            if isinstance(fkey, str):
                clean_overrides[fkey] = seed_used

    value_by_key: dict[str, ControlValue] = {}
    for field in controls:
        fkey = field.get("key")
        fval = _as_control_value(field.get("value"))
        if isinstance(fkey, str) and fval is not None:
            value_by_key[fkey] = fval

    exact_overrides: JsonObject = dict(clean_overrides)
    control_snapshots: list[JsonObject] = []

    checkpoint: str | None = None
    lora_items: list[str] = []
    width: int | None = None
    height: int | None = None
    steps: int | None = None
    cfg: float | None = None
    sampler: str | None = None
    scheduler: str | None = None
    denoise: float | None = None
    input_images: list[JsonObject] = []
    active_flags: list[JsonObject] = []

    for field in controls:
        key = str(field.get("key") or "")
        label = str(field.get("label") or key)
        label_en = str(field.get("labelEn") or label)
        group = str(field.get("group") or "other")
        kind = str(field.get("kind") or "string")
        bkey = str(field.get("bindingKey") or "")
        iname = str(field.get("inputName") or "")
        val = _as_control_value(field.get("value"))
        default_val = _as_control_value(field.get("defaultValue"))
        if key and val is not None:
            exact_overrides[key] = val
        control_snapshots.append(
            {
                "key": key,
                "label": label,
                "labelEn": label_en,
                "group": group,
                "kind": kind,
                "value": val if val is not None else "",
                "defaultValue": default_val if default_val is not None else "",
                "changed": val != default_val,
            }
        )
        if val is None:
            continue
        if (bkey == "checkpoint" or iname == "ckpt_name") and isinstance(val, str) and val.strip():
            checkpoint = checkpoint or val
        elif (
            iname == "lora_name"
            or ("lora" in bkey.lower() and kind in {"combo", "string"})
            or ("lora" in iname.lower() and kind in {"combo", "string"})
        ) and isinstance(val, str):
            clean_lora = val.strip()
            if clean_lora and clean_lora.lower() != "none" and clean_lora not in lora_items:
                lora_items.append(clean_lora)
        elif (bkey == "width" or iname == "width") and isinstance(val, int | float) and not isinstance(val, bool):
            width = width if width is not None else int(val)
        elif (bkey == "height" or iname == "height") and isinstance(val, int | float) and not isinstance(val, bool):
            height = height if height is not None else int(val)
        elif (bkey == "steps" or iname == "steps") and isinstance(val, int | float) and not isinstance(val, bool):
            steps = steps if steps is not None else int(val)
        elif (bkey == "cfg" or iname == "cfg") and isinstance(val, int | float) and not isinstance(val, bool):
            cfg = cfg if cfg is not None else round(float(val), 3)
        elif (bkey == "sampler_name" or iname == "sampler_name") and isinstance(val, str) and val.strip():
            sampler = sampler or val
        elif (bkey == "scheduler" or iname == "scheduler") and isinstance(val, str) and val.strip():
            scheduler = scheduler or val
        elif (bkey == "denoise" or iname == "denoise") and isinstance(val, int | float) and not isinstance(val, bool):
            denoise = denoise if denoise is not None else round(float(val), 3)
        elif kind == "image" and isinstance(val, str) and val.strip():
            clean_val = val.strip()
            enabled_by = field.get("enabledBy")
            enabled = bool(value_by_key.get(enabled_by, True)) if isinstance(enabled_by, str) else True
            img_entry: JsonObject = {
                "key": key,
                "label": label,
                "labelEn": label_en,
                "value": clean_val,
                "enabled": enabled,
            }
            sha = resolved_input_assets.get(key)
            if sha:
                img_entry["sha256"] = sha
            input_images.append(img_entry)
        elif kind == "boolean" and val is True:
            active_flags.append({"key": key, "label": label, "labelEn": label_en, "value": True})

    fb_ckpt, fb_loras, fb_samp, _ = extract_prompt_summary_fields(compiled)
    if checkpoint is None:
        checkpoint = fb_ckpt
    for item in fb_loras:
        base_name = item.split(" (", 1)[0]
        if not any(existing.split(" (", 1)[0] == base_name for existing in lora_items):
            lora_items.append(item)
    if width is None and isinstance(fb_samp.get("width"), int):
        width = int(fb_samp["width"])
    if height is None and isinstance(fb_samp.get("height"), int):
        height = int(fb_samp["height"])
    if steps is None and isinstance(fb_samp.get("steps"), int | float):
        steps = int(fb_samp["steps"])
    if cfg is None and isinstance(fb_samp.get("cfg"), int | float):
        cfg = round(float(fb_samp["cfg"]), 3)
    if sampler is None and isinstance(fb_samp.get("sampler_name"), str):
        sampler = str(fb_samp["sampler_name"])
    if scheduler is None and isinstance(fb_samp.get("scheduler"), str):
        scheduler = str(fb_samp["scheduler"])
    if denoise is None and isinstance(fb_samp.get("denoise"), int | float):
        denoise = round(float(fb_samp["denoise"]), 3)

    summary_obj: JsonObject = {
        "checkpoint": checkpoint,
        "loras": lora_items,
        "width": width,
        "height": height,
        "steps": steps,
        "cfg": cfg,
        "sampler": sampler,
        "scheduler": scheduler,
        "denoise": denoise,
        "inputImages": input_images,
        "activeFlags": active_flags,
    }
    return {
        "workflowName": workflow_name,
        "promptId": prompt_id,
        "seedUsed": seed_used,
        "randomSeed": random_seed,
        "batchSize": batch_size,
        "collectionId": collection_id,
        "collectionTitle": collection_title,
        "sceneId": scene_id,
        "sceneTitle": scene_title,
        "durationMs": None,
        "errorMessage": None,
        "summary": summary_obj,
        "controls": control_snapshots,
        "overrides": exact_overrides,
        "inputAssets": resolved_input_assets,
    }

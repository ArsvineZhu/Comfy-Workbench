"""PNG / WebP prompt and sampling metadata parsers shared by gallery and run tracing."""

from __future__ import annotations

import io
import json
import os
import re
import threading
from collections.abc import Mapping
from pathlib import Path
from typing import cast

from PIL import Image

from comfy_studio.studio.types import ControlValue, JsonObject, is_json_dict

_PARAM_LINE_RE = re.compile(r"([A-Za-z0-9_ ]+):\s*([^,]+)")
_INFO_CACHE_LOCK = threading.RLock()
_INFO_CACHE: dict[tuple[str, int, int], tuple[tuple[int, int] | None, JsonObject]] = {}
_MAX_INFO_CACHE = 4096


def _extract_img_size_and_info(img: Image.Image, suffix: str) -> tuple[tuple[int, int] | None, JsonObject]:
    size = (int(img.width), int(img.height))
    info: JsonObject = {}
    for k, v in img.info.items():
        if isinstance(k, str) and isinstance(v, str | int | float | bool):
            info[k] = v
    if not info and suffix.lower() == ".webp":
        exif = img.getexif()
        comment = exif.get(270) or exif.get(271) or exif.get(37510)
        if isinstance(comment, bytes):
            comment = comment.decode("utf-8", errors="ignore")
        if isinstance(comment, str) and comment.strip():
            info["parameters"] = comment.strip()
    return size, info


def read_image_info_bytes(data: bytes, suffix: str = ".png") -> tuple[tuple[int, int] | None, JsonObject]:
    try:
        with Image.open(io.BytesIO(data)) as img:
            return _extract_img_size_and_info(img, suffix)
    except (OSError, ValueError):
        return None, {}


def read_current_image_info(path: Path) -> tuple[tuple[int, int] | None, JsonObject]:
    try:
        with Image.open(path) as img:
            return _extract_img_size_and_info(img, path.suffix)
    except (OSError, ValueError):
        return None, {}


def read_image_info_file(
    path: Path, stat_result: os.stat_result | None = None
) -> tuple[tuple[int, int] | None, JsonObject]:
    try:
        st = stat_result if stat_result is not None else path.stat()
        key = (str(path.absolute()), st.st_mtime_ns, st.st_size)
    except OSError:
        return None, {}
    with _INFO_CACHE_LOCK:
        cached = _INFO_CACHE.get(key)
    if cached is not None:
        return cached[0], dict(cached[1])
    res = read_current_image_info(path)
    if res[0] is None:
        return res
    with _INFO_CACHE_LOCK:
        if len(_INFO_CACHE) >= _MAX_INFO_CACHE:
            _INFO_CACHE.clear()
        _INFO_CACHE[key] = (res[0], dict(res[1]))
    return res


def parse_a1111_text(raw_text: str) -> tuple[str, str, JsonObject]:
    lines = raw_text.strip().splitlines()
    neg = ""
    params: JsonObject = {}
    pos_lines: list[str] = []
    in_neg = False
    for line in lines:
        if line.startswith("Negative prompt:"):
            in_neg = True
            neg = line[len("Negative prompt:") :].strip()
            continue
        if in_neg and (line.startswith("Steps:") or (": " in line and "," in line)):
            for match in _PARAM_LINE_RE.finditer(line):
                params[match.group(1).strip()] = match.group(2).strip()
            continue
        if in_neg:
            neg = f"{neg}\n{line}".strip()
        else:
            pos_lines.append(line)
    return "\n".join(pos_lines).strip(), neg, params


def extract_prompt_summary_fields(
    prompt_graph: Mapping[str, object],
) -> tuple[str | None, list[str], dict[str, ControlValue], list[JsonObject]]:
    """Extract checkpoint, LoRAs, sampling params, and PromptIDE pairs from a compiled ComfyUI prompt graph."""
    ckpt: str | None = None
    loras: list[str] = []
    params: dict[str, ControlValue] = {}
    prompt_pairs: list[JsonObject] = []
    for nid, node in prompt_graph.items():
        if not is_json_dict(node):
            continue
        ctype = node.get("class_type")
        inputs = node.get("inputs")
        if not is_json_dict(inputs):
            continue
        if ctype == "PromptIDE":
            p_txt = inputs.get("positive")
            n_txt = inputs.get("negative")
            if isinstance(p_txt, str):
                neg_val = n_txt if isinstance(n_txt, str) else ""
                prompt_pairs.append({"label": "PromptIDE", "positive": p_txt, "negative": neg_val, "sourceNodeId": nid})
        elif ctype == "KSampler":
            for k in ("seed", "steps", "cfg", "sampler_name", "scheduler", "denoise"):
                val = inputs.get(k)
                if isinstance(val, str | int | float | bool):
                    params.setdefault(k, val)
        elif ctype in {"KSamplerAdvanced", "RandomNoise"}:
            val = inputs.get("noise_seed")
            if isinstance(val, int) and not isinstance(val, bool):
                params.setdefault("seed", val)
        elif ctype == "CFGGuider":
            val = inputs.get("cfg")
            if isinstance(val, int | float) and not isinstance(val, bool):
                params.setdefault("cfg", cast(ControlValue, val))
        elif ctype in {"EmptyLatentImage", "EmptySD3LatentImage"}:
            for k in ("width", "height"):
                val = inputs.get(k)
                if type(val) is int:
                    params.setdefault(k, val)
        elif ctype == "LoadImage":
            img_name = inputs.get("image")
            if isinstance(img_name, str) and img_name.strip():
                params.setdefault("input_image", img_name.strip())
        elif ctype == "CheckpointLoaderSimple":
            ckpt_val = inputs.get("ckpt_name")
            if isinstance(ckpt_val, str) and ckpt_val.strip():
                ckpt = ckpt or ckpt_val
                params.setdefault("ckpt_name", ckpt_val)
        elif ctype in {"LoraLoader", "LoraLoaderModelOnly", "PromptIDELoraBlockWeight"}:
            lname = inputs.get("lora_name")
            if isinstance(lname, str) and lname.strip() and lname != "None":
                strength = inputs.get("strength_model")
                entry = (
                    f"{lname} ({round(float(strength), 2)})"
                    if isinstance(strength, int | float) and not isinstance(strength, bool)
                    else lname
                )
                if entry not in loras:
                    loras.append(entry)
                params.setdefault("lora_name", lname)
                if isinstance(strength, int | float) and not isinstance(strength, bool):
                    params.setdefault("strength_model", strength)
    return ckpt, loras, params, prompt_pairs


def parse_comfy_prompt_json(raw_prompt: str) -> tuple[str, str, list[JsonObject], JsonObject]:
    try:
        parsed: object = json.loads(raw_prompt)
    except ValueError:
        return "", "", [], {}
    if not is_json_dict(parsed):
        return "", "", [], {}
    _, _, params, prompt_pairs = extract_prompt_summary_fields(parsed)
    positive = str(prompt_pairs[0]["positive"]) if prompt_pairs else ""
    negative = str(prompt_pairs[0]["negative"]) if prompt_pairs else ""
    return positive, negative, prompt_pairs, dict(params)


def parse_workflow_extra(raw_wf: str) -> tuple[str | None, str | None, str | None, str | None]:
    """Parse `(collectionId, sceneId, workflowName, submissionId)` in a single JSON decode."""
    try:
        wf_obj: object = json.loads(raw_wf)
    except ValueError:
        return None, None, None, None
    extra = wf_obj.get("extra") if is_json_dict(wf_obj) else None
    pid = extra.get("prompt_ide") if is_json_dict(extra) else None
    if not is_json_dict(pid):
        return None, None, None, None
    col_id = str(pid["collectionId"]) if isinstance(pid.get("collectionId"), str) else None
    scene_id = str(pid["sceneId"]) if isinstance(pid.get("sceneId"), str) else None
    wf_name = str(pid["workflowName"]) if isinstance(pid.get("workflowName"), str) else None
    sub_raw = pid.get("submissionId")
    sub_id = sub_raw if isinstance(sub_raw, str) and sub_raw else None
    return col_id, scene_id, wf_name, sub_id


def extract_metadata_fields(item: JsonObject, info: Mapping[str, object]) -> JsonObject:
    prompt_pairs: list[JsonObject] = []
    params: JsonObject = {}
    positive = ""
    negative = ""

    raw_prompt = info.get("prompt")
    if isinstance(raw_prompt, str):
        positive, negative, prompt_pairs, params = parse_comfy_prompt_json(raw_prompt)

    raw_wf = info.get("workflow")
    collection_id, scene_id, workflow_name, submission_id = (
        parse_workflow_extra(raw_wf) if isinstance(raw_wf, str) else (None, None, None, None)
    )

    raw_params = info.get("parameters")
    if isinstance(raw_params, str) and raw_params.strip():
        p_a1111, n_a1111, parsed_a1111 = parse_a1111_text(raw_params)
        if not positive and (p_a1111 or n_a1111):
            positive, negative = p_a1111, n_a1111
            prompt_pairs.append({"label": "A1111 Parameters", "positive": p_a1111, "negative": n_a1111})
        for k, v in parsed_a1111.items():
            if isinstance(v, str | int | float | bool):
                params.setdefault(k, v)

    out: JsonObject = {
        "item": item,
        "positive": positive,
        "negative": negative,
        "promptPairs": prompt_pairs,
        "parameters": params,
    }
    if isinstance(raw_params, str) and raw_params.strip():
        out["rawParametersText"] = raw_params.strip()
    if collection_id:
        out["collectionId"] = collection_id
    if scene_id:
        out["sceneId"] = scene_id
    if workflow_name:
        out["workflowName"] = workflow_name
    if submission_id:
        out["submissionId"] = submission_id
    return out

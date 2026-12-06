"""Workflow discovery, schema generation with grouped controls, and StudioStore state normalization."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Literal

from comfy_studio.paths import find_studio_repo_root
from comfy_studio.studio.types import ControlValue, JsonObject, StudioApiError, is_json_dict, is_object_list

from .control_metadata import (
    COLLECTION_SCOPED_BINDINGS,
    COLLECTION_SCOPED_GROUPS,
    COLLECTION_SCOPED_INPUTS,
    CONSTRAINTS,
    GROUP_RULES,
    LABELS,
    LABELS_EN,
    PRIMARY_KEYS,
)
from .graph_utils import (
    extract_subgraphs,
    extract_widget_dict,
    iter_workflow_nodes,
    subgraph_widget_names,
    trace_binding_map,
)
from .node_specs import list_filename_options, object_info_lookup, spec_metadata, widget_slot_names

_IMAGE_TOGGLE_INPUTS: dict[str, str] = {
    "pose": "controlnet_enabled",
    "drawnPose": "controlnet_enabled",
    "reference": "ipadapter_enabled",
    "eraseMask": "mask_erase_enabled",
}


def _bundled_workflows_dir() -> Path:
    try:
        return find_studio_repo_root() / "workflows"
    except FileNotFoundError:
        return Path(__file__).resolve().parents[4] / "workflows"


def validate_workflow_name(name: str) -> str:
    clean = name.strip()
    if (
        not clean
        or "/" in clean
        or "\\" in clean
        or ".." in Path(clean).parts
        or Path(clean).name != clean
        or not clean.endswith(".json")
    ):
        raise StudioApiError("INVALID_QUERY", "工作流文件名无效。", details={"name": name})
    return clean


def workflow_search_dirs(*, comfy_root: Path | None = None, extra_dirs: Sequence[Path] | None = None) -> list[Path]:
    if extra_dirs is not None:
        return [Path(d) for d in extra_dirs if Path(d).is_dir()]
    dirs: list[Path] = []
    if comfy_root is not None:
        user_wf = comfy_root / "user" / "default" / "workflows"
        if user_wf.is_dir():
            dirs.append(user_wf)
    bundled = _bundled_workflows_dir()
    if bundled.is_dir():
        dirs.append(bundled)
    return dirs


def find_workflow_file(
    name: str,
    *,
    comfy_root: Path | None = None,
    workflow_dirs: Sequence[Path] | None = None,
) -> Path:
    clean = validate_workflow_name(name)
    for directory in workflow_search_dirs(comfy_root=comfy_root, extra_dirs=workflow_dirs):
        candidate = (directory / clean).resolve()
        if candidate.is_relative_to(directory.resolve()) and candidate.is_file():
            return candidate
    raise StudioApiError("NOT_FOUND", "找不到指定的工作流文件。", status=404, details={"name": clean})


def load_workflow_json(
    name: str,
    *,
    comfy_root: Path | None = None,
    workflow_dirs: Sequence[Path] | None = None,
) -> JsonObject:
    path = find_workflow_file(name, comfy_root=comfy_root, workflow_dirs=workflow_dirs)
    try:
        raw: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise StudioApiError(
            "INVALID_DOCUMENT", "无法读取工作流文件。", details={"name": name, "reason": str(exc)}
        ) from exc
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_DOCUMENT", "工作流内容必须是 JSON 对象。", details={"name": name})
    return raw


def normalize_workflow_state(
    workflow: Mapping[str, object],
    values: Mapping[str, object],
) -> dict[str, ControlValue]:
    """Normalize persisted workflow control state keys into canonical `<nodeId>:<inputName>` keys."""
    bindings = trace_binding_map(workflow)
    normalized: dict[str, ControlValue] = {}
    binding_fallbacks: dict[str, ControlValue] = {}
    for key, val in values.items():
        if not isinstance(val, str | int | float | bool):
            continue
        if key in bindings:
            binding_fallbacks[bindings[key]] = val
        else:
            normalized[key] = val
    for canonical_key, val in binding_fallbacks.items():
        normalized.setdefault(canonical_key, val)
    return normalized


def _infer_kind(input_name: str, value: ControlValue, binding_key: str | None, options: list[str] | None) -> str:
    if binding_key in {"scene", "pose", "drawnPose", "reference", "eraseMask"} or input_name == "image":
        return "image"
    if isinstance(value, bool):
        return "boolean"
    if options is not None:
        return "combo"
    if type(value) is int:
        return "int"
    if type(value) is float:
        return "float"
    return "string"


def _infer_group(input_name: str, binding_key: str | None, node_title: str) -> str:
    if binding_key and binding_key in GROUP_RULES:
        return GROUP_RULES[binding_key]
    if input_name in GROUP_RULES:
        return GROUP_RULES[input_name]
    if "洗平" in node_title or "放大" in node_title or "修脸" in node_title or "Skin" in node_title:
        return "postprocess"
    if "参考" in node_title or "姿态" in node_title:
        return "references"
    if "模型" in node_title:
        return "models"
    return "other"


def _infer_scope(kind: str, group: str, input_name: str, binding_key: str | None) -> Literal["collection", "scene"]:
    if kind == "image":
        return "scene"
    if (
        group in COLLECTION_SCOPED_GROUPS
        or (binding_key is not None and binding_key in COLLECTION_SCOPED_BINDINGS)
        or input_name in COLLECTION_SCOPED_INPUTS
    ):
        return "collection"
    return "scene"


def summarize_workflow(name: str, workflow: Mapping[str, object]) -> JsonObject:
    all_nodes = list(iter_workflow_nodes(workflow))
    types = {n.get("type") for n in all_nodes if isinstance(n.get("type"), str)}
    bindings = trace_binding_map(workflow)
    is_vpred = "ModelSamplingDiscrete" in types or "RescaleCFG" in types or "vpred" in name.lower()
    return {
        "name": name,
        "title": name.removesuffix(".json"),
        "hasPromptNode": "PromptIDE" in types,
        "hasModesNode": "PromptIDEWorkflowModes" in types,
        "isVPred": is_vpred,
        "bindings": bindings,
    }


def list_workflow_summaries(
    *, comfy_root: Path | None = None, workflow_dirs: Sequence[Path] | None = None
) -> list[JsonObject]:
    seen: dict[str, Path] = {}
    for directory in workflow_search_dirs(comfy_root=comfy_root, extra_dirs=workflow_dirs):
        for path in sorted(directory.glob("*.json")):
            if path.is_file() and path.name not in seen:
                seen[path.name] = path
    summaries: list[JsonObject] = []
    for wf_name in sorted(seen):
        try:
            wf = load_workflow_json(wf_name, workflow_dirs=[seen[wf_name].parent])
            if is_object_list(wf.get("nodes")):
                summaries.append(summarize_workflow(wf_name, wf))
        except StudioApiError:
            continue
    return summaries


def extract_controls(
    workflow: Mapping[str, object],
    saved_state: Mapping[str, ControlValue],
    *,
    object_info: Mapping[str, object] | None = None,
    comfy_root: Path | None = None,
    data_dir: Path | None = None,
) -> list[JsonObject]:
    subgraphs = extract_subgraphs(workflow)
    bindings = trace_binding_map(workflow)
    reverse_binding = {target: b_key for b_key, target in bindings.items()}
    canonical_state = normalize_workflow_state(workflow, saved_state)
    controls: list[JsonObject] = []
    node_types_by_key: dict[str, str] = {}
    lookup = object_info_lookup(object_info)
    root_nodes = workflow.get("nodes")
    if not is_object_list(root_nodes):
        return controls

    for raw_node in root_nodes:
        if not is_json_dict(raw_node) or raw_node.get("mode", 0) != 0:
            continue
        node_type = raw_node.get("type")
        nid = raw_node.get("id")
        if not isinstance(node_type, str) or isinstance(nid, bool) or not isinstance(nid, str | int):
            continue
        if node_type == "PromptIDE":
            continue
        nid_str = str(nid)
        raw_title = raw_node.get("title")
        node_title = raw_title if isinstance(raw_title, str) else node_type

        linked_names: set[str] = set()
        raw_ins = raw_node.get("inputs")
        if is_object_list(raw_ins):
            for inp in raw_ins:
                if is_json_dict(inp) and type(inp.get("link")) is int and isinstance(inp.get("name"), str):
                    linked_names.add(str(inp["name"]))

        if node_type in subgraphs:
            sg = subgraphs[node_type]
            raw_sg_title = sg.get("name")
            node_title = raw_sg_title if isinstance(raw_sg_title, str) else node_title
            widgets = extract_widget_dict(raw_node, subgraph_widget_names(sg, raw_node))
        else:
            widgets = extract_widget_dict(raw_node, widget_slot_names(node_type, raw_node, lookup))

        for input_name, raw_default in widgets.items():
            if input_name in linked_names or not isinstance(raw_default, str | int | float | bool):
                continue
            key = f"{nid_str}:{input_name}"
            binding_key = reverse_binding.get(key)
            current_val: ControlValue = canonical_state.get(key, raw_default)

            meta = {} if node_type in subgraphs else spec_metadata(node_type, input_name, lookup)
            options_obj = meta.get("options")
            if input_name == "calibration_profile":
                options = list_filename_options(
                    input_name, binding_key, object_info=object_info, comfy_root=comfy_root, data_dir=data_dir
                )
            else:
                options = (
                    [x for x in options_obj if isinstance(x, str)]
                    if is_object_list(options_obj)
                    else list_filename_options(
                        input_name, binding_key, object_info=object_info, comfy_root=comfy_root, data_dir=data_dir
                    )
                )
            kind = _infer_kind(input_name, raw_default, binding_key, options)
            is_post_sub = any(tag in node_title for tag in ("洗平", "精修", "修脸"))
            base_label = LABELS.get(binding_key or "", LABELS.get(input_name))
            label = (
                f"{node_title} · {base_label}"
                if (is_post_sub and base_label and input_name != "upscale_by")
                else (base_label or f"{node_title} · {input_name}")
            )
            group = "postprocess" if is_post_sub else _infer_group(input_name, binding_key, node_title)
            is_primary = (not is_post_sub and (binding_key or input_name) in PRIMARY_KEYS) or input_name == "upscale_by"
            field: JsonObject = {
                "key": key,
                "nodeId": nid_str,
                "inputName": input_name,
                "label": label,
                "labelEn": LABELS_EN.get(binding_key or "", LABELS_EN.get(input_name, input_name)),
                "group": group,
                "scope": _infer_scope(kind, group, input_name, binding_key),
                "kind": kind,
                "defaultValue": raw_default,
                "value": current_val,
                "advanced": not is_primary,
            }
            if binding_key:
                field["bindingKey"] = binding_key
            if options is not None:
                field["options"] = options
            constraint = CONSTRAINTS.get(binding_key or "", CONSTRAINTS.get(input_name, {}))
            for attr in ("min", "max", "step", "round"):
                if attr in meta:
                    field[attr] = meta[attr]
                elif attr in constraint:
                    field[attr] = constraint[attr]
            controls.append(field)
            node_types_by_key[key] = node_type

    toggle_key_by_input: dict[str, str] = {}
    for field in controls:
        if field.get("kind") != "boolean":
            continue
        fkey = str(field["key"])
        iname = str(field["inputName"])
        is_modes_node = node_types_by_key.get(fkey) == "PromptIDEWorkflowModes"
        if is_modes_node or iname not in toggle_key_by_input:
            toggle_key_by_input[iname] = fkey

    for field in controls:
        if field.get("kind") != "image":
            continue
        bkey = str(field.get("bindingKey") or "")
        toggle_input = _IMAGE_TOGGLE_INPUTS.get(bkey)
        field["enabledBy"] = toggle_key_by_input.get(toggle_input) if toggle_input else None

    return controls


def build_workflow_schema(
    name: str,
    saved_state: Mapping[str, ControlValue] | None = None,
    updated_at: str | None = None,
    *,
    object_info: Mapping[str, object] | None = None,
    comfy_root: Path | None = None,
    data_dir: Path | None = None,
    workflow_dirs: Sequence[Path] | None = None,
) -> JsonObject:
    workflow = load_workflow_json(name, comfy_root=comfy_root, workflow_dirs=workflow_dirs)
    canonical_state = normalize_workflow_state(workflow, saved_state or {})
    controls = extract_controls(
        workflow, canonical_state, object_info=object_info, comfy_root=comfy_root, data_dir=data_dir
    )
    state: JsonObject = dict(canonical_state)
    for field in controls:
        key = field["key"]
        if isinstance(key, str):
            state[key] = field["value"]
    return {
        "summary": summarize_workflow(name, workflow),
        "controls": controls,
        "state": state,
        "updatedAt": updated_at,
    }

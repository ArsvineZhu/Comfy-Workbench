"""Server-side AX redaction for ComfyUI execution runs, workflows, and subgraphs."""

from __future__ import annotations

import copy
from collections.abc import Mapping
from pathlib import Path

from .._types import JsonObject, is_json_dict, is_object_list
from ..workflow_graph import iter_workflow_nodes
from .redaction import IMAGE_SUFFIXES, REDACTED_IMAGE_TOKEN, RedactionMatcher, redact_document_in_place


def _redact_outputs(outputs: object) -> list[JsonObject]:
    if not is_object_list(outputs):
        return []
    return [
        {"nodeExecutionId": entry.get("nodeExecutionId"), "redacted": True, "kind": "image"}
        for entry in outputs
        if is_json_dict(entry)
    ]


def redact_run_summary(summary_record: Mapping[str, object], *, allow_images: bool) -> JsonObject:
    cloned: JsonObject = copy.deepcopy(dict(summary_record))
    if not allow_images and "outputs" in cloned:
        cloned["outputs"] = _redact_outputs(cloned.get("outputs"))
    return cloned


def _looks_like_image_ref(value: object) -> bool:
    if not isinstance(value, str) or "\x00" in value:
        return False
    trimmed = value.strip()
    return bool(trimmed) and Path(trimmed).suffix.lower() in IMAGE_SUFFIXES


def _scrub_prompt_map(
    prompt_map: object,
    matcher: RedactionMatcher,
    node_replacements: Mapping[str, tuple[str, str]],
    *,
    allow_images: bool,
) -> None:
    if not is_json_dict(prompt_map):
        return
    for node_id, node in prompt_map.items():
        if not is_json_dict(node):
            continue
        class_type = node.get("class_type")
        inputs = node.get("inputs")
        if not isinstance(class_type, str) or not is_json_dict(inputs):
            continue
        if class_type == "PromptIDE":
            replacement = node_replacements.get(node_id)
            if replacement is not None:
                inputs["positive"] = replacement[0]
                inputs["negative"] = replacement[1]
            else:
                for side in ("positive", "negative"):
                    val = inputs.get(side)
                    if isinstance(val, str):
                        inputs[side] = matcher.redact_opaque(val)
        elif not allow_images:
            if class_type.startswith("LoadImage") and "image" in inputs:
                inputs["image"] = REDACTED_IMAGE_TOKEN
            for input_key, input_val in list(inputs.items()):
                if (input_key == "image" and isinstance(input_val, str)) or _looks_like_image_ref(input_val):
                    inputs[input_key] = REDACTED_IMAGE_TOKEN


def _str_field(mapping: object, key: str) -> str | None:
    if is_json_dict(mapping):
        val = mapping.get(key)
        if isinstance(val, str):
            return val
    return None


def _str_at(seq: object, index: int) -> str | None:
    if is_object_list(seq) and 0 <= index < len(seq):
        val = seq[index]
        if isinstance(val, str):
            return val
    return None


def _scrub_workflow_prompt_node(
    wf_node: JsonObject,
    matcher: RedactionMatcher,
    replacements: Mapping[tuple[str, str], tuple[str, str]],
) -> None:
    widgets = wf_node.get("widgets_values")
    named = wf_node.get("widgets_values_named")
    pos_val = _str_at(widgets, 0) or _str_field(named, "positive") or ""
    neg_val = _str_at(widgets, 1) or _str_field(named, "negative") or ""
    pair_match = replacements.get((pos_val, neg_val))
    if is_object_list(widgets):
        if pair_match is not None:
            for idx in (0, 1):
                if idx < len(widgets) and isinstance(widgets[idx], str):
                    widgets[idx] = pair_match[idx]
        else:
            for idx, item in enumerate(widgets):
                if isinstance(item, str):
                    widgets[idx] = matcher.redact_opaque(item)
    if is_json_dict(named):
        if pair_match is not None:
            for idx, key in enumerate(("positive", "negative")):
                if isinstance(named.get(key), str):
                    named[key] = pair_match[idx]
        else:
            for key, item in list(named.items()):
                if isinstance(item, str):
                    named[key] = matcher.redact_opaque(item)


def _scrub_properties_in_place(obj: object, *, is_load_image: bool) -> None:
    if is_json_dict(obj):
        for key, val in list(obj.items()):
            if isinstance(val, str):
                if (is_load_image and key == "image") or _looks_like_image_ref(val):
                    obj[key] = REDACTED_IMAGE_TOKEN
            else:
                _scrub_properties_in_place(val, is_load_image=False)
    elif is_object_list(obj):
        for idx, val in enumerate(obj):
            if isinstance(val, str):
                if _looks_like_image_ref(val):
                    obj[idx] = REDACTED_IMAGE_TOKEN
            else:
                _scrub_properties_in_place(val, is_load_image=False)


def _scrub_workflow_image_node(wf_node: JsonObject, node_type: str) -> None:
    is_load_image = node_type.startswith("LoadImage")
    widgets = wf_node.get("widgets_values")
    if is_object_list(widgets):
        for idx, item in enumerate(widgets):
            if (is_load_image and isinstance(item, str)) or _looks_like_image_ref(item):
                widgets[idx] = REDACTED_IMAGE_TOKEN
    named = wf_node.get("widgets_values_named")
    if is_json_dict(named):
        for key, item in list(named.items()):
            if (is_load_image and key == "image" and isinstance(item, str)) or _looks_like_image_ref(item):
                named[key] = REDACTED_IMAGE_TOKEN
    properties = wf_node.get("properties")
    if is_json_dict(properties):
        _scrub_properties_in_place(properties, is_load_image=is_load_image)


def redact_run_detail(run: Mapping[str, object], matcher: RedactionMatcher, *, allow_images: bool) -> JsonObject:
    cloned: JsonObject = copy.deepcopy(dict(run))
    if not allow_images and "outputs" in cloned:
        cloned["outputs"] = _redact_outputs(cloned.get("outputs"))

    node_replacements: dict[str, tuple[str, str]] = {}
    prompt_text_replacements: dict[tuple[str, str], tuple[str, str]] = {}

    docs = cloned.get("documents")
    if is_object_list(docs):
        for snapshot in docs:
            if not is_json_dict(snapshot):
                continue
            exec_id = snapshot.get("nodeExecutionId")
            freeze = snapshot.get("freeze")
            if not is_json_dict(freeze):
                continue
            raw_pos = freeze.get("positive")
            raw_neg = freeze.get("negative")
            orig_pos = raw_pos if isinstance(raw_pos, str) else ""
            orig_neg = raw_neg if isinstance(raw_neg, str) else ""
            document = freeze.get("document")
            if is_json_dict(document):
                red_pos, red_neg = redact_document_in_place(document, matcher)
                freeze["positive"] = red_pos
                freeze["negative"] = red_neg
                freeze["sourceMap"] = {"positive": [], "negative": []}
                if isinstance(exec_id, str):
                    node_replacements[exec_id] = (red_pos, red_neg)
                prompt_text_replacements[(orig_pos, orig_neg)] = (red_pos, red_neg)

    for key in ("submittedPrompt", "normalizedPrompt", "actualPrompt"):
        _scrub_prompt_map(cloned.get(key), matcher, node_replacements, allow_images=allow_images)

    workflow = cloned.get("workflow")
    if is_json_dict(workflow):
        extra = workflow.get("extra")
        if is_json_dict(extra) and "prompt_ide" in extra:
            extra.pop("prompt_ide", None)
        for wf_node in iter_workflow_nodes(workflow):
            node_type = wf_node.get("type")
            if not isinstance(node_type, str):
                continue
            if node_type == "PromptIDE":
                _scrub_workflow_prompt_node(wf_node, matcher, prompt_text_replacements)
            elif not allow_images:
                _scrub_workflow_image_node(wf_node, node_type)

    return cloned

"""Workflow privacy sanitizer for syncing and bundling ComfyUI workflows."""

from __future__ import annotations

import copy
import json
import pathlib

from comfy_kit.types import is_obj_list, is_str_dict


def _is_widget_linked(node: dict[str, object], slot_names: tuple[str, ...]) -> bool:
    inputs = node.get("inputs")
    if not is_obj_list(inputs):
        return False
    for slot in inputs:
        if not is_str_dict(slot):
            continue
        name = slot.get("name")
        widget = slot.get("widget")
        widget_name = widget.get("name") if is_str_dict(widget) else None
        if (name in slot_names or widget_name in slot_names) and slot.get("link") is not None:
            return True
    return False


def _clear_widget_slot(node: dict[str, object], index: int, named_key: str) -> None:
    widgets = node.get("widgets_values")
    if is_obj_list(widgets) and 0 <= index < len(widgets) and isinstance(widgets[index], str):
        widgets[index] = ""
    elif is_str_dict(widgets) and isinstance(widgets.get(named_key), str):
        widgets[named_key] = ""
    named = node.get("widgets_values_named")
    if is_str_dict(named) and isinstance(named.get(named_key), str):
        named[named_key] = ""


def _subgraph_text_slots_for_clip(subgraph: dict[str, object]) -> set[str]:
    nodes = subgraph.get("nodes")
    links = subgraph.get("links")
    sg_inputs = subgraph.get("inputs")
    if not (is_obj_list(nodes) and is_obj_list(links) and is_obj_list(sg_inputs)):
        return set()
    clip_node_ids: set[object] = {
        node.get("id")
        for node in nodes
        if is_str_dict(node) and node.get("type") == "CLIPTextEncode" and _is_widget_linked(node, ("text",))
    }
    if not clip_node_ids:
        return set()
    linked_input_link_ids: set[object] = {
        link.get("id")
        for link in links
        if is_str_dict(link)
        and link.get("origin_id") == -10
        and link.get("target_id") in clip_node_ids
        and link.get("target_slot") == 1
    }
    slot_names: set[str] = set()
    for sg_in in sg_inputs:
        if not is_str_dict(sg_in):
            continue
        raw_links = sg_in.get("linkIds")
        sg_links = raw_links if is_obj_list(raw_links) else []
        name = sg_in.get("name")
        if isinstance(name, str) and any(link_id in linked_input_link_ids for link_id in sg_links):
            slot_names.add(name)
    return slot_names


def _scrub_node_list(nodes: object, *, scrub_private_images: bool) -> None:
    if not is_obj_list(nodes):
        return
    for node in nodes:
        if not is_str_dict(node):
            continue
        node_type = node.get("type")
        if node_type == "PromptIDE":
            node["widgets_values"] = ["", ""]
            if is_str_dict(node.get("widgets_values_named")):
                node["widgets_values_named"] = {"positive": "", "negative": ""}
        elif node_type == "CLIPTextEncode":
            if _is_widget_linked(node, ("text",)):
                _clear_widget_slot(node, 0, "text")
        elif node_type == "LoadImage":
            props = node.get("properties")
            if is_str_dict(props):
                _ = props.pop("image", None)
            if scrub_private_images:
                _scrub_load_image_widgets(node)


def _scrub_load_image_widgets(node: dict[str, object]) -> None:
    def _needs_scrub(val: object) -> bool:
        return isinstance(val, str) and bool(val) and not val.startswith("prompt-ide/") and val != "example.png"

    widgets = node.get("widgets_values")
    if is_obj_list(widgets) and widgets and _needs_scrub(widgets[0]):
        widgets[0] = "example.png"
    elif is_str_dict(widgets) and _needs_scrub(widgets.get("image")):
        widgets["image"] = "example.png"
    named = node.get("widgets_values_named")
    if is_str_dict(named) and _needs_scrub(named.get("image")):
        named["image"] = "example.png"


def _scrub_outer_subgraph_text_proxies(
    root_nodes: object,
    subgraphs_by_id: dict[str, dict[str, object]],
) -> None:
    if not is_obj_list(root_nodes):
        return
    for node in root_nodes:
        if not is_str_dict(node):
            continue
        node_type = node.get("type")
        if not isinstance(node_type, str):
            continue
        subgraph = subgraphs_by_id.get(node_type)
        if subgraph is None:
            continue
        clip_slot_names = _subgraph_text_slots_for_clip(subgraph)
        if not clip_slot_names:
            continue
        inputs = node.get("inputs")
        if not is_obj_list(inputs):
            continue
        widget_index = 0
        for slot in inputs:
            if not is_str_dict(slot):
                continue
            widget = slot.get("widget")
            if not is_str_dict(widget):
                continue
            slot_type = slot.get("type")
            slot_name = slot.get("name")
            widget_name = widget.get("name")
            target_key = widget_name if isinstance(widget_name, str) else slot_name
            is_clip_proxy = isinstance(slot_name, str) and (
                slot_name in clip_slot_names
                or (isinstance(target_key, str) and target_key in clip_slot_names)
                or slot_name in {"text", "text_1"}
            )
            if slot_type == "STRING" and slot.get("link") is not None and is_clip_proxy and isinstance(target_key, str):
                _clear_widget_slot(node, widget_index, target_key)
            widget_index += 1


def sanitize_workflow_data(
    workflow: dict[str, object],
    *,
    scrub_private_images: bool = True,
) -> dict[str, object]:
    """Return a deep copy of `workflow` with private prompts, run history, and personal asset metadata stripped."""
    cleaned = copy.deepcopy(workflow)
    _scrub_node_list(cleaned.get("nodes"), scrub_private_images=scrub_private_images)

    subgraphs_by_id: dict[str, dict[str, object]] = {}
    definitions = cleaned.get("definitions")
    subgraphs = definitions.get("subgraphs") if is_str_dict(definitions) else None
    if is_obj_list(subgraphs):
        for sg in subgraphs:
            if not is_str_dict(sg):
                continue
            _scrub_node_list(sg.get("nodes"), scrub_private_images=scrub_private_images)
            sg_id = sg.get("id")
            if isinstance(sg_id, str):
                subgraphs_by_id[sg_id] = sg

    if subgraphs_by_id:
        _scrub_outer_subgraph_text_proxies(cleaned.get("nodes"), subgraphs_by_id)

    extra = cleaned.get("extra")
    prompt_ide = extra.get("prompt_ide") if is_str_dict(extra) else None
    if is_str_dict(prompt_ide):
        _ = prompt_ide.pop("run", None)

    return cleaned


def sanitize_workflow_file(
    src: pathlib.Path,
    dst: pathlib.Path,
    *,
    scrub_private_images: bool = True,
) -> None:
    """Read a ComfyUI workflow JSON file, sanitize it, and write formatted UTF-8 JSON to `dst`."""
    raw: object = json.loads(src.read_text(encoding="utf-8-sig"))
    if not is_str_dict(raw):
        raise ValueError(f"Expected JSON object in workflow file: {src}")
    cleaned = sanitize_workflow_data(raw, scrub_private_images=scrub_private_images)
    dst.parent.mkdir(parents=True, exist_ok=True)
    _ = dst.write_text(json.dumps(cleaned, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")

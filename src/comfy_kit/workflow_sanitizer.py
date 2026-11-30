"""Workflow privacy sanitizer for syncing and bundling ComfyUI workflows."""

from __future__ import annotations

import copy
import json
import pathlib
from typing import cast


def _as_dict_or_none(value: object) -> dict[str, object] | None:
    if not isinstance(value, dict):
        return None
    raw = cast(dict[object, object], value)
    if not all(isinstance(key, str) for key in raw):
        return None
    return cast(dict[str, object], raw)


def _as_list_or_none(value: object) -> list[object] | None:
    if isinstance(value, list):
        return cast(list[object], value)
    return None


def _is_widget_linked(node: dict[str, object], slot_names: tuple[str, ...]) -> bool:
    inputs = _as_list_or_none(node.get("inputs"))
    if inputs is None:
        return False
    for raw_slot in inputs:
        slot = _as_dict_or_none(raw_slot)
        if slot is None:
            continue
        name = slot.get("name")
        widget = _as_dict_or_none(slot.get("widget"))
        widget_name = widget.get("name") if widget is not None else None
        if (name in slot_names or widget_name in slot_names) and slot.get("link") is not None:
            return True
    return False


def _clear_widget_slot(node: dict[str, object], index: int, named_key: str) -> None:
    widgets_values = _as_list_or_none(node.get("widgets_values"))
    if widgets_values is not None and 0 <= index < len(widgets_values) and isinstance(widgets_values[index], str):
        widgets_values[index] = ""
    widgets_dict = _as_dict_or_none(node.get("widgets_values"))
    if widgets_dict is not None and isinstance(widgets_dict.get(named_key), str):
        widgets_dict[named_key] = ""
    named = _as_dict_or_none(node.get("widgets_values_named"))
    if named is not None and isinstance(named.get(named_key), str):
        named[named_key] = ""


def _subgraph_text_slots_for_clip(subgraph: dict[str, object]) -> set[str]:
    nodes = _as_list_or_none(subgraph.get("nodes"))
    links = _as_list_or_none(subgraph.get("links"))
    sg_inputs = _as_list_or_none(subgraph.get("inputs"))
    if nodes is None or links is None or sg_inputs is None:
        return set()
    clip_node_ids: set[object] = set()
    for raw_node in nodes:
        node = _as_dict_or_none(raw_node)
        if node is not None and node.get("type") == "CLIPTextEncode" and _is_widget_linked(node, ("text",)):
            clip_node_ids.add(node.get("id"))
    if not clip_node_ids:
        return set()
    linked_input_link_ids: set[object] = set()
    for raw_link in links:
        link = _as_dict_or_none(raw_link)
        if (
            link is not None
            and link.get("origin_id") == -10
            and link.get("target_id") in clip_node_ids
            and link.get("target_slot") == 1
        ):
            linked_input_link_ids.add(link.get("id"))
    slot_names: set[str] = set()
    for raw_sg_in in sg_inputs:
        sg_in = _as_dict_or_none(raw_sg_in)
        if sg_in is None:
            continue
        sg_links = _as_list_or_none(sg_in.get("linkIds")) or []
        name = sg_in.get("name")
        if isinstance(name, str) and any(link_id in linked_input_link_ids for link_id in sg_links):
            slot_names.add(name)
    return slot_names


def _scrub_node_list(nodes: object, *, scrub_private_images: bool) -> None:
    node_list = _as_list_or_none(nodes)
    if node_list is None:
        return
    for raw_node in node_list:
        node = _as_dict_or_none(raw_node)
        if node is None:
            continue
        node_type = node.get("type")
        if node_type == "PromptIDE":
            node["widgets_values"] = ["", ""]
            if _as_dict_or_none(node.get("widgets_values_named")) is not None:
                node["widgets_values_named"] = {"positive": "", "negative": ""}
        elif node_type == "CLIPTextEncode":
            if _is_widget_linked(node, ("text",)):
                _clear_widget_slot(node, 0, "text")
        elif node_type == "LoadImage":
            props = _as_dict_or_none(node.get("properties"))
            if props is not None:
                _ = props.pop("image", None)
            if scrub_private_images:
                _scrub_load_image_widgets(node)


def _scrub_load_image_widgets(node: dict[str, object]) -> None:
    def _needs_scrub(val: object) -> bool:
        return isinstance(val, str) and bool(val) and not val.startswith("prompt-ide/") and val != "example.png"

    widgets_values = _as_list_or_none(node.get("widgets_values"))
    if widgets_values is not None and widgets_values and _needs_scrub(widgets_values[0]):
        widgets_values[0] = "example.png"
    widgets_dict = _as_dict_or_none(node.get("widgets_values"))
    if widgets_dict is not None and _needs_scrub(widgets_dict.get("image")):
        widgets_dict["image"] = "example.png"
    named = _as_dict_or_none(node.get("widgets_values_named"))
    if named is not None and _needs_scrub(named.get("image")):
        named["image"] = "example.png"


def _scrub_outer_subgraph_text_proxies(
    root_nodes: object,
    subgraphs_by_id: dict[str, dict[str, object]],
) -> None:
    node_list = _as_list_or_none(root_nodes)
    if node_list is None:
        return
    for raw_node in node_list:
        node = _as_dict_or_none(raw_node)
        if node is None:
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
        inputs = _as_list_or_none(node.get("inputs"))
        if inputs is None:
            continue
        widget_index = 0
        for raw_slot in inputs:
            slot = _as_dict_or_none(raw_slot)
            if slot is None:
                continue
            widget = _as_dict_or_none(slot.get("widget"))
            if widget is None:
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
    definitions = _as_dict_or_none(cleaned.get("definitions"))
    subgraphs = _as_list_or_none(definitions.get("subgraphs")) if definitions is not None else None
    if subgraphs is not None:
        for raw_sg in subgraphs:
            sg = _as_dict_or_none(raw_sg)
            if sg is None:
                continue
            _scrub_node_list(sg.get("nodes"), scrub_private_images=scrub_private_images)
            sg_id = sg.get("id")
            if isinstance(sg_id, str):
                subgraphs_by_id[sg_id] = sg

    if subgraphs_by_id:
        _scrub_outer_subgraph_text_proxies(cleaned.get("nodes"), subgraphs_by_id)

    extra = _as_dict_or_none(cleaned.get("extra"))
    prompt_ide = _as_dict_or_none(extra.get("prompt_ide")) if extra is not None else None
    if prompt_ide is not None:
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
    workflow = _as_dict_or_none(raw)
    if workflow is None:
        raise ValueError(f"Expected JSON object in workflow file: {src}")
    cleaned = sanitize_workflow_data(workflow, scrub_private_images=scrub_private_images)
    dst.parent.mkdir(parents=True, exist_ok=True)
    _ = dst.write_text(json.dumps(cleaned, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")

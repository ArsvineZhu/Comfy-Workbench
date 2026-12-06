"""LiteGraph v2 + definitions.subgraphs compiler to ComfyUI executable prompt JSON."""

from __future__ import annotations

import secrets
from collections.abc import Mapping
from copy import deepcopy

from comfy_studio.studio.types import (
    JsonObject,
    LinkEndpoint,
    PromptNodeMap,
    StudioApiError,
    is_json_dict,
    is_object_list,
    is_object_tuple,
)

from .graph_utils import (
    as_endpoint,
    as_node_id,
    extract_subgraphs,
    extract_widget_dict,
    parse_links,
    subgraph_widget_names,
    trace_binding_map,
)
from .modes import normalize_production_prompt
from .node_specs import object_info_lookup, widget_slot_names

_MODE_ACTIVE = 0
_MODE_MUTED = 2
_MODE_BYPASSED = 4


class WorkflowCompileError(StudioApiError):
    def __init__(self, code: str, message: str, details: JsonObject | None = None) -> None:
        super().__init__(code, message, status=400, details=details)


def _resolve_bypass_origin(
    node_id: str,
    nodes_by_id: Mapping[str, JsonObject],
    links_by_id: Mapping[int, tuple[str, int, str, int]],
    outer_boundaries: Mapping[int, LinkEndpoint | object],
    visited: set[str],
) -> LinkEndpoint | None:
    if node_id in visited:
        return None
    visited.add(node_id)
    node = nodes_by_id.get(node_id)
    if node is None:
        return None
    raw_inputs = node.get("inputs")
    if not is_object_list(raw_inputs):
        return None
    for inp in raw_inputs:
        if not is_json_dict(inp):
            continue
        lid = inp.get("link")
        if type(lid) is not int or lid not in links_by_id:
            continue
        origin_id, origin_slot, _, _ = links_by_id[lid]
        if origin_id == "-10":
            return as_endpoint(outer_boundaries.get(origin_slot))
        origin_node = nodes_by_id.get(origin_id)
        if origin_node is None:
            continue
        mode = origin_node.get("mode", _MODE_ACTIVE)
        if mode == _MODE_BYPASSED:
            return _resolve_bypass_origin(origin_id, nodes_by_id, links_by_id, outer_boundaries, visited)
        if mode != _MODE_MUTED:
            return origin_id, origin_slot
    return None


def _compile_level(
    nodes_raw: object,
    links_raw: object,
    subgraphs: Mapping[str, JsonObject],
    prefix: str,
    overrides: Mapping[str, object],
    outer_boundaries: Mapping[int, LinkEndpoint | object],
    positive: str,
    negative: str,
    object_info: Mapping[str, object] | None,
    compiled: PromptNodeMap,
) -> dict[tuple[str, int], LinkEndpoint]:
    if not is_object_list(nodes_raw):
        return {}
    nodes_by_id: dict[str, JsonObject] = {}
    ordered_ids: list[str] = []
    for raw_node in nodes_raw:
        if not is_json_dict(raw_node):
            continue
        nid = as_node_id(raw_node.get("id"))
        if nid is not None:
            nodes_by_id[nid] = raw_node
            ordered_ids.append(nid)
    links_by_id = parse_links(links_raw)
    endpoint_map: dict[tuple[str, int], LinkEndpoint] = {}
    lookup = object_info_lookup(object_info)

    def resolve_local_input(node: JsonObject, inp: Mapping[str, object]) -> LinkEndpoint | object | None:
        lid = inp.get("link")
        if type(lid) is not int or lid not in links_by_id:
            return None
        origin_id, origin_slot, _, _ = links_by_id[lid]
        if origin_id == "-10":
            return outer_boundaries.get(origin_slot)
        origin_node = nodes_by_id.get(origin_id)
        if origin_node is None:
            return None
        mode = origin_node.get("mode", _MODE_ACTIVE)
        if mode == _MODE_MUTED:
            return None
        if mode == _MODE_BYPASSED:
            bypass_ep = _resolve_bypass_origin(origin_id, nodes_by_id, links_by_id, outer_boundaries, set())
            return endpoint_map.get(bypass_ep) if bypass_ep is not None else None
        return endpoint_map.get((origin_id, origin_slot))

    for nid in ordered_ids:
        node = nodes_by_id[nid]
        if node.get("mode", _MODE_ACTIVE) in (_MODE_MUTED, _MODE_BYPASSED):
            continue
        node_type = node.get("type")
        if isinstance(node_type, str) and node_type not in subgraphs:
            exec_id = f"{prefix}{nid}"
            outputs = node.get("outputs")
            count = len(outputs) if is_object_list(outputs) else 1
            for slot_idx in range(max(count, 1)):
                endpoint_map[(nid, slot_idx)] = (exec_id, slot_idx)

    pending_sgs = [
        nid
        for nid in ordered_ids
        if nodes_by_id[nid].get("mode", _MODE_ACTIVE) == _MODE_ACTIVE
        and isinstance(nodes_by_id[nid].get("type"), str)
        and str(nodes_by_id[nid].get("type")) in subgraphs
    ]
    for _ in range(len(pending_sgs) + 1):
        if not pending_sgs:
            break
        remaining: list[str] = []
        for nid in pending_sgs:
            node = nodes_by_id[nid]
            sg = subgraphs[str(node["type"])]
            raw_sg_inputs = sg.get("inputs")
            sg_inputs = raw_sg_inputs if is_object_list(raw_sg_inputs) else []
            outer_widgets = extract_widget_dict(node, subgraph_widget_names(sg, node))
            outer_ins: dict[str, JsonObject] = {}
            raw_node_ins = node.get("inputs")
            if is_object_list(raw_node_ins):
                for inp in raw_node_ins:
                    if is_json_dict(inp) and isinstance(inp.get("name"), str):
                        outer_ins[str(inp["name"])] = inp

            child_boundaries: dict[int, LinkEndpoint | object] = {}
            ready = True
            for slot_idx, sg_in in enumerate(sg_inputs):
                if not is_json_dict(sg_in) or not isinstance(sg_in.get("name"), str):
                    continue
                in_name = str(sg_in["name"])
                full_key = f"{prefix}{nid}:{in_name}"
                outer_inp = outer_ins.get(in_name)
                if outer_inp is not None and type(outer_inp.get("link")) is int:
                    resolved = resolve_local_input(node, outer_inp)
                    if resolved is None:
                        lid = outer_inp.get("link")
                        if type(lid) is int and lid in links_by_id and links_by_id[lid][0] in pending_sgs:
                            ready = False
                            break
                    else:
                        child_boundaries[slot_idx] = resolved
                        continue
                if full_key in overrides:
                    child_boundaries[slot_idx] = overrides[full_key]
                elif in_name in outer_widgets:
                    child_boundaries[slot_idx] = outer_widgets[in_name]

            if not ready:
                remaining.append(nid)
                continue

            child_map = _compile_level(
                sg.get("nodes"),
                sg.get("links"),
                subgraphs,
                f"{prefix}{nid}:",
                overrides,
                child_boundaries,
                positive,
                negative,
                object_info,
                compiled,
            )
            sg_links = parse_links(sg.get("links"))
            raw_sg_nodes = sg.get("nodes")
            sg_nodes: dict[str, JsonObject] = {}
            if is_object_list(raw_sg_nodes):
                for raw_n in raw_sg_nodes:
                    if is_json_dict(raw_n) and (child_id := as_node_id(raw_n.get("id"))) is not None:
                        sg_nodes[child_id] = raw_n

            for origin_id, origin_slot, target_id, target_slot in sg_links.values():
                if target_id != "-20":
                    continue
                src_node = sg_nodes.get(origin_id)
                if src_node is not None and src_node.get("mode", _MODE_ACTIVE) == _MODE_BYPASSED:
                    bypass_ep = _resolve_bypass_origin(origin_id, sg_nodes, sg_links, child_boundaries, set())
                    if bypass_ep is not None and bypass_ep in child_map:
                        endpoint_map[(nid, target_slot)] = child_map[bypass_ep]
                elif (origin_id, origin_slot) in child_map:
                    endpoint_map[(nid, target_slot)] = child_map[(origin_id, origin_slot)]
        if len(remaining) == len(pending_sgs):
            break
        pending_sgs = remaining

    for nid in ordered_ids:
        node = nodes_by_id[nid]
        node_type = node.get("type")
        if node.get("mode", _MODE_ACTIVE) != _MODE_ACTIVE or not isinstance(node_type, str) or node_type in subgraphs:
            continue
        exec_id = f"{prefix}{nid}"
        slot_names = widget_slot_names(node_type, node, lookup)
        node_inputs: JsonObject = extract_widget_dict(node, slot_names)

        raw_ins = node.get("inputs")
        if is_object_list(raw_ins):
            for inp in raw_ins:
                if not is_json_dict(inp):
                    continue
                in_name = inp.get("name")
                if isinstance(in_name, str) and type(inp.get("link")) is int:
                    resolved = resolve_local_input(node, inp)
                    if is_object_tuple(resolved):
                        resolved_ep = as_endpoint(resolved)
                        if resolved_ep is not None:
                            node_inputs[in_name] = [resolved_ep[0], resolved_ep[1]]
                    elif resolved is not None:
                        node_inputs[in_name] = resolved

        prefix_key = f"{exec_id}:"
        for key, value in overrides.items():
            if key.startswith(prefix_key):
                target_input = key[len(prefix_key) :]
                if target_input and not is_object_list(node_inputs.get(target_input)):
                    node_inputs[target_input] = value

        if node_type == "PromptIDE":
            node_inputs["positive"] = positive
            node_inputs["negative"] = negative

        node_entry: JsonObject = {"class_type": node_type, "inputs": node_inputs}
        title = node.get("title")
        if isinstance(title, str) and title:
            node_entry["_meta"] = {"title": title}
        compiled[exec_id] = node_entry

    return endpoint_map


def _find_primary_seed_inputs(prompt: PromptNodeMap, bindings: Mapping[str, str]) -> JsonObject | None:
    seed_target = bindings.get("seed", "")
    seed_node = seed_target.split(":", 1)[0] if seed_target else ""
    if seed_node:
        for node_id, node in prompt.items():
            inputs = node.get("inputs")
            if (
                node.get("class_type") == "KSampler"
                and is_json_dict(inputs)
                and "seed" in inputs
                and (node_id == seed_node or node_id.startswith(f"{seed_node}:"))
            ):
                return inputs
    for node_id, node in prompt.items():
        inputs = node.get("inputs")
        if node.get("class_type") == "KSampler" and is_json_dict(inputs) and "seed" in inputs and ":" not in node_id:
            return inputs
    for node in prompt.values():
        inputs = node.get("inputs")
        if node.get("class_type") == "KSampler" and is_json_dict(inputs) and "seed" in inputs:
            return inputs
    return None


def compile_workflow(
    workflow: Mapping[str, object],
    *,
    positive: str,
    negative: str,
    overrides: Mapping[str, object] | None = None,
    random_seed: bool = False,
    random_seed_value: int | None = None,
    normalize: bool = True,
    object_info: Mapping[str, object] | None = None,
) -> tuple[PromptNodeMap, int | None]:
    if not is_object_list(workflow.get("nodes")):
        raise WorkflowCompileError("INVALID_WORKFLOW", "工作流缺少 nodes 定义。")

    subgraphs = extract_subgraphs(workflow)
    bindings = trace_binding_map(workflow)
    resolved_overrides: dict[str, object] = {}
    if overrides:
        for key, value in overrides.items():
            resolved_overrides[bindings.get(key, key)] = value

    compiled: PromptNodeMap = {}
    _ = _compile_level(
        workflow.get("nodes"),
        workflow.get("links"),
        subgraphs,
        "",
        resolved_overrides,
        {},
        positive,
        negative,
        object_info,
        compiled,
    )

    primary_seed_inputs = _find_primary_seed_inputs(compiled, bindings)
    seed_used: int | None = None
    if primary_seed_inputs is not None:
        if random_seed:
            seed_used = random_seed_value if random_seed_value is not None else secrets.randbelow(2**48 - 1) + 1
            primary_seed_inputs["seed"] = seed_used
        else:
            raw_seed = primary_seed_inputs.get("seed")
            if type(raw_seed) is int:
                seed_used = raw_seed
    result_prompt = deepcopy(compiled)
    if normalize:
        result_prompt = normalize_production_prompt(result_prompt, object_info=object_info)
    return result_prompt, seed_used

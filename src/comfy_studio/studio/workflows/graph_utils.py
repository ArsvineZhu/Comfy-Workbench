"""LiteGraph v2 link, subgraph widget, node iteration, and binding-map helpers."""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence

from comfy_studio.studio.types import JsonObject, LinkEndpoint, is_json_dict, is_object_list, is_object_tuple

_SUBGRAPH_WIDGET_TYPES = frozenset({"INT", "FLOAT", "BOOLEAN", "STRING", "COMBO"})


def extract_subgraphs(workflow: Mapping[str, object]) -> dict[str, JsonObject]:
    """Return `{subgraph_id: subgraph_dict}` from `workflow.definitions.subgraphs`."""
    subgraphs: dict[str, JsonObject] = {}
    definitions = workflow.get("definitions")
    raw_subgraphs = definitions.get("subgraphs") if is_json_dict(definitions) else None
    if is_object_list(raw_subgraphs):
        for sg in raw_subgraphs:
            if is_json_dict(sg) and isinstance(sg.get("id"), str):
                subgraphs[str(sg["id"])] = sg
    return subgraphs


def iter_workflow_nodes(workflow: Mapping[str, object]) -> Iterator[JsonObject]:
    """Yield every node dict in root `nodes` and `definitions.subgraphs[*].nodes`."""
    nodes = workflow.get("nodes")
    if is_object_list(nodes):
        for node in nodes:
            if is_json_dict(node):
                yield node
    definitions = workflow.get("definitions")
    subgraphs = definitions.get("subgraphs") if is_json_dict(definitions) else None
    if is_object_list(subgraphs):
        for subgraph in subgraphs:
            if not is_json_dict(subgraph):
                continue
            sg_nodes = subgraph.get("nodes")
            if is_object_list(sg_nodes):
                for node in sg_nodes:
                    if is_json_dict(node):
                        yield node


def trace_binding_map(workflow: Mapping[str, object]) -> dict[str, str]:
    """Return `{bindingKey: "<nodeLocatorId>:<inputName>"}` from `extra.prompt_ide.bindings`."""
    extra = workflow.get("extra")
    pid = extra.get("prompt_ide") if is_json_dict(extra) else None
    raw = pid.get("bindings") if is_json_dict(pid) else None
    if not is_json_dict(raw):
        return {}
    result: dict[str, str] = {}
    for key, spec in raw.items():
        if not is_json_dict(spec):
            continue
        locator = spec.get("nodeLocatorId")
        input_name = spec.get("inputName")
        if isinstance(locator, str | int) and not isinstance(locator, bool) and isinstance(input_name, str):
            result[key] = f"{locator}:{input_name}"
    return result


def as_node_id(value: object) -> str | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, str | int):
        return str(value)
    return None


def parse_links(raw_links: object) -> dict[int, tuple[str, int, str, int]]:
    """Map `link_id -> (origin_id_str, origin_slot, target_id_str, target_slot)`."""
    links: dict[int, tuple[str, int, str, int]] = {}
    if not is_object_list(raw_links):
        return links
    for item in raw_links:
        if is_object_list(item) and len(item) >= 5:
            lid, oid, oslot, tid, tslot = item[0], item[1], item[2], item[3], item[4]
        elif is_json_dict(item):
            lid = item.get("id")
            oid = item.get("origin_id")
            oslot = item.get("origin_slot")
            tid = item.get("target_id")
            tslot = item.get("target_slot")
        else:
            continue
        o_str = as_node_id(oid)
        t_str = as_node_id(tid)
        if type(lid) is int and o_str is not None and type(oslot) is int and t_str is not None and type(tslot) is int:
            links[lid] = (o_str, oslot, t_str, tslot)
    return links


def subgraph_widget_names(sg: Mapping[str, object], outer_node: Mapping[str, object]) -> list[str]:
    outer_inputs: dict[str, JsonObject] = {}
    raw_outer = outer_node.get("inputs")
    if is_object_list(raw_outer):
        for inp in raw_outer:
            if is_json_dict(inp):
                in_name = inp.get("name")
                if isinstance(in_name, str):
                    outer_inputs[in_name] = inp

    names: list[str] = []
    sg_inputs = sg.get("inputs")
    if not is_object_list(sg_inputs):
        return names
    for sg_in in sg_inputs:
        if not is_json_dict(sg_in):
            continue
        name = sg_in.get("name")
        if not isinstance(name, str):
            continue
        if name in outer_inputs:
            if outer_inputs[name].get("widget") is not None:
                names.append(name)
        elif sg_in.get("type") in _SUBGRAPH_WIDGET_TYPES:
            names.append(name)
    return names


def extract_widget_dict(
    node: Mapping[str, object],
    slot_names: Sequence[str | None],
) -> JsonObject:
    raw_wv = node.get("widgets_values")
    if is_json_dict(raw_wv):
        allowed = {s for s in slot_names if s is not None}
        return {k: v for k, v in raw_wv.items() if not allowed or k in allowed}
    if not is_object_list(raw_wv):
        return {}
    result: JsonObject = {}
    for index, value in enumerate(raw_wv):
        if index >= len(slot_names):
            break
        slot_name = slot_names[index]
        if slot_name is not None:
            result[slot_name] = value
    return result


def as_endpoint(value: object) -> LinkEndpoint | None:
    if not is_object_tuple(value) or len(value) != 2:
        return None
    src, slot = value[0], value[1]
    if isinstance(src, str) and type(slot) is int:
        return src, slot
    return None

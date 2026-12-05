from __future__ import annotations

import logging
from collections.abc import Iterator, Mapping

from ._types import HookServerProtocol, JsonObject, PromptNodeMap, is_json_dict, is_object_list
from .workflow_modes import WorkflowModeError, normalize_production_prompt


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


def register_prompt_hooks(server: HookServerProtocol) -> None:
    server.add_on_prompt_handler(on_prompt)


def _sanitize_png_workflow(workflow: JsonObject) -> None:
    for node in iter_workflow_nodes(workflow):
        if node.get("type") != "PromptIDE":
            continue
        node["widgets_values"] = ["", ""]
        if is_json_dict(node.get("widgets_values_named")):
            node["widgets_values_named"] = {"positive": "", "negative": ""}


def on_prompt(request: JsonObject) -> JsonObject:
    raw_prompt = request.get("prompt")
    if not is_json_dict(raw_prompt):
        return request
    prompt: PromptNodeMap = {}
    for node_id, node in raw_prompt.items():
        if not is_json_dict(node):
            return request
        prompt[node_id] = node

    extra = request.get("extra_data")
    png = extra.get("extra_pnginfo") if is_json_dict(extra) else None
    workflow = png.get("workflow") if is_json_dict(png) else None
    if is_json_dict(workflow):
        _sanitize_png_workflow(workflow)

    raw_targets = request.get("partial_execution_targets")
    targets = [t for t in raw_targets if isinstance(t, str)] if is_object_list(raw_targets) else None
    try:
        request["prompt"] = normalize_production_prompt(prompt, targets)
    except WorkflowModeError as error:
        logging.getLogger(__name__).warning("Prompt IDE modes: %s", error)
    return request

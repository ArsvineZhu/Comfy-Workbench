from __future__ import annotations

import logging

from .._types import HookServerProtocol, JsonObject, PromptNodeMap, is_json_dict, is_object_list
from ..workflow_modes import WorkflowModeError, normalize_production_prompt


def register_prompt_hooks(server: HookServerProtocol) -> None:
    server.add_on_prompt_handler(on_prompt)


def _scrub_prompt_nodes(nodes: object) -> None:
    if not is_object_list(nodes):
        return
    for node in nodes:
        if not is_json_dict(node) or node.get("type") != "PromptIDE":
            continue
        node["widgets_values"] = ["", ""]
        if is_json_dict(node.get("widgets_values_named")):
            node["widgets_values_named"] = {"positive": "", "negative": ""}


def _sanitize_png_workflow(workflow: JsonObject) -> None:
    _scrub_prompt_nodes(workflow.get("nodes"))
    definitions = workflow.get("definitions")
    subgraphs = definitions.get("subgraphs") if is_json_dict(definitions) else None
    if is_object_list(subgraphs):
        for subgraph in subgraphs:
            if is_json_dict(subgraph):
                _scrub_prompt_nodes(subgraph.get("nodes"))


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
    metadata = workflow.get("extra") if is_json_dict(workflow) else None
    extension = metadata.get("prompt_ide") if is_json_dict(metadata) else None
    run = extension.get("run") if is_json_dict(extension) else None
    if is_json_dict(run):
        submission_id = run.get("submissionId")
        if is_json_dict(png) and isinstance(submission_id, str):
            correlation: JsonObject = {"submissionId": submission_id}
            created_at = run.get("createdAt")
            if isinstance(created_at, str):
                correlation["createdAt"] = created_at
            png["prompt_ide"] = correlation
        run.pop("documents", None)
    if is_json_dict(workflow):
        _sanitize_png_workflow(workflow)

    raw_targets = request.get("partial_execution_targets")
    targets = [t for t in raw_targets if isinstance(t, str)] if is_object_list(raw_targets) else None
    try:
        request["prompt"] = normalize_production_prompt(prompt, targets)
    except WorkflowModeError as error:
        # The remaining Modes node rejects invalid output paths in ComfyUI's normal validation.
        logging.getLogger(__name__).warning("Prompt IDE modes: %s", error)
    return request

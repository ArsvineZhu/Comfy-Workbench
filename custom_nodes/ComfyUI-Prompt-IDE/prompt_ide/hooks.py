from __future__ import annotations

import logging
from collections.abc import Iterator, Mapping

from ._types import HookServerProtocol, JsonObject, PromptNodeMap, is_json_dict, is_object_list
from .workflow_modes import WorkflowModeError, normalize_production_prompt


def iter_workflow_nodes(workflow: Mapping[str, object]) -> Iterator[JsonObject]:
    if is_object_list(nodes := workflow.get("nodes")):
        for n in nodes:
            if is_json_dict(n):
                yield n
    defs = workflow.get("definitions")
    if is_json_dict(defs) and is_object_list(sgs := defs.get("subgraphs")):
        for sg in sgs:
            if is_json_dict(sg) and is_object_list(sgn := sg.get("nodes")):
                for n in sgn:
                    if is_json_dict(n):
                        yield n


def register_prompt_hooks(server: HookServerProtocol) -> None:
    server.add_on_prompt_handler(on_prompt)


def on_prompt(request: JsonObject) -> JsonObject:
    if not is_json_dict(raw_prompt := request.get("prompt")):
        return request
    prompt: PromptNodeMap = {}
    for nid, node in raw_prompt.items():
        if not is_json_dict(node):
            return request
        prompt[nid] = node
    extra = request.get("extra_data")
    png = extra.get("extra_pnginfo") if is_json_dict(extra) else None
    if is_json_dict(png) and is_json_dict(wf := png.get("workflow")):
        for n in iter_workflow_nodes(wf):
            if n.get("type") == "PromptIDE":
                n["widgets_values"] = ["", ""]
                if is_json_dict(n.get("widgets_values_named")):
                    n["widgets_values_named"] = {"positive": "", "negative": ""}
    targets = (
        [t for t in rt if isinstance(t, str)]
        if is_object_list(rt := request.get("partial_execution_targets"))
        else None
    )
    try:
        request["prompt"] = normalize_production_prompt(prompt, targets)
    except WorkflowModeError as err:
        logging.getLogger(__name__).warning("Prompt IDE modes: %s", err)
    return request

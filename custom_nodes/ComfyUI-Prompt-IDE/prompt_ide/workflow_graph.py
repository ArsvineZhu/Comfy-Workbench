"""Helpers for traversing serialized ComfyUI workflow graphs including subgraphs."""

from __future__ import annotations

from collections.abc import Iterator, Mapping

from ._types import JsonObject, is_json_dict, is_object_list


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

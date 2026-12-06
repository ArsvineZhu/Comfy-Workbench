"""Output roles declared by bundled workflows and keyed by execution node ID."""

from functools import cache

from comfy_studio.studio.types import StudioApiError, is_json_dict

from .catalog import load_workflow_json, workflow_search_dirs

_WORKFLOW_STAGES = frozenset({"pose", "base", "wash", "refined", "final"})


@cache
def _bundled_stages() -> dict[str, dict[str, str]]:
    by_workflow: dict[str, dict[str, str]] = {}
    for directory in workflow_search_dirs():
        for path in directory.glob("*.json"):
            try:
                workflow = load_workflow_json(path.name)
            except StudioApiError:
                continue
            extra = workflow.get("extra")
            prompt_ide = extra.get("prompt_ide") if is_json_dict(extra) else None
            stages = prompt_ide.get("outputStages") if is_json_dict(prompt_ide) else None
            if not is_json_dict(stages):
                continue
            by_node = {
                node_id: stage
                for node_id, stage in stages.items()
                if isinstance(stage, str) and stage in _WORKFLOW_STAGES
            }
            for key in (path.name, path.stem, workflow.get("id")):
                if isinstance(key, str):
                    by_workflow[key] = by_node
    return by_workflow


def output_stage(workflow_id: str, node_id: str, image_type: str) -> str:
    stage = _bundled_stages().get(workflow_id, {}).get(node_id)
    if stage in {"pose", "wash", "refined"} and image_type == "temp":
        return stage
    if image_type == "output":
        return stage if stage in {"base", "final"} else "saved"
    return "preview"

import logging

from ..workflow_modes import WorkflowModeError, normalize_production_prompt


def register_prompt_hooks(server) -> None:
    server.add_on_prompt_handler(on_prompt)


def on_prompt(request: dict) -> dict:
    prompt = request.get("prompt")
    if not isinstance(prompt, dict):
        return request

    extra = request.get("extra_data")
    png = extra.get("extra_pnginfo") if isinstance(extra, dict) else None
    workflow = png.get("workflow") if isinstance(png, dict) else None
    metadata = workflow.get("extra") if isinstance(workflow, dict) else None
    extension = metadata.get("prompt_ide") if isinstance(metadata, dict) else None
    run = extension.get("run") if isinstance(extension, dict) else None
    if isinstance(run, dict) and isinstance(run.get("submissionId"), str):
        png["prompt_ide"] = run

    try:
        request["prompt"] = normalize_production_prompt(prompt, request.get("partial_execution_targets"))
    except WorkflowModeError as error:
        # The remaining Modes node rejects invalid output paths in ComfyUI's normal validation.
        logging.getLogger(__name__).warning("Prompt IDE modes: %s", error)
    return request

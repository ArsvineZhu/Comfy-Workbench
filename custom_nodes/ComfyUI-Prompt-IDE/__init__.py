from __future__ import annotations

import importlib
from typing import cast

from .prompt_ide._types import HookServerProtocol
from .prompt_ide.grading_nodes import PromptIDESkinLightingGrade
from .prompt_ide.hooks import register_prompt_hooks
from .prompt_ide.lora_nodes import PromptIDELoraBlockWeight
from .prompt_ide.style_nodes import PromptIDEStyleRefSanitize
from .prompt_ide.workflow_nodes import (
    PromptIDE,
    PromptIDEImageDesaturate,
    PromptIDEImagePlacement,
    PromptIDEWorkflowModes,
)

NODE_CLASS_MAPPINGS = {
    "PromptIDE": PromptIDE,
    "PromptIDEWorkflowModes": PromptIDEWorkflowModes,
    "PromptIDEImagePlacement": PromptIDEImagePlacement,
    "PromptIDEImageDesaturate": PromptIDEImageDesaturate,
    "PromptIDELoraBlockWeight": PromptIDELoraBlockWeight,
    "PromptIDESkinLightingGrade": PromptIDESkinLightingGrade,
    "PromptIDEStyleRefSanitize": PromptIDEStyleRefSanitize,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "PromptIDE": "Prompt IDE",
    "PromptIDEWorkflowModes": "生成模式",
    "PromptIDEImagePlacement": "骨骼平移",
    "PromptIDEImageDesaturate": "图像去色",
    "PromptIDELoraBlockWeight": "分层 LoRA 加载",
    "PromptIDESkinLightingGrade": "肌肤光色对齐",
    "PromptIDEStyleRefSanitize": "参考图去串色",
}


def _resolve_prompt_server() -> HookServerProtocol:
    server_mod = importlib.import_module("server")
    prompt_server: object = getattr(server_mod, "PromptServer", None)
    instance: object = getattr(prompt_server, "instance", None)
    if instance is None or not callable(getattr(instance, "add_on_prompt_handler", None)):
        raise RuntimeError("ComfyUI PromptServer.instance is unavailable")
    return cast(HookServerProtocol, instance)


register_prompt_hooks(_resolve_prompt_server())

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]

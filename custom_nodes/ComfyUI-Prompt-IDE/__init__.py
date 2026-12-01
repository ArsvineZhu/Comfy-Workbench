from server import PromptServer

from .prompt_ide.ax.routes import register_ax_routes
from .prompt_ide.grading_nodes import PromptIDESkinLightingGrade
from .prompt_ide.history.hooks import register_prompt_hooks
from .prompt_ide.history.routes import register_history_routes
from .prompt_ide.integrations.routes import register_integration_routes
from .prompt_ide.library.routes import register_library_routes
from .prompt_ide.lora_nodes import PromptIDELoraBlockWeight
from .prompt_ide.node import PromptIDE
from .prompt_ide.storage import data_root
from .prompt_ide.style_nodes import PromptIDEStyleRefSanitize
from .prompt_ide.workflow_nodes import PromptIDEImageDesaturate, PromptIDEImagePlacement, PromptIDEWorkflowModes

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
WEB_DIRECTORY = "./web"

server = PromptServer.instance
register_prompt_hooks(server)
register_library_routes(server)
register_history_routes(server)
register_integration_routes(server, data_root)
register_ax_routes(server, data_root)

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]

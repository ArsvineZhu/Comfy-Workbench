from __future__ import annotations

from ._types import JsonObject


class PromptIDE:
    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, tuple[str, JsonObject]]]:
        return {
            "required": {
                name: ("STRING", {"default": "", "multiline": True, "dynamicPrompts": False})
                for name in ("positive", "negative")
            }
        }

    RETURN_TYPES = ("STRING", "STRING")
    RETURN_NAMES = ("positive", "negative")
    FUNCTION = "emit"
    CATEGORY = "Prompt IDE"

    def emit(self, positive: str, negative: str) -> tuple[str, str]:
        return positive, negative

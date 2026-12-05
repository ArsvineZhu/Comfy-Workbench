from __future__ import annotations

import importlib
from dataclasses import fields

import torch

from ._types import InputSpec, JsonObject
from .color import REC709_LUMA_WEIGHTS, attach_alpha, linear_to_srgb, srgb_to_linear, validate_image_batch
from .workflow_modes import ModeValues, compute_modes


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


class PromptIDEWorkflowModes:
    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "source": (["scene", "empty"], {"default": "scene", "tooltip": "scene 使用场景图，empty 从空画布生成"}),
                "pose_source": (
                    ["estimated", "drawn"],
                    {"default": "estimated", "tooltip": "estimated 自动提取，drawn 使用手画骨骼"},
                ),
                "controlnet_enabled": ("BOOLEAN", {"default": True}),
                "ipadapter_enabled": ("BOOLEAN", {"default": True}),
                "mask_erase_enabled": ("BOOLEAN", {"default": True}),
                "wash_enabled": ("BOOLEAN", {"default": True}),
                "upscale_enabled": ("BOOLEAN", {"default": True}),
                "face_enabled": ("BOOLEAN", {"default": True}),
                "img2img_denoise": ("FLOAT", {"default": 0.75, "min": 0.0, "max": 1.0, "step": 0.01}),
                "controlnet_strength": ("FLOAT", {"forceInput": True}),
                "ipadapter_strength": ("FLOAT", {"forceInput": True}),
                "lower_erase_ratio": ("FLOAT", {"forceInput": True}),
            }
        }

    RETURN_TYPES = ("BOOLEAN",) * 9 + ("FLOAT",)
    RETURN_NAMES = tuple(slot.name for slot in fields(ModeValues))
    FUNCTION = "emit"
    CATEGORY = "Prompt IDE"

    @classmethod
    def VALIDATE_INPUTS(cls) -> str:
        return "WORKFLOW_MODES_UNCOMPILED: 生成模式尚未完成编译，请检查模式值及选择端连接"

    def emit(self, **inputs: object) -> tuple[bool | float, ...]:
        return compute_modes(inputs).outputs()


class PromptIDEImagePlacement:
    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "background": ("IMAGE",),
                "image": ("IMAGE",),
                "x": ("INT", {"default": 0, "min": -0xFFFFFFFF, "max": 0xFFFFFFFF}),
                "y": ("INT", {"default": 0, "min": -0xFFFFFFFF, "max": 0xFFFFFFFF}),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "place"
    CATEGORY = "Prompt IDE"

    def place(self, background: torch.Tensor, image: torch.Tensor, x: int, y: int) -> tuple[torch.Tensor]:
        comfy_utils = importlib.import_module("comfy.utils")

        if background.ndim != 4 or image.ndim != 4:
            raise ValueError("背景和骨骼图都必须使用 B×H×W×C 的 IMAGE 格式")
        batch, dst_h, dst_w, channels = background.shape
        src_batch, src_h, src_w, src_channels = image.shape
        if src_channels != channels:
            raise ValueError(f"背景有 {channels} 个通道，骨骼图有 {src_channels} 个通道")
        if not batch or not src_batch:
            raise ValueError("背景和骨骼图批次都必须至少包含一张图片")

        dx0, dy0 = max(x, 0), max(y, 0)
        dx1, dy1 = min(x + src_w, dst_w), min(y + src_h, dst_h)
        result = background.clone()
        if dx1 > dx0 and dy1 > dy0:
            repeat_fn: object = getattr(comfy_utils, "repeat_to_batch_size", None)
            if not callable(repeat_fn):
                raise RuntimeError("comfy.utils.repeat_to_batch_size is unavailable")
            repeated = repeat_fn(image, batch)
            if not isinstance(repeated, torch.Tensor):
                raise TypeError("repeat_to_batch_size must return a Tensor")
            aligned = repeated.to(device=background.device, dtype=background.dtype)
            sx0, sy0 = dx0 - x, dy0 - y
            result[:, dy0:dy1, dx0:dx1, :] = aligned[:, sy0 : sy0 + dy1 - dy0, sx0 : sx0 + dx1 - dx0, :]
        return (result,)


class PromptIDEImageDesaturate:
    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "image": ("IMAGE",),
                "saturation": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 2.0,
                        "step": 0.01,
                        "tooltip": "0.0 为纯灰度（在线性 sRGB 计算相对亮度 Y，保持明暗不变），1.0 为原图饱和度",
                    },
                ),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    FUNCTION = "desaturate"
    CATEGORY = "Prompt IDE"

    def desaturate(self, image: torch.Tensor, saturation: float) -> tuple[torch.Tensor]:
        validate_image_batch(image)
        rgb = image[..., :3]
        factor = float(saturation)
        if factor == 1.0:
            adjusted = rgb.clamp(0.0, 1.0)
        else:
            linear = srgb_to_linear(rgb)
            wr, wg, wb = REC709_LUMA_WEIGHTS
            luma = linear[..., 0:1] * wr + linear[..., 1:2] * wg + linear[..., 2:3] * wb
            gray_linear = luma.expand_as(linear)
            mixed_linear = gray_linear if factor == 0.0 else torch.lerp(gray_linear, linear, factor)
            adjusted = linear_to_srgb(mixed_linear).clamp(0.0, 1.0)
        return (attach_alpha(adjusted, image),)

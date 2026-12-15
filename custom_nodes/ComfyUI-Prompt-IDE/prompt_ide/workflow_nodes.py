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
                n: ("STRING", {"default": "", "multiline": True, "dynamicPrompts": False})
                for n in ("positive", "negative")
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
        flags = (
            "controlnet_enabled",
            "ipadapter_enabled",
            "mask_erase_enabled",
            "wash_enabled",
            "upscale_enabled",
            "face_enabled",
        )
        forced = ("controlnet_strength", "ipadapter_strength", "lower_erase_ratio")
        return {
            "required": {
                "source": (["scene", "empty"], {"default": "scene", "tooltip": "scene 使用场景图，empty 从空画布生成"}),
                "pose_source": (["estimated", "drawn"], {"default": "estimated", "tooltip": "骨骼来源"}),
                **{k: ("BOOLEAN", {"default": True}) for k in flags},
                "img2img_denoise": ("FLOAT", {"default": 0.75, "min": 0.0, "max": 1.0, "step": 0.01}),
                **{k: ("FLOAT", {"forceInput": True}) for k in forced},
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
        bound: InputSpec = ("INT", {"default": 0, "min": -0xFFFFFFFF, "max": 0xFFFFFFFF})
        return {"required": {"background": ("IMAGE",), "image": ("IMAGE",), "x": bound, "y": bound}}

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "place"
    CATEGORY = "Prompt IDE"

    def place(self, background: torch.Tensor, image: torch.Tensor, x: int, y: int) -> tuple[torch.Tensor]:
        if background.ndim != 4 or image.ndim != 4:
            raise ValueError("背景和骨骼图都必须使用 B×H×W×C 的 IMAGE 格式")
        batch, dst_h, dst_w, ch = background.shape
        src_b, src_h, src_w, src_ch = image.shape
        if src_ch != ch:
            raise ValueError(f"背景有 {ch} 个通道，骨骼图有 {src_ch} 个通道")
        if not batch or not src_b:
            raise ValueError("背景和骨骼图批次都必须至少包含一张图片")
        dx0 = max(x, 0)
        dy0 = max(y, 0)
        dx1 = min(x + src_w, dst_w)
        dy1 = min(y + src_h, dst_h)
        res = background.clone()
        if dx1 > dx0 and dy1 > dy0:
            if not callable(rep_fn := getattr(importlib.import_module("comfy.utils"), "repeat_to_batch_size", None)):
                raise RuntimeError("comfy.utils.repeat_to_batch_size is unavailable")
            if not isinstance(rep := rep_fn(image, batch), torch.Tensor):
                raise TypeError("repeat_to_batch_size must return a Tensor")
            sx0 = dx0 - x
            sy0 = dy0 - y
            res[:, dy0:dy1, dx0:dx1, :] = rep.to(device=background.device, dtype=background.dtype)[
                :, sy0 : sy0 + dy1 - dy0, sx0 : sx0 + dx1 - dx0, :
            ]
        return (res,)


class PromptIDEImageDesaturate:
    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "image": ("IMAGE",),
                "saturation": (
                    "FLOAT",
                    {"default": 0.0, "min": 0.0, "max": 2.0, "step": 0.01, "tooltip": "饱和度系数"},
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
            return (attach_alpha(rgb.clamp(0.0, 1.0), image),)
        lin = srgb_to_linear(rgb)
        wr, wg, wb = REC709_LUMA_WEIGHTS
        gray = (lin[..., 0:1] * wr + lin[..., 1:2] * wg + lin[..., 2:3] * wb).expand_as(lin)
        return (
            attach_alpha(
                linear_to_srgb(gray if factor == 0.0 else torch.lerp(gray, lin, factor)).clamp(0.0, 1.0), image
            ),
        )

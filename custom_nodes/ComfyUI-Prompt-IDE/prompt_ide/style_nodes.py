"""Style reference sanitization node and accent-suppression math."""

from __future__ import annotations

import torch

from ._types import InputSpec
from .color import (
    REC709_LUMA_WEIGHTS,
    attach_alpha,
    compress_chroma_to_linear_srgb,
    linear_rgb_to_lab,
    linear_to_srgb,
    smoothstep,
    srgb_to_linear,
    validate_image_batch,
)


def sanitize_style_reference_rgb(
    rgb_hwc: torch.Tensor,
    *,
    mode: str = "strip_accents",
    accent_suppress: float = 0.95,
    dark_chroma_cap: float = 0.35,
) -> torch.Tensor:
    """Tame vivid non-skin accent hues while preserving sunlit skin tones and ambient air."""
    if mode == "original":
        return rgb_hwc
    linear = srgb_to_linear(rgb_hwc.to(torch.float32))
    if mode == "grayscale":
        wr, wg, wb = REC709_LUMA_WEIGHTS
        lum = (wr * linear[..., 0] + wg * linear[..., 1] + wb * linear[..., 2]).clamp(0.0, 1.0)
        return linear_to_srgb(lum.unsqueeze(-1).expand_as(linear)).to(dtype=rgb_hwc.dtype)

    lab = linear_rgb_to_lab(linear)
    lightness, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    hue = torch.remainder(torch.rad2deg(torch.atan2(ch_b, ch_a)), 360.0)

    warm_keep = (
        smoothstep((hue - 8.0) / 10.0) * (1.0 - smoothstep((hue - 68.0) / 14.0)) * smoothstep((lightness - 42.0) / 16.0)
    )
    supp = max(0.0, min(1.0, float(accent_suppress)))
    cap = max(0.0, min(1.0, float(dark_chroma_cap)))
    dark_atten = cap + (1.0 - cap) * smoothstep((lightness - 46.0) / 16.0)
    warm_raw = chroma * dark_atten

    warm_knee = 18.0
    warm_headroom = max(1e-3, 8.0 + (1.0 - supp) * 24.0)
    warm_c = torch.where(
        warm_raw <= warm_knee,
        warm_raw,
        warm_knee + warm_headroom * torch.tanh((warm_raw - warm_knee) / warm_headroom),
    )

    c_cap = max(1e-3, 7.0 + (1.0 - supp) * 24.0)
    non_warm_c = c_cap * torch.tanh(chroma / c_cap)

    out_c = warm_keep * warm_c + (1.0 - warm_keep) * non_warm_c
    scale = torch.where(chroma > 1e-4, out_c / chroma.clamp(min=1e-4), torch.ones_like(chroma))
    out_lab = torch.stack((lightness, ch_a * scale, ch_b * scale), dim=-1)
    linear_out, _ = compress_chroma_to_linear_srgb(out_lab)
    return linear_to_srgb(linear_out).to(dtype=rgb_hwc.dtype)


class PromptIDEStyleRefSanitize:
    """Suppress vivid non-skin accent hues from style references while keeping sunlit skin tones and luminance."""

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "image": ("IMAGE",),
                "mode": (
                    ["strip_accents", "original", "grayscale"],
                    {
                        "default": "strip_accents",
                        "tooltip": "strip_accents 压制非肤色强调色；original 原图直通；grayscale 转线性灰度",
                    },
                ),
                "accent_suppress": (
                    "FLOAT",
                    {"default": 0.95, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "非肤色背景/衣饰色彩压制力度"},
                ),
                "dark_chroma_cap": (
                    "FLOAT",
                    {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "暗部暖色残余色度保留上限"},
                ),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    FUNCTION = "sanitize"
    CATEGORY = "Prompt IDE"

    def sanitize(
        self,
        image: torch.Tensor,
        mode: str = "strip_accents",
        accent_suppress: float = 0.95,
        dark_chroma_cap: float = 0.35,
    ) -> tuple[torch.Tensor]:
        if mode == "original":
            return (image,)
        validate_image_batch(image)
        frames = [
            attach_alpha(
                sanitize_style_reference_rgb(
                    image[idx, ..., :3],
                    mode=mode,
                    accent_suppress=accent_suppress,
                    dark_chroma_cap=dark_chroma_cap,
                ),
                image[idx],
            )
            for idx in range(image.shape[0])
        ]
        return (torch.stack(frames, dim=0),)

from __future__ import annotations

import torch

from . import color as c
from ._types import InputSpec


def sanitize_style_reference_rgb(
    rgb_hwc: torch.Tensor, *, mode: str = "strip_accents", accent_suppress: float = 0.95, dark_chroma_cap: float = 0.35
) -> torch.Tensor:
    if mode == "original":
        return rgb_hwc
    linear = c.srgb_to_linear(rgb_hwc.to(torch.float32))
    if mode == "grayscale":
        wr, wg, wb = c.REC709_LUMA_WEIGHTS
        lum = (wr * linear[..., 0] + wg * linear[..., 1] + wb * linear[..., 2]).clamp(0.0, 1.0)
        return c.linear_to_srgb(lum.unsqueeze(-1).expand_as(linear)).to(dtype=rgb_hwc.dtype)
    lab = c.linear_rgb_to_lab(linear)
    luma = lab[..., 0]
    ch_a = lab[..., 1]
    ch_b = lab[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    hue = torch.remainder(torch.rad2deg(torch.atan2(ch_b, ch_a)), 360.0)
    wk = (
        c.smoothstep((hue - 8.0) / 10.0)
        * (1.0 - c.smoothstep((hue - 68.0) / 14.0))
        * c.smoothstep((luma - 42.0) / 16.0)
    )
    supp = max(0.0, min(1.0, float(accent_suppress)))
    cap = max(0.0, min(1.0, float(dark_chroma_cap)))
    w_raw = chroma * (cap + (1.0 - cap) * c.smoothstep((luma - 46.0) / 16.0))
    wh = max(1e-3, 8.0 + (1.0 - supp) * 24.0)
    c_cap = max(1e-3, 7.0 + (1.0 - supp) * 24.0)
    warm_c = torch.where(w_raw <= 18.0, w_raw, 18.0 + wh * torch.tanh((w_raw - 18.0) / wh))
    out_c = wk * warm_c + (1.0 - wk) * (c_cap * torch.tanh(chroma / c_cap))
    scale = torch.where(chroma > 1e-4, out_c / chroma.clamp(min=1e-4), torch.ones_like(chroma))
    lin_out, _ = c.compress_chroma_to_linear_srgb(torch.stack((luma, ch_a * scale, ch_b * scale), dim=-1))
    return c.linear_to_srgb(lin_out).to(dtype=rgb_hwc.dtype)


class PromptIDEStyleRefSanitize:
    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "image": ("IMAGE",),
                "mode": (
                    ["strip_accents", "original", "grayscale"],
                    {"default": "strip_accents", "tooltip": "风格参考图色彩净化模式"},
                ),
                "accent_suppress": (
                    "FLOAT",
                    {"default": 0.95, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "非肤色色彩压制力度"},
                ),
                "dark_chroma_cap": (
                    "FLOAT",
                    {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "暗部暖色残余上限"},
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
        c.validate_image_batch(image)
        return (
            torch.stack(
                [
                    c.attach_alpha(
                        sanitize_style_reference_rgb(
                            image[i, ..., :3],
                            mode=mode,
                            accent_suppress=accent_suppress,
                            dark_chroma_cap=dark_chroma_cap,
                        ),
                        image[i],
                    )
                    for i in range(image.shape[0])
                ],
                dim=0,
            ),
        )

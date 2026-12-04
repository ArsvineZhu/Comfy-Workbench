"""Automatic anime skin SSS / shadow-tone grading and style-reference sanitization nodes."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

import torch
import torch.nn.functional as F

from ._types import InputSpec
from .color import (
    apply_filmic_tone_and_halation,
    attach_alpha,
    compress_chroma_to_linear_srgb,
    eval_pchip,
    gaussian_blur_2d,
    grey_closing_2d,
    linear_rgb_to_lab,
    linear_to_srgb,
    smoothstep,
    srgb_to_linear,
    validate_image_batch,
)
from .skin_parser import compute_auto_skin_mask


@dataclass(frozen=True)
class SkinGradeParams:
    """Typed parameter bundle for skin lighting and filmic finish grading."""

    strength: float = 0.75
    shadow_lift: float = 0.45
    shadow_warmth: float = 0.45
    shadow_chroma: float = 0.35
    sss_edge: float = 0.30
    protect_l: float = 15.0
    line_protect: float = 0.85
    parser_backend: str = "auto"
    reference_match: float = 0.0
    tone_preset: str = "corpus_sunlit"
    sun_halation: float = 0.35
    shadow_floor: float = 0.30
    highlight_rolloff: float = 0.25


def compute_line_protection_mask(lightness: torch.Tensor, protect_l: float, line_protect: float) -> torch.Tensor:
    """Protect `[0, protect_l]` near-black values plus thin dark outlines via black-hat closing."""
    l_2d = lightness.unsqueeze(0).unsqueeze(0)
    close3 = grey_closing_2d(l_2d, 3)
    close5 = grey_closing_2d(l_2d, 5)
    ridge = torch.maximum(close3 - l_2d, 0.8 * (close5 - l_2d)).clamp(min=0.0)
    darkness = 1.0 - smoothstep((l_2d - 35.0) / 25.0)
    line_score = ((ridge / 14.0) * darkness * max(0.0, min(1.0, float(line_protect)))).clamp(0.0, 1.0)
    core = (line_score > 0.55).to(dtype=lightness.dtype)
    fringe = (F.max_pool2d(F.pad(core, (1, 1, 1, 1), mode="replicate"), kernel_size=3, stride=1) > 0.0) & (
        ridge > 2.5
    )
    line_mask = torch.where(
        fringe,
        torch.maximum(line_score, torch.full_like(line_score, 0.75 * line_protect)),
        line_score,
    )
    near_black = (l_2d <= float(protect_l)).to(dtype=lightness.dtype)
    return torch.maximum(near_black, line_mask).squeeze(0).squeeze(0).clamp(0.0, 1.0)


def _enforce_monotone_knots(knots_x: Sequence[float], raw_y: Sequence[float], min_step: float = 0.25) -> list[float]:
    ys = list(raw_y)
    # Endpoints 0.0 and protect_l remain exact identity anchors; constrain interior knots below L*=100.
    for idx in range(2, len(ys) - 1):
        floor_y = ys[idx - 1] + min_step
        ceil_y = knots_x[-1] - (len(ys) - 1 - idx) * min_step
        ys[idx] = max(floor_y, min(ys[idx], ceil_y))
    return ys


def _parametric_grade_lch(
    lightness: torch.Tensor,
    chroma: torch.Tensor,
    hue_deg: torch.Tensor,
    skin_alpha: torch.Tensor,
    params: SkinGradeParams,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    protect_l = float(params.protect_l)
    span = max(8.0, 82.0 - protect_l)
    interior_x = [protect_l + span * frac for frac in (0.18, 0.36, 0.56, 0.78)]
    knots_x = [0.0, protect_l, *interior_x, 82.0, 100.0]

    raw_y = [0.0, protect_l]
    for lx in interior_x:
        u = max(0.0, min(1.0, (lx - protect_l) / span))
        bell = 4.0 * u * math.pow(1.0 - u, 1.45)
        raw_y.append(min(81.5, lx + float(params.shadow_lift) * 24.0 * bell))
    raw_y.extend([82.0, 100.0])
    knots_y = _enforce_monotone_knots(knots_x, raw_y)

    luma_target = torch.where(
        (lightness <= protect_l) | (lightness >= 82.0),
        lightness,
        eval_pchip(knots_x, knots_y, lightness),
    )

    shadow_band = smoothstep((lightness - protect_l) / 14.0) * (1.0 - smoothstep((lightness - 76.0) / 18.0))
    color_conf = smoothstep((chroma - 2.0) / 6.0)

    if params.tone_preset == "coral_sss":
        target_hue: float | torch.Tensor = 34.5
        edge_hue_shift = -4.5
    else:
        target_hue = 38.5 + 4.5 * smoothstep((lightness - 55.0) / 14.0)
        edge_hue_shift = 2.5

    shortest_to_target = ((target_hue - hue_deg + 180.0) % 360.0) - 180.0
    shadow_warmth = float(params.shadow_warmth)
    warm_delta = (
        shadow_warmth * shadow_band * shortest_to_target.clamp(-32.0, 12.0)
        if shadow_warmth >= 0.0
        else shadow_warmth * shadow_band * 18.0
    )
    chroma_gain = torch.exp(float(params.shadow_chroma) * 0.58 * shadow_band * color_conf)

    luma_new = luma_target
    chroma_new = chroma * chroma_gain
    hue_new = hue_deg + warm_delta * color_conf

    sss_edge = float(params.sss_edge)
    if sss_edge > 0.0:
        lit = smoothstep((lightness - 86.0) / 6.0)
        glow_raw = gaussian_blur_2d((lit * (skin_alpha > 0.25).to(lightness.dtype)).unsqueeze(0).unsqueeze(0), sigma=5.0)
        edge_band = (glow_raw.squeeze(0).squeeze(0) * (1.0 - lit) * smoothstep((lightness - 42.0) / 18.0) * 3.5).clamp(
            0.0, 1.0
        )
        luma_new = torch.where(
            lightness <= protect_l,
            luma_new,
            (luma_new + 3.5 * sss_edge * edge_band).clamp(protect_l, 99.5),
        )
        chroma_new = chroma_new * torch.exp(0.28 * sss_edge * edge_band * smoothstep((chroma - 2.0) / 4.0))
        hue_new = hue_new + edge_hue_shift * sss_edge * edge_band * smoothstep((chroma - 2.0) / 4.0)

    return luma_new, chroma_new, hue_new


def _reference_anchors(
    src_lab: torch.Tensor,
    src_mask: torch.Tensor,
    ref_lab: torch.Tensor,
    ref_mask: torch.Tensor,
    protect_l: float,
) -> tuple[list[float], list[float], list[float], list[float]] | None:
    src_sel = (src_mask > 0.35) & (src_lab[..., 0] > protect_l + 2.0)
    ref_sel = (ref_mask > 0.35) & (ref_lab[..., 0] > protect_l + 2.0)
    ref_cnt = int(ref_sel.sum().item())
    if int(src_sel.sum().item()) < 128 or ref_cnt < 128 or (ref_cnt / max(1, ref_mask.numel())) < 0.03:
        return None

    s_luma, s_a, s_b = src_lab[..., 0][src_sel], src_lab[..., 1][src_sel], src_lab[..., 2][src_sel]
    r_luma, r_a, r_b = ref_lab[..., 0][ref_sel], ref_lab[..., 1][ref_sel], ref_lab[..., 2][ref_sel]
    if float(torch.median(r_luma).item()) < 65.0:
        return None

    q_bounds = [0.0, 0.20, 0.40, 0.62, 0.84, 1.0]
    q_mids = torch.tensor([0.10, 0.30, 0.51, 0.73, 0.92], dtype=torch.float64, device=src_lab.device)
    s_qs = [float(val.item()) for val in torch.quantile(s_luma.to(torch.float64), q_mids)]
    r_qs = [float(val.item()) for val in torch.quantile(r_luma.to(torch.float64), q_mids)]
    s_edges = torch.quantile(s_luma.to(torch.float64), torch.tensor(q_bounds, dtype=torch.float64, device=src_lab.device))
    r_edges = torch.quantile(r_luma.to(torch.float64), torch.tensor(q_bounds, dtype=torch.float64, device=ref_lab.device))

    sx: list[float] = []
    ry: list[float] = []
    cgains: list[float] = []
    dhues: list[float] = []
    for i in range(5):
        sm = (s_luma >= s_edges[i]) & (s_luma <= s_edges[i + 1])
        rm = (r_luma >= r_edges[i]) & (r_luma <= r_edges[i + 1])
        if int(sm.sum().item()) < 8 or int(rm.sum().item()) < 8:
            continue
        sl_m = s_qs[i]
        rl_m = max(r_qs[i], min(sl_m, 66.0))
        if sx and sl_m <= sx[-1] + 0.5:
            continue
        sma, smb = float(s_a[sm].mean().item()), float(s_b[sm].mean().item())
        rma, rmb = float(r_a[rm].mean().item()), float(r_b[rm].mean().item())
        sc, rc = math.hypot(sma, smb), math.hypot(rma, rmb)
        if sc < 1e-3:
            continue
        sh = math.degrees(math.atan2(smb, sma)) % 360.0
        rh = math.degrees(math.atan2(rmb, rma)) % 360.0
        dh = ((rh - sh + 180.0) % 360.0) - 180.0 if (sc >= 8.0 and rc >= 2.0) else 0.0
        sx.append(sl_m)
        ry.append(rl_m)
        cgains.append(max(-0.8, min(0.9, math.log(max(rc, 1e-3) / sc))))
        dhues.append(max(-45.0, min(45.0, dh)))

    if len(sx) < 2 or sx[0] <= protect_l + 0.25 or sx[-1] >= 99.5:
        return None
    kx = [0.0, float(protect_l), *sx, 100.0]
    ky = _enforce_monotone_knots(kx, [0.0, float(protect_l), *ry, 100.0])
    return kx, ky, [0.0, 0.0, *cgains, 0.0], [0.0, 0.0, *dhues, 0.0]


def grade_skin_rgb(
    rgb_hwc: torch.Tensor,
    *,
    params: SkinGradeParams | None = None,
    reference_hwc: torch.Tensor | None = None,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Grade one `(H, W, 3)` sRGB `[0, 1]` frame inside automatically isolated skin regions plus optical filmic finish."""
    cfg = params or SkinGradeParams()
    s = max(0.0, min(1.0, float(cfg.strength)))
    if s == 0.0:
        zeros = torch.zeros(rgb_hwc.shape[:2], dtype=torch.float32, device=rgb_hwc.device)
        return rgb_hwc, zeros

    protect_l = float(cfg.protect_l)
    linear_orig = srgb_to_linear(rgb_hwc.to(torch.float32))
    lab = linear_rgb_to_lab(linear_orig)
    lightness, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    hue_deg = torch.remainder(torch.rad2deg(torch.atan2(ch_b, ch_a)), 360.0)

    skin_mask = compute_auto_skin_mask(rgb_hwc, lab, parser_backend=cfg.parser_backend)
    line_mask = compute_line_protection_mask(lightness, protect_l=protect_l, line_protect=cfg.line_protect)
    alpha = (skin_mask * (1.0 - line_mask) * s).clamp(0.0, 1.0)
    active = (alpha > 1e-4) & (lightness > protect_l)

    blended_linear = linear_orig
    if bool(torch.any(active)):
        p_luma, p_chroma, p_hue = _parametric_grade_lch(lightness, chroma, hue_deg, skin_mask, cfg)

        ref_blend = max(0.0, min(1.0, float(cfg.reference_match)))
        if reference_hwc is not None and ref_blend > 0.0:
            ref_rgb = reference_hwc.to(device=rgb_hwc.device, dtype=torch.float32)
            ref_lab = linear_rgb_to_lab(srgb_to_linear(ref_rgb))
            ref_mask = compute_auto_skin_mask(ref_rgb, ref_lab, parser_backend=cfg.parser_backend)
            anchors = _reference_anchors(lab, skin_mask, ref_lab, ref_mask, protect_l)
            if anchors is not None:
                kx, ky, kgain, kdh = anchors
                ref_luma = torch.where(lightness <= protect_l, lightness, eval_pchip(kx, ky, lightness))
                conf = smoothstep((chroma - 2.0) / 6.0)
                ref_chroma = chroma * torch.exp(conf * eval_pchip(kx, kgain, lightness))
                ref_hue = hue_deg + conf * eval_pchip(kx, kdh, lightness)
                p_luma = p_luma * (1.0 - ref_blend) + ref_luma * ref_blend
                p_chroma = p_chroma * (1.0 - ref_blend) + ref_chroma * ref_blend
                diff_h = ((ref_hue - p_hue + 180.0) % 360.0) - 180.0
                p_hue = p_hue + ref_blend * diff_h

        h_rad = torch.deg2rad(p_hue)
        graded_lab = torch.stack((p_luma, p_chroma * torch.cos(h_rad), p_chroma * torch.sin(h_rad)), dim=-1)
        linear_graded, _ = compress_chroma_to_linear_srgb(graded_lab)
        mix = alpha.unsqueeze(-1)
        blended_linear = linear_orig * (1.0 - mix) + linear_graded * mix

    blended_linear = apply_filmic_tone_and_halation(
        blended_linear,
        skin_mask,
        line_mask,
        strength=s,
        shadow_floor=cfg.shadow_floor,
        highlight_rolloff=cfg.highlight_rolloff,
        sun_halation=cfg.sun_halation,
    )
    out_rgb = linear_to_srgb(blended_linear).to(dtype=rgb_hwc.dtype)
    return out_rgb, (skin_mask * (1.0 - line_mask)).clamp(0.0, 1.0)


class PromptIDESkinLightingGrade:
    """Automatic semantic skin segmentation + black-protected CIE LCh / SSS / halation grading node."""

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "image": ("IMAGE",),
                "enabled": ("BOOLEAN", {"default": False, "tooltip": "开启肌肤光色与次表面散射校正"}),
                "strength": ("FLOAT", {"default": 0.75, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "整体校色混合强度"}),
                "shadow_lift": ("FLOAT", {"default": 0.45, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "提亮肤色暗部（消除偏暗死灰）"}),
                "shadow_warmth": ("FLOAT", {"default": 0.45, "min": -1.0, "max": 1.0, "step": 0.01, "tooltip": "向肤色阴影注入桃粉暖红散射"}),
                "shadow_chroma": ("FLOAT", {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "提升肤色阴影色彩饱和与通透度"}),
                "sss_edge": ("FLOAT", {"default": 0.30, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "明暗交界次表面散射红润边缘"}),
                "protect_l": ("FLOAT", {"default": 15.0, "min": 0.0, "max": 35.0, "step": 0.5, "tooltip": "极暗线稿不提亮的明度保护阈值"}),
                "line_protect": ("FLOAT", {"default": 0.85, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "细暗线稿与眼部轮廓锐度保护"}),
                "parser_backend": (["auto", "clipseg", "color_gate"], {"default": "auto", "tooltip": "皮肤区域识别引擎（推荐 auto 自动优先 CLIPSeg）"}),
            },
            "optional": {
                "reference_image": ("IMAGE",),
                "reference_match": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "向参考图肤色亮部/阴影分布对齐的权重"}),
                "tone_preset": (["corpus_sunlit", "coral_sss"], {"default": "corpus_sunlit", "tooltip": "corpus_sunlit 高光阳光肌预设；coral_sss 强桃粉次表面散射"}),
                "sun_halation": ("FLOAT", {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "高光边缘光学暖杏红晕染"}),
                "shadow_floor": ("FLOAT", {"default": 0.30, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "仅在暗部过死时自适应抬升黑位避免死黑"}),
                "highlight_rolloff": ("FLOAT", {"default": 0.25, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "高光肩部奶油感柔化防止死白过曝"}),
                "reference_enabled": ("BOOLEAN", {"default": True, "tooltip": "是否启用参考图肤色匹配（纯文生图模式由模式节点自动关闭）"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("IMAGE", "SKIN_MASK")
    FUNCTION = "grade"
    CATEGORY = "Prompt IDE"

    def grade(
        self,
        image: torch.Tensor,
        enabled: bool,
        strength: float,
        shadow_lift: float,
        shadow_warmth: float,
        shadow_chroma: float,
        sss_edge: float,
        protect_l: float,
        line_protect: float,
        parser_backend: str = "auto",
        reference_image: torch.Tensor | None = None,
        reference_match: float = 0.0,
        tone_preset: str = "corpus_sunlit",
        sun_halation: float = 0.35,
        shadow_floor: float = 0.30,
        highlight_rolloff: float = 0.25,
        reference_enabled: bool = True,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        validate_image_batch(image)
        batch, height, width, _ = image.shape
        if not enabled or float(strength) == 0.0:
            return (image, torch.zeros((batch, height, width), dtype=torch.float32, device=image.device))

        effective_ref = reference_image if reference_enabled else None
        effective_ref_match = reference_match if reference_enabled else 0.0

        params = SkinGradeParams(
            strength=strength,
            shadow_lift=shadow_lift,
            shadow_warmth=shadow_warmth,
            shadow_chroma=shadow_chroma,
            sss_edge=sss_edge,
            protect_l=protect_l,
            line_protect=line_protect,
            parser_backend=parser_backend,
            reference_match=effective_ref_match,
            tone_preset=tone_preset,
            sun_halation=sun_halation,
            shadow_floor=shadow_floor,
            highlight_rolloff=highlight_rolloff,
        )
        out_frames: list[torch.Tensor] = []
        mask_frames: list[torch.Tensor] = []
        for idx in range(batch):
            ref_rgb: torch.Tensor | None = None
            if effective_ref is not None and effective_ref.ndim == 4 and effective_ref.shape[0] > 0:
                ref_rgb = effective_ref[min(idx, effective_ref.shape[0] - 1), ..., :3]
            graded_rgb, skin_mask = grade_skin_rgb(image[idx, ..., :3], params=params, reference_hwc=ref_rgb)
            out_frames.append(attach_alpha(graded_rgb, image[idx]))
            mask_frames.append(skin_mask)

        return (torch.stack(out_frames, dim=0), torch.stack(mask_frames, dim=0))

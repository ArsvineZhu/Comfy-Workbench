"""Automatic anime skin SSS / shadow-tone grading and style-reference sanitization nodes."""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn.functional as F

from ._types import InputSpec
from .color import (
    apply_filmic_tone_and_halation,
    apply_pchip_lch_curves,
    attach_alpha,
    compress_chroma_to_linear_srgb,
    compute_luma_quantiles,
    enforce_monotone_knots,
    eval_pchip,
    gaussian_blur_2d,
    grey_closing_2d,
    linear_rgb_to_lab,
    linear_to_srgb,
    smoothstep,
    srgb_to_linear,
    validate_image_batch,
)
from .color_profiles import list_profile_names, load_color_profile, resolve_profile_target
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
    calibration_profile: str = "none"
    lighting_mode: str = "auto"


def compute_line_protection_mask(lightness: torch.Tensor, protect_l: float, line_protect: float) -> torch.Tensor:
    """Protect `[0, protect_l]` near-black values plus thin dark outlines via black-hat closing."""
    l_2d = lightness.unsqueeze(0).unsqueeze(0)
    close3 = grey_closing_2d(l_2d, 3)
    close5 = grey_closing_2d(l_2d, 5)
    ridge = torch.maximum(close3 - l_2d, 0.8 * (close5 - l_2d)).clamp(min=0.0)
    darkness = 1.0 - smoothstep((l_2d - 35.0) / 25.0)
    line_score = ((ridge / 14.0) * darkness * max(0.0, min(1.0, float(line_protect)))).clamp(0.0, 1.0)
    core = (line_score > 0.55).to(dtype=lightness.dtype)
    fringe = (F.max_pool2d(F.pad(core, (1, 1, 1, 1), mode="replicate"), kernel_size=3, stride=1) > 0.0) & (ridge > 2.5)
    line_mask = torch.where(
        fringe,
        torch.maximum(line_score, torch.full_like(line_score, 0.75 * line_protect)),
        line_score,
    )
    near_black = (l_2d <= float(protect_l)).to(dtype=lightness.dtype)
    return torch.maximum(near_black, line_mask).squeeze(0).squeeze(0).clamp(0.0, 1.0)


def _apply_sss_edge(
    lightness: torch.Tensor,
    luma_new: torch.Tensor,
    chroma: torch.Tensor,
    chroma_new: torch.Tensor,
    hue_new: torch.Tensor,
    skin_alpha: torch.Tensor,
    *,
    protect_l: float,
    sss_edge: float,
    edge_hue_shift: float,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    if sss_edge <= 0.0:
        return luma_new, chroma_new, hue_new
    lit = smoothstep((lightness - 86.0) / 6.0)
    glow_raw = gaussian_blur_2d((lit * (skin_alpha > 0.25).to(lightness.dtype)).unsqueeze(0).unsqueeze(0), sigma=5.0)
    edge_band = (glow_raw.squeeze(0).squeeze(0) * (1.0 - lit) * smoothstep((lightness - 42.0) / 18.0) * 3.5).clamp(
        0.0, 1.0
    )
    luma_out = torch.where(
        lightness <= protect_l,
        luma_new,
        (luma_new + 3.5 * sss_edge * edge_band).clamp(protect_l, 99.5),
    )
    chroma_conf = smoothstep((chroma - 2.0) / 4.0)
    chroma_out = chroma_new * torch.exp(0.28 * sss_edge * edge_band * chroma_conf)
    hue_out = hue_new + edge_hue_shift * sss_edge * edge_band * chroma_conf
    return luma_out, chroma_out, hue_out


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
    knots_y = enforce_monotone_knots(knots_x, raw_y)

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

    return _apply_sss_edge(
        lightness,
        luma_target,
        chroma,
        chroma * chroma_gain,
        hue_deg + warm_delta * color_conf,
        skin_alpha,
        protect_l=protect_l,
        sss_edge=float(params.sss_edge),
        edge_hue_shift=edge_hue_shift,
    )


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

    s_qs, s_edges = compute_luma_quantiles(s_luma)
    r_qs, r_edges = compute_luma_quantiles(r_luma)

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
    ky = enforce_monotone_knots(kx, [0.0, float(protect_l), *ry, 100.0])
    return kx, ky, [0.0, 0.0, *cgains, 0.0], [0.0, 0.0, *dhues, 0.0]


def _scale_filmic_knob(user_val: float, default_val: float, calibrated_val: float) -> float:
    val = max(0.0, min(1.0, float(user_val)))
    if val == 0.0:
        return 0.0
    return max(0.0, min(1.0, calibrated_val * (val / default_val)))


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

    shadow_floor = float(cfg.shadow_floor)
    highlight_rolloff = float(cfg.highlight_rolloff)
    sun_halation = float(cfg.sun_halation)
    profile = load_color_profile(cfg.calibration_profile) if cfg.calibration_profile != "none" else None
    resolved_prof = (
        resolve_profile_target(
            lab,
            skin_mask,
            profile,
            protect_l=protect_l,
            lighting_mode=cfg.lighting_mode,
        )
        if profile is not None
        else None
    )

    blended_linear = linear_orig
    if bool(torch.any(active)):
        if resolved_prof is not None:
            prof_luma, prof_chroma, prof_hue = apply_pchip_lch_curves(
                lightness,
                chroma,
                hue_deg,
                protect_l=protect_l,
                kx=resolved_prof.kx,
                ky=resolved_prof.ky,
                kgain=resolved_prof.kgain,
                kdh=resolved_prof.kdh,
                conf_lo=1.5,
                conf_span=4.5,
            )
            edge_shift = -4.5 if cfg.tone_preset == "coral_sss" else 2.5
            p_luma, p_chroma, p_hue = _apply_sss_edge(
                lightness,
                prof_luma,
                chroma,
                prof_chroma,
                prof_hue,
                skin_mask,
                protect_l=protect_l,
                sss_edge=float(cfg.sss_edge),
                edge_hue_shift=edge_shift,
            )
            shadow_floor = _scale_filmic_knob(cfg.shadow_floor, 0.30, resolved_prof.shadow_floor)
            highlight_rolloff = _scale_filmic_knob(cfg.highlight_rolloff, 0.25, resolved_prof.highlight_rolloff)
            sun_halation = _scale_filmic_knob(cfg.sun_halation, 0.35, resolved_prof.sun_halation)
        else:
            p_luma, p_chroma, p_hue = _parametric_grade_lch(lightness, chroma, hue_deg, skin_mask, cfg)

        ref_blend = max(0.0, min(1.0, float(cfg.reference_match)))
        if reference_hwc is not None and ref_blend > 0.0:
            ref_rgb = reference_hwc.to(device=rgb_hwc.device, dtype=torch.float32)
            ref_lab = linear_rgb_to_lab(srgb_to_linear(ref_rgb))
            ref_mask = compute_auto_skin_mask(ref_rgb, ref_lab, parser_backend=cfg.parser_backend)
            anchors = _reference_anchors(lab, skin_mask, ref_lab, ref_mask, protect_l)
            if anchors is not None:
                kx, ky, kgain, kdh = anchors
                ref_luma, ref_chroma, ref_hue = apply_pchip_lch_curves(
                    lightness,
                    chroma,
                    hue_deg,
                    protect_l=protect_l,
                    kx=kx,
                    ky=ky,
                    kgain=kgain,
                    kdh=kdh,
                    conf_lo=2.0,
                    conf_span=6.0,
                )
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
        shadow_floor=shadow_floor,
        highlight_rolloff=highlight_rolloff,
        sun_halation=sun_halation,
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
                "strength": (
                    "FLOAT",
                    {"default": 0.75, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "整体校色混合强度"},
                ),
                "shadow_lift": (
                    "FLOAT",
                    {"default": 0.45, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "提亮肤色暗部（消除偏暗死灰）"},
                ),
                "shadow_warmth": (
                    "FLOAT",
                    {"default": 0.45, "min": -1.0, "max": 1.0, "step": 0.01, "tooltip": "向肤色阴影注入桃粉暖红散射"},
                ),
                "shadow_chroma": (
                    "FLOAT",
                    {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "提升肤色阴影色彩饱和与通透度"},
                ),
                "sss_edge": (
                    "FLOAT",
                    {"default": 0.30, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "明暗交界次表面散射红润边缘"},
                ),
                "protect_l": (
                    "FLOAT",
                    {"default": 15.0, "min": 0.0, "max": 35.0, "step": 0.5, "tooltip": "极暗线稿不提亮的明度保护阈值"},
                ),
                "line_protect": (
                    "FLOAT",
                    {"default": 0.85, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "细暗线稿与眼部轮廓锐度保护"},
                ),
                "parser_backend": (
                    ["auto", "clipseg", "color_gate"],
                    {"default": "auto", "tooltip": "皮肤区域识别引擎（推荐 auto 自动优先 CLIPSeg）"},
                ),
            },
            "optional": {
                "reference_image": ("IMAGE",),
                "reference_match": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 1.0,
                        "step": 0.01,
                        "tooltip": "向参考图肤色亮部/阴影分布对齐的权重",
                    },
                ),
                "tone_preset": (
                    ["corpus_sunlit", "coral_sss"],
                    {"default": "corpus_sunlit", "tooltip": "corpus_sunlit 高光阳光肌预设；coral_sss 强桃粉次表面散射"},
                ),
                "sun_halation": (
                    "FLOAT",
                    {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "高光边缘光学暖杏红晕染"},
                ),
                "shadow_floor": (
                    "FLOAT",
                    {
                        "default": 0.30,
                        "min": 0.0,
                        "max": 1.0,
                        "step": 0.05,
                        "tooltip": "仅在暗部过死时自适应抬升黑位避免死黑",
                    },
                ),
                "highlight_rolloff": (
                    "FLOAT",
                    {
                        "default": 0.25,
                        "min": 0.0,
                        "max": 1.0,
                        "step": 0.05,
                        "tooltip": "高光肩部奶油感柔化防止死白过曝",
                    },
                ),
                "reference_enabled": (
                    "BOOLEAN",
                    {"default": True, "tooltip": "是否启用参考图肤色匹配（纯文生图模式由模式节点自动关闭）"},
                ),
                "calibration_profile": (
                    ["none", *list_profile_names()],
                    {"default": "none", "tooltip": "多图语料 CIELAB 色彩校准 Profile（none 使用内置预设）"},
                ),
                "lighting_mode": (
                    [
                        "auto",
                        "sunlit_day",
                        "soft_indoor",
                        "warm_sunset",
                        "night_dim",
                        "cluster_0",
                        "cluster_1",
                        "cluster_2",
                        "cluster_3",
                    ],
                    {"default": "auto", "tooltip": "auto 按生成图光影自动平滑匹配；也可锁定单个光影桶"},
                ),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("IMAGE", "SKIN_MASK")
    FUNCTION = "grade"
    CATEGORY = "Prompt IDE"

    @classmethod
    def VALIDATE_INPUTS(cls, calibration_profile: str = "none") -> bool | str:
        if calibration_profile == "none" or load_color_profile(calibration_profile) is not None:
            return True
        return f"找不到色彩校准 Profile：{calibration_profile}"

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
        calibration_profile: str = "none",
        lighting_mode: str = "auto",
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
            calibration_profile=calibration_profile,
            lighting_mode=lighting_mode,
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

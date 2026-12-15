from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn.functional as F

from . import color as c
from ._types import InputSpec
from .color_profiles import list_profile_names, load_color_profile, resolve_profile_target
from .skin_parser import compute_auto_skin_mask


@dataclass(frozen=True)
class SkinGradeParams:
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


def _fspec(default: float, lo: float, hi: float, step: float, tip: str) -> InputSpec:
    return ("FLOAT", {"default": default, "min": lo, "max": hi, "step": step, "tooltip": tip})


def compute_line_protection_mask(lightness: torch.Tensor, protect_l: float, line_protect: float) -> torch.Tensor:
    l_2d = lightness.unsqueeze(0).unsqueeze(0)
    ridge = torch.maximum(c.grey_closing_2d(l_2d, 3) - l_2d, 0.8 * (c.grey_closing_2d(l_2d, 5) - l_2d)).clamp(min=0.0)
    lp = max(0.0, min(1.0, float(line_protect)))
    score = ((ridge / 14.0) * (1.0 - c.smoothstep((l_2d - 35.0) / 25.0)) * lp).clamp(0.0, 1.0)
    fringe = (F.max_pool2d(F.pad((score > 0.55).to(lightness.dtype), (1, 1, 1, 1), mode="replicate"), 3, 1) > 0.0) & (
        ridge > 2.5
    )
    lmask = torch.where(fringe, torch.maximum(score, torch.full_like(score, 0.75 * line_protect)), score)
    return torch.maximum((l_2d <= float(protect_l)).to(lightness.dtype), lmask).squeeze(0).squeeze(0).clamp(0.0, 1.0)


def _apply_sss_edge(
    luma: torch.Tensor,
    l_new: torch.Tensor,
    chroma: torch.Tensor,
    c_new: torch.Tensor,
    h_new: torch.Tensor,
    skin_alpha: torch.Tensor,
    *,
    protect_l: float,
    sss_edge: float,
    edge_hue_shift: float,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    if sss_edge <= 0.0:
        return l_new, c_new, h_new
    lit = c.smoothstep((luma - 86.0) / 6.0)
    glow = c.gaussian_blur_2d((lit * (skin_alpha > 0.25).to(luma.dtype)).unsqueeze(0).unsqueeze(0), sigma=5.0)
    band = (glow.squeeze(0).squeeze(0) * (1.0 - lit) * c.smoothstep((luma - 42.0) / 18.0) * 3.5).clamp(0.0, 1.0)
    l_out = torch.where(luma <= protect_l, l_new, (l_new + 3.5 * sss_edge * band).clamp(protect_l, 99.5))
    cc = c.smoothstep((chroma - 2.0) / 4.0)
    return l_out, c_new * torch.exp(0.28 * sss_edge * band * cc), h_new + edge_hue_shift * sss_edge * band * cc


def _parametric_grade_lch(
    luma: torch.Tensor, chroma: torch.Tensor, hue_deg: torch.Tensor, skin_alpha: torch.Tensor, p: SkinGradeParams
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    pl = float(p.protect_l)
    span = max(8.0, 82.0 - float(p.protect_l))
    ix = [pl + span * frac for frac in (0.18, 0.36, 0.56, 0.78)]
    kx = [0.0, pl, *ix, 82.0, 100.0]
    mid_y = [
        min(
            81.5,
            lx + float(p.shadow_lift) * 96.0 * (u := max(0.0, min(1.0, (lx - pl) / span))) * math.pow(1.0 - u, 1.45),
        )
        for lx in ix
    ]
    luma_t = torch.where(
        (luma <= pl) | (luma >= 82.0),
        luma,
        c.eval_pchip(kx, c.enforce_monotone_knots(kx, [0.0, pl, *mid_y, 82.0, 100.0]), luma),
    )
    s_band = c.smoothstep((luma - pl) / 14.0) * (1.0 - c.smoothstep((luma - 76.0) / 18.0))
    cc = c.smoothstep((chroma - 2.0) / 6.0)
    t_hue: float | torch.Tensor = (
        34.5 if p.tone_preset == "coral_sss" else 38.5 + 4.5 * c.smoothstep((luma - 55.0) / 14.0)
    )
    sw = float(p.shadow_warmth)
    shortest = ((t_hue - hue_deg + 180.0) % 360.0) - 180.0
    w_delta = sw * s_band * shortest.clamp(-32.0, 12.0) if sw >= 0.0 else sw * s_band * 18.0
    e_shift = -4.5 if p.tone_preset == "coral_sss" else 2.5
    c_out = chroma * torch.exp(float(p.shadow_chroma) * 0.58 * s_band * cc)
    return _apply_sss_edge(
        luma,
        luma_t,
        chroma,
        c_out,
        hue_deg + w_delta * cc,
        skin_alpha,
        protect_l=pl,
        sss_edge=float(p.sss_edge),
        edge_hue_shift=e_shift,
    )


def _reference_anchors(
    src_lab: torch.Tensor, src_mask: torch.Tensor, ref_lab: torch.Tensor, ref_mask: torch.Tensor, protect_l: float
) -> tuple[list[float], list[float], list[float], list[float]] | None:
    s_sel = (src_mask > 0.35) & (src_lab[..., 0] > protect_l + 2.0)
    r_sel = (ref_mask > 0.35) & (ref_lab[..., 0] > protect_l + 2.0)
    if (
        int(s_sel.sum().item()) < 128
        or (r_cnt := int(r_sel.sum().item())) < 128
        or (r_cnt / max(1, ref_mask.numel())) < 0.03
    ):
        return None
    s_l = src_lab[..., 0][s_sel]
    s_a = src_lab[..., 1][s_sel]
    s_b = src_lab[..., 2][s_sel]
    r_l = ref_lab[..., 0][r_sel]
    r_a = ref_lab[..., 1][r_sel]
    r_b = ref_lab[..., 2][r_sel]
    if float(torch.median(r_l).item()) < 65.0:
        return None
    (s_qs, s_edges) = c.compute_luma_quantiles(s_l)
    (r_qs, r_edges) = c.compute_luma_quantiles(r_l)
    sx = list[float]()
    ry = list[float]()
    cgains = list[float]()
    dhues = list[float]()
    for i in range(5):
        sm = (s_l >= s_edges[i]) & (s_l <= s_edges[i + 1])
        rm = (r_l >= r_edges[i]) & (r_l <= r_edges[i + 1])
        if int(sm.sum().item()) < 8 or int(rm.sum().item()) < 8:
            continue
        sl_m = max(protect_l + 0.5, min(98.5, s_qs[i]))
        rl_m = max(protect_l + 0.5, min(98.5, r_qs[i]))
        if sx and sl_m <= sx[-1] + 0.75:
            continue
        sma = float(s_a[sm].mean().item())
        smb = float(s_b[sm].mean().item())
        rma = float(r_a[rm].mean().item())
        rmb = float(r_b[rm].mean().item())
        if (sc := math.hypot(sma, smb)) < 1e-3:
            continue
        rc = math.hypot(rma, rmb)
        sh = math.degrees(math.atan2(smb, sma)) % 360.0
        rh = math.degrees(math.atan2(rmb, rma)) % 360.0
        sx.append(sl_m)
        ry.append(rl_m)
        cgains.append(max(-0.8, min(0.9, math.log(max(rc, 1e-3) / sc))))
        dhues.append(max(-45.0, min(45.0, (((rh - sh + 180.0) % 360.0) - 180.0) if (sc >= 8.0 and rc >= 2.0) else 0.0)))
    if len(sx) < 2 or sx[0] <= protect_l + 0.25 or sx[-1] >= 99.5:
        return None
    kx = [0.0, float(protect_l), *sx, 100.0]
    return (
        kx,
        c.enforce_monotone_knots(kx, [0.0, float(protect_l), *ry, 100.0]),
        [0.0, 0.0, *cgains, 0.0],
        [0.0, 0.0, *dhues, 0.0],
    )


def _scale_knob(user_val: float, default_val: float, cal_val: float) -> float:
    return (
        0.0
        if (val := max(0.0, min(1.0, float(user_val)))) == 0.0
        else max(0.0, min(1.0, cal_val * (val / default_val)))
    )


def grade_skin_rgb(
    rgb_hwc: torch.Tensor, *, params: SkinGradeParams | None = None, reference_hwc: torch.Tensor | None = None
) -> tuple[torch.Tensor, torch.Tensor]:
    cfg = params or SkinGradeParams()
    if (s := max(0.0, min(1.0, float(cfg.strength)))) == 0.0:
        return rgb_hwc, torch.zeros(rgb_hwc.shape[:2], dtype=torch.float32, device=rgb_hwc.device)
    pl = float(cfg.protect_l)
    lin_orig = c.srgb_to_linear(rgb_hwc.to(torch.float32))
    lab = c.linear_rgb_to_lab(lin_orig)
    luma = lab[..., 0]
    ch_a = lab[..., 1]
    ch_b = lab[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    hue_deg = torch.remainder(torch.rad2deg(torch.atan2(ch_b, ch_a)), 360.0)
    skin_m = compute_auto_skin_mask(rgb_hwc, lab, parser_backend=cfg.parser_backend)
    line_m = compute_line_protection_mask(luma, protect_l=pl, line_protect=cfg.line_protect)
    alpha = (skin_m * (1.0 - line_m) * s).clamp(0.0, 1.0)
    sf = float(cfg.shadow_floor)
    hr = float(cfg.highlight_rolloff)
    sh = float(cfg.sun_halation)
    prof = load_color_profile(cfg.calibration_profile) if cfg.calibration_profile != "none" else None
    r_prof = resolve_profile_target(lab, skin_m, prof, protect_l=pl, lighting_mode=cfg.lighting_mode) if prof else None
    blended = lin_orig
    if bool(torch.any((alpha > 1e-4) & (luma > pl))):
        if r_prof is not None:
            pl_c, pc_c, ph_c = c.apply_pchip_lch_curves(
                luma,
                chroma,
                hue_deg,
                protect_l=pl,
                kx=r_prof.kx,
                ky=r_prof.ky,
                kgain=r_prof.kgain,
                kdh=r_prof.kdh,
                conf_lo=1.5,
                conf_span=4.5,
            )
            es = -4.5 if cfg.tone_preset == "coral_sss" else 2.5
            p_l, p_c, p_h = _apply_sss_edge(
                luma, pl_c, chroma, pc_c, ph_c, skin_m, protect_l=pl, sss_edge=float(cfg.sss_edge), edge_hue_shift=es
            )
            sf = _scale_knob(cfg.shadow_floor, 0.30, r_prof.shadow_floor)
            hr = _scale_knob(cfg.highlight_rolloff, 0.25, r_prof.highlight_rolloff)
            sh = _scale_knob(cfg.sun_halation, 0.35, r_prof.sun_halation)
        else:
            p_l, p_c, p_h = _parametric_grade_lch(luma, chroma, hue_deg, skin_m, cfg)
        if reference_hwc is not None and (rb := max(0.0, min(1.0, float(cfg.reference_match)))) > 0.0:
            ref_rgb = reference_hwc.to(device=rgb_hwc.device, dtype=torch.float32)
            ref_lab = c.linear_rgb_to_lab(c.srgb_to_linear(ref_rgb))
            if (
                anc := _reference_anchors(
                    lab,
                    skin_m,
                    ref_lab,
                    compute_auto_skin_mask(ref_rgb, ref_lab, parser_backend=cfg.parser_backend),
                    pl,
                )
            ) is not None:
                rl, rc_t, rh_t = c.apply_pchip_lch_curves(
                    luma,
                    chroma,
                    hue_deg,
                    protect_l=pl,
                    kx=anc[0],
                    ky=anc[1],
                    kgain=anc[2],
                    kdh=anc[3],
                    conf_lo=2.0,
                    conf_span=6.0,
                )
                p_l = p_l * (1.0 - rb) + rl * rb
                p_c = p_c * (1.0 - rb) + rc_t * rb
                p_h = p_h + rb * (((rh_t - p_h + 180.0) % 360.0) - 180.0)
        h_rad = torch.deg2rad(p_h)
        mix = alpha.unsqueeze(-1)
        lin_g, _ = c.compress_chroma_to_linear_srgb(
            torch.stack((p_l, p_c * torch.cos(h_rad), p_c * torch.sin(h_rad)), dim=-1)
        )
        blended = lin_orig * (1.0 - mix) + lin_g * mix
    blended = c.apply_filmic_tone_and_halation(
        blended, skin_m, line_m, strength=s, shadow_floor=sf, highlight_rolloff=hr, sun_halation=sh
    )
    return c.linear_to_srgb(blended).to(dtype=rgb_hwc.dtype), (skin_m * (1.0 - line_m)).clamp(0.0, 1.0)


class PromptIDESkinLightingGrade:
    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        modes = [
            "auto",
            "sunlit_day",
            "soft_indoor",
            "warm_sunset",
            "night_dim",
            "cluster_0",
            "cluster_1",
            "cluster_2",
            "cluster_3",
        ]
        return {
            "required": {
                "image": ("IMAGE",),
                "enabled": ("BOOLEAN", {"default": False, "tooltip": "开启肌肤光色与次表面散射校正"}),
                "strength": _fspec(0.75, 0.0, 1.0, 0.01, "整体校色混合强度"),
                "shadow_lift": _fspec(0.45, 0.0, 1.0, 0.01, "提亮肤色暗部（消除偏暗死灰）"),
                "shadow_warmth": _fspec(0.45, -1.0, 1.0, 0.01, "向肤色阴影注入桃粉暖红散射"),
                "shadow_chroma": _fspec(0.35, 0.0, 1.0, 0.01, "提升肤色阴影色彩饱和与通透度"),
                "sss_edge": _fspec(0.30, 0.0, 1.0, 0.01, "明暗交界次表面散射红润边缘"),
                "protect_l": _fspec(15.0, 0.0, 35.0, 0.5, "极暗线稿不提亮的明度保护阈值"),
                "line_protect": _fspec(0.85, 0.0, 1.0, 0.01, "细暗线稿与眼部轮廓锐度保护"),
                "parser_backend": (
                    ["auto", "clipseg", "color_gate"],
                    {"default": "auto", "tooltip": "皮肤区域识别引擎"},
                ),
            },
            "optional": {
                "reference_image": ("IMAGE",),
                "reference_match": _fspec(0.0, 0.0, 1.0, 0.01, "向参考图肤色亮部/阴影分布对齐的权重"),
                "tone_preset": (["corpus_sunlit", "coral_sss"], {"default": "corpus_sunlit", "tooltip": "肤色预设"}),
                "sun_halation": _fspec(0.35, 0.0, 1.0, 0.05, "高光边缘光学暖杏红晕染"),
                "shadow_floor": _fspec(0.30, 0.0, 1.0, 0.05, "暗部过死时自适应抬升黑位"),
                "highlight_rolloff": _fspec(0.25, 0.0, 1.0, 0.05, "高光肩部柔化防止过曝"),
                "reference_enabled": ("BOOLEAN", {"default": True, "tooltip": "是否启用参考图肤色匹配"}),
                "calibration_profile": (
                    ["none", *list_profile_names()],
                    {"default": "none", "tooltip": "CIELAB 色彩校准 Profile"},
                ),
                "lighting_mode": (modes, {"default": "auto", "tooltip": "auto 自动平滑匹配或锁定单个光影桶"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("IMAGE", "SKIN_MASK")
    FUNCTION = "grade"
    CATEGORY = "Prompt IDE"

    @classmethod
    def VALIDATE_INPUTS(cls, calibration_profile: str = "none") -> bool | str:
        return (
            True
            if (calibration_profile == "none" or load_color_profile(calibration_profile) is not None)
            else f"找不到色彩校准 Profile：{calibration_profile}"
        )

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
        c.validate_image_batch(image)
        batch, height, width, _ = image.shape
        if not enabled or float(strength) == 0.0:
            return (image, torch.zeros((batch, height, width), dtype=torch.float32, device=image.device))
        eff_ref = reference_image if reference_enabled else None
        p = SkinGradeParams(
            strength,
            shadow_lift,
            shadow_warmth,
            shadow_chroma,
            sss_edge,
            protect_l,
            line_protect,
            parser_backend,
            reference_match if reference_enabled else 0.0,
            tone_preset,
            sun_halation,
            shadow_floor,
            highlight_rolloff,
            calibration_profile,
            lighting_mode,
        )
        out_f = list[torch.Tensor]()
        mask_f = list[torch.Tensor]()
        for idx in range(batch):
            ref_rgb = (
                eff_ref[min(idx, eff_ref.shape[0] - 1), ..., :3]
                if (eff_ref is not None and eff_ref.ndim == 4 and eff_ref.shape[0] > 0)
                else None
            )
            g_rgb, s_mask = grade_skin_rgb(image[idx, ..., :3], params=p, reference_hwc=ref_rgb)
            out_f.append(c.attach_alpha(g_rgb, image[idx]))
            mask_f.append(s_mask)
        return (torch.stack(out_f, dim=0), torch.stack(mask_f, dim=0))

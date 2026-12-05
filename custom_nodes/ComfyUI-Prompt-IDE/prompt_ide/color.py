"""Shared sRGB / linear / CIE Lab transforms, PCHIP curves, and 2D spatial filters."""

from __future__ import annotations

import math
from collections.abc import Sequence

import torch
import torch.nn.functional as F

REC709_LUMA_WEIGHTS: tuple[float, float, float] = (0.2126729, 0.7151522, 0.0721750)

_SRGB_TO_XYZ_ROWS: tuple[tuple[float, float, float], ...] = (
    (0.4124564, 0.3575761, 0.1804375),
    REC709_LUMA_WEIGHTS,
    (0.0193339, 0.1191920, 0.9503041),
)
_XYZ_TO_SRGB_ROWS: tuple[tuple[float, float, float], ...] = (
    (3.2404548360214087, -1.5371388501025751, -0.4985315468684810),
    (-0.9692663898756538, 1.8760109288424910, 0.041556082346673545),
    (0.05564341960421367, -0.20402585426769818, 1.0572251624579290),
)
_WHITE_D65: tuple[float, float, float] = (
    sum(_SRGB_TO_XYZ_ROWS[0]),
    sum(_SRGB_TO_XYZ_ROWS[1]),
    sum(_SRGB_TO_XYZ_ROWS[2]),
)
_LAB_EPS = 216.0 / 24389.0
_LAB_KAPPA = 24389.0 / 27.0
_LAB_DELTA = 6.0 / 29.0


def validate_image_batch(image: torch.Tensor) -> None:
    if image.ndim != 4 or image.shape[-1] < 3:
        raise ValueError("输入图像必须使用 B×H×W×C（至少 3 通道）的 IMAGE 格式")


def attach_alpha(rgb: torch.Tensor, source: torch.Tensor) -> torch.Tensor:
    if source.shape[-1] > 3:
        return torch.cat((rgb, source[..., 3:]), dim=-1)
    return rgb


def srgb_to_linear(channel: torch.Tensor) -> torch.Tensor:
    clamped = channel.clamp(0.0, 1.0)
    return torch.where(
        clamped <= 0.04045,
        clamped / 12.92,
        torch.pow(((clamped + 0.055) / 1.055).clamp(min=0.0), 2.4),
    )


def linear_to_srgb(channel: torch.Tensor) -> torch.Tensor:
    clamped = channel.clamp(0.0, 1.0)
    return torch.where(
        clamped <= 0.0031308,
        clamped * 12.92,
        1.055 * torch.pow(clamped.clamp(min=1e-12), 1.0 / 2.4) - 0.055,
    )


def linear_rgb_to_lab(linear_rgb: torch.Tensor) -> torch.Tensor:
    """Convert unclipped linear sRGB `(..., 3)` tensor to CIE Lab (D65)."""
    dtype = torch.float64 if linear_rgb.dtype == torch.float64 else torch.float32
    lin = linear_rgb.to(dtype=dtype)
    m_xyz = torch.tensor(_SRGB_TO_XYZ_ROWS, dtype=dtype, device=lin.device)
    white = torch.tensor(_WHITE_D65, dtype=dtype, device=lin.device)
    xyz = lin @ m_xyz.t()
    rel = xyz / white
    ft = torch.where(
        rel > _LAB_EPS,
        torch.pow(rel.clamp(min=_LAB_EPS), 1.0 / 3.0),
        (_LAB_KAPPA * rel + 16.0) / 116.0,
    )
    luma = 116.0 * ft[..., 1] - 16.0
    ch_a = 500.0 * (ft[..., 0] - ft[..., 1])
    ch_b = 200.0 * (ft[..., 1] - ft[..., 2])
    return torch.stack((luma, ch_a, ch_b), dim=-1)


def lab_to_linear_rgb(lab: torch.Tensor) -> torch.Tensor:
    """Convert CIE Lab (D65) `(..., 3)` tensor to unclipped linear sRGB."""
    dtype = torch.float64 if lab.dtype == torch.float64 else torch.float32
    lab_f = lab.to(dtype=dtype)
    fy = (lab_f[..., 0] + 16.0) / 116.0
    fx = lab_f[..., 1] / 500.0 + fy
    fz = fy - lab_f[..., 2] / 200.0
    f3 = torch.stack((fx, fy, fz), dim=-1)
    rel = torch.where(
        f3 > _LAB_DELTA,
        f3 * f3 * f3,
        (116.0 * f3 - 16.0) / _LAB_KAPPA,
    )
    white = torch.tensor(_WHITE_D65, dtype=dtype, device=lab_f.device)
    m_rgb = torch.tensor(_XYZ_TO_SRGB_ROWS, dtype=dtype, device=lab_f.device)
    return (rel * white) @ m_rgb.t()


def compress_chroma_to_linear_srgb(lab: torch.Tensor, steps: int = 20) -> tuple[torch.Tensor, torch.Tensor]:
    """Compress out-of-gamut CIE Lab chroma at fixed `(L*, h_ab)` into linear sRGB `[0, 1]`."""
    linear = lab_to_linear_rgb(lab)
    outside = torch.any((linear < -1e-6) | (linear > 1.0 + 1e-6), dim=-1)
    factors = torch.ones(lab.shape[:-1], dtype=linear.dtype, device=linear.device)
    if not bool(torch.any(outside)):
        return linear.clamp(0.0, 1.0), factors

    req = lab[outside]
    lo = torch.zeros(req.shape[0], dtype=req.dtype, device=req.device)
    hi = torch.ones(req.shape[0], dtype=req.dtype, device=req.device)
    for _ in range(steps):
        mid = 0.5 * (lo + hi)
        cand = torch.stack((req[:, 0], req[:, 1] * mid, req[:, 2] * mid), dim=-1)
        probe = lab_to_linear_rgb(cand)
        fits = torch.all((probe >= -1e-6) & (probe <= 1.0 + 1e-6), dim=-1)
        lo = torch.where(fits, mid, lo)
        hi = torch.where(fits, hi, mid)

    fitted = torch.stack((req[:, 0], req[:, 1] * lo, req[:, 2] * lo), dim=-1)
    linear = linear.clone()
    linear[outside] = lab_to_linear_rgb(fitted)
    factors = factors.clone()
    factors[outside] = lo
    return linear.clamp(0.0, 1.0), factors


def smoothstep(value: torch.Tensor) -> torch.Tensor:
    t = value.clamp(0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _edge_slope(h0: float, h1: float, m0: float, m1: float) -> float:
    d = ((2.0 * h0 + h1) * m0 - h0 * m1) / (h0 + h1)
    if d * m0 <= 0.0:
        return 0.0
    if m0 * m1 <= 0.0 and abs(d) > abs(3.0 * m0):
        return 3.0 * m0
    return d


def eval_pchip(knots_x: Sequence[float], knots_y: Sequence[float], query: torch.Tensor) -> torch.Tensor:
    """Evaluate a monotone Fritsch-Carlson PCHIP curve natively on a PyTorch tensor."""
    m = len(knots_x)
    if m != len(knots_y) or m < 3:
        raise ValueError("PCHIP curve requires at least 3 matching knots")
    h = [knots_x[i + 1] - knots_x[i] for i in range(m - 1)]
    if any(step <= 0.0 for step in h):
        raise ValueError(f"PCHIP knots must be strictly increasing: {list(knots_x)}")
    delta = [(knots_y[i + 1] - knots_y[i]) / h[i] for i in range(m - 1)]
    slopes = [0.0] * m
    slopes[0] = _edge_slope(h[0], h[1], delta[0], delta[1])
    slopes[-1] = _edge_slope(h[-1], h[-2], delta[-1], delta[-2])
    for k in range(1, m - 1):
        if delta[k - 1] * delta[k] > 0.0:
            w1 = 2.0 * h[k] + h[k - 1]
            w2 = h[k] + 2.0 * h[k - 1]
            slopes[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k])

    xt = torch.tensor(knots_x, dtype=query.dtype, device=query.device)
    yt = torch.tensor(knots_y, dtype=query.dtype, device=query.device)
    ht = torch.tensor(h, dtype=query.dtype, device=query.device)
    dt = torch.tensor(slopes, dtype=query.dtype, device=query.device)
    xc = query.clamp(knots_x[0], knots_x[-1])
    idx = torch.searchsorted(xt[1:-1], xc, right=True)
    hk = ht[idx]
    t = (xc - xt[idx]) / hk
    t2 = t * t
    t3 = t2 * t
    return (
        (2.0 * t3 - 3.0 * t2 + 1.0) * yt[idx]
        + (t3 - 2.0 * t2 + t) * hk * dt[idx]
        + (-2.0 * t3 + 3.0 * t2) * yt[idx + 1]
        + (t3 - t2) * hk * dt[idx + 1]
    )


QUANTILE_BOUNDS: tuple[float, ...] = (0.0, 0.20, 0.40, 0.62, 0.84, 1.0)
QUANTILE_MIDS: tuple[float, ...] = (0.10, 0.30, 0.51, 0.73, 0.92)


def enforce_monotone_knots(knots_x: Sequence[float], raw_y: Sequence[float], min_step: float = 0.25) -> list[float]:
    """Clamp interior knot values so the curve remains strictly increasing below `knots_x[-1]`."""
    ys = list(raw_y)
    for idx in range(2, len(ys) - 1):
        floor_y = ys[idx - 1] + min_step
        ceil_y = knots_x[-1] - (len(ys) - 1 - idx) * min_step
        ys[idx] = max(floor_y, min(ys[idx], ceil_y))
    return ys


def compute_luma_quantiles(luma: torch.Tensor) -> tuple[list[float], torch.Tensor]:
    """Return the 5 standard skin-luma quantile midpoints and 6 bucket edge values."""
    luma_f64 = luma.to(torch.float64)
    mids = [
        float(val.item())
        for val in torch.quantile(luma_f64, torch.tensor(QUANTILE_MIDS, dtype=torch.float64, device=luma.device))
    ]
    edges = torch.quantile(luma_f64, torch.tensor(QUANTILE_BOUNDS, dtype=torch.float64, device=luma.device))
    return mids, edges


def apply_pchip_lch_curves(
    lightness: torch.Tensor,
    chroma: torch.Tensor,
    hue_deg: torch.Tensor,
    *,
    protect_l: float,
    kx: Sequence[float],
    ky: Sequence[float],
    kgain: Sequence[float],
    kdh: Sequence[float],
    conf_lo: float,
    conf_span: float,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Evaluate black-protected PCHIP luma, chroma-gain, and hue-shift curves over LCh tensors."""
    out_luma = torch.where(lightness <= protect_l, lightness, eval_pchip(kx, ky, lightness))
    conf = smoothstep((chroma - conf_lo) / conf_span)
    out_chroma = chroma * torch.exp(conf * eval_pchip(kx, kgain, lightness))
    out_hue = hue_deg + conf * eval_pchip(kx, kdh, lightness)
    return out_luma, out_chroma, out_hue


def grey_closing_2d(channel: torch.Tensor, kernel: int) -> torch.Tensor:
    pad = kernel // 2
    dilated = F.max_pool2d(F.pad(channel, (pad, pad, pad, pad), mode="replicate"), kernel_size=kernel, stride=1)
    return -F.max_pool2d(F.pad(-dilated, (pad, pad, pad, pad), mode="replicate"), kernel_size=kernel, stride=1)


def box_blur_2d(channel: torch.Tensor, radius: int) -> torch.Tensor:
    if radius <= 0:
        return channel
    k = 2 * radius + 1
    return F.avg_pool2d(F.pad(channel, (radius, radius, radius, radius), mode="reflect"), kernel_size=k, stride=1)


def guided_filter_2d(guide: torch.Tensor, src: torch.Tensor, radius: int = 8, eps: float = 1e-3) -> torch.Tensor:
    mean_i = box_blur_2d(guide, radius)
    mean_p = box_blur_2d(src, radius)
    cov_ip = box_blur_2d(guide * src, radius) - mean_i * mean_p
    var_i = (box_blur_2d(guide * guide, radius) - mean_i * mean_i).clamp(min=0.0)
    a = cov_ip / (var_i + eps)
    b = mean_p - a * mean_i
    return (box_blur_2d(a, radius) * guide + box_blur_2d(b, radius)).clamp(0.0, 1.0)


def gaussian_blur_2d(channel: torch.Tensor, sigma: float = 5.0) -> torch.Tensor:
    radius = max(1, math.ceil(2.5 * sigma))
    coords = torch.arange(-radius, radius + 1, dtype=channel.dtype, device=channel.device)
    kernel_1d = torch.exp(-0.5 * (coords / sigma) ** 2)
    kernel_1d = kernel_1d / kernel_1d.sum()
    kh = kernel_1d.view(1, 1, 1, -1)
    kv = kernel_1d.view(1, 1, -1, 1)
    blurred_h = F.conv2d(F.pad(channel, (radius, radius, 0, 0), mode="reflect"), kh)
    return F.conv2d(F.pad(blurred_h, (0, 0, radius, radius), mode="reflect"), kv)


def apply_filmic_tone_and_halation(
    linear_rgb: torch.Tensor,
    skin_mask: torch.Tensor,
    line_mask: torch.Tensor,
    *,
    strength: float,
    shadow_floor: float,
    highlight_rolloff: float,
    sun_halation: float,
) -> torch.Tensor:
    sf = max(0.0, min(1.0, float(shadow_floor))) * strength
    hr = max(0.0, min(1.0, float(highlight_rolloff))) * strength
    sh_amt = max(0.0, min(1.0, float(sun_halation))) * strength
    if sf == 0.0 and hr == 0.0 and sh_amt == 0.0:
        return linear_rgb

    out_lin = linear_rgb
    lab = linear_rgb_to_lab(out_lin)
    lightness, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]

    floor_l = 0.0
    if sf > 0.0:
        img_p1 = float(torch.quantile(lightness.reshape(-1).to(torch.float32), 0.01).item())
        target_p1 = 11.0 + 8.0 * max(0.0, min(1.0, float(shadow_floor)))
        deficit = max(0.0, target_p1 - img_p1)
        floor_l = min(sf * 14.0, deficit * 1.15)
    sf_eff = floor_l / 14.0

    if floor_l > 0.0 or hr > 0.0:
        y12 = 12.0 + floor_l * 0.66
        y24 = 24.0 + floor_l * 0.32
        y95 = 95.0 - 2.4 * hr
        ceil_l = 100.0 - 3.8 * hr
        kx = [0.0, 12.0, 24.0, 36.0, 65.0, 90.0, 95.0, 100.0]
        ky = [floor_l, y12, y24, 36.0, 65.0, 90.0, y95, ceil_l]
        mapped_l = eval_pchip(kx, ky, lightness)

        toe_w = 1.0 - smoothstep(lightness / 36.0)
        line_damp = torch.where(lightness <= 20.0, torch.ones_like(line_mask), 1.0 - 0.55 * line_mask)
        new_l = lightness + (mapped_l - lightness) * line_damp

        hi_w = smoothstep((lightness - 91.0) / 6.0) * hr
        new_a = ch_a + 1.2 * hi_w
        new_b = ch_b - sf_eff * 3.0 * toe_w * (1.0 - skin_mask) + 2.6 * hi_w
        toned_lab = torch.stack((new_l, new_a, new_b), dim=-1)
        out_lin, _ = compress_chroma_to_linear_srgb(toned_lab)

    if sh_amt > 0.0:
        sun_core = smoothstep((lightness - 90.0) / 5.0)
        min_dim = min(lightness.shape[0], lightness.shape[1])
        sigma1 = max(4.0, 0.008 * min_dim)
        sigma2 = max(10.0, 0.020 * min_dim)
        sun_2d = sun_core.unsqueeze(0).unsqueeze(0)
        halo = (
            (0.60 * gaussian_blur_2d(sun_2d, sigma=sigma1) + 0.40 * gaussian_blur_2d(sun_2d, sigma=sigma2))
            .squeeze(0)
            .squeeze(0)
        )
        mask = (1.0 - sun_core) * smoothstep((lightness - 28.0) / 24.0) * (1.0 - line_mask) * (0.45 + 0.55 * skin_mask)
        bloom_amp = sh_amt * 0.26 * halo * mask
        apricot_tint = torch.tensor((1.0, 0.44, 0.26), dtype=out_lin.dtype, device=out_lin.device).view(1, 1, 3)
        out_lin = (out_lin + bloom_amp.unsqueeze(-1) * apricot_tint).clamp(0.0, 1.0)

    return out_lin

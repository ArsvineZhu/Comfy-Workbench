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
QUANTILE_BOUNDS: tuple[float, ...] = (0.0, 0.20, 0.40, 0.62, 0.84, 1.0)
QUANTILE_MIDS: tuple[float, ...] = (0.10, 0.30, 0.51, 0.73, 0.92)


def validate_image_batch(image: torch.Tensor) -> None:
    if image.ndim != 4 or image.shape[-1] < 3:
        raise ValueError("输入图像必须使用 B×H×W×C（至少 3 通道）的 IMAGE 格式")


def attach_alpha(rgb: torch.Tensor, source: torch.Tensor) -> torch.Tensor:
    return torch.cat((rgb, source[..., 3:]), dim=-1) if source.shape[-1] > 3 else rgb


def srgb_to_linear(channel: torch.Tensor) -> torch.Tensor:
    c = channel.clamp(0.0, 1.0)
    return torch.where(c <= 0.04045, c / 12.92, torch.pow(((c + 0.055) / 1.055).clamp(min=0.0), 2.4))


def linear_to_srgb(channel: torch.Tensor) -> torch.Tensor:
    c = channel.clamp(0.0, 1.0)
    return torch.where(c <= 0.0031308, c * 12.92, 1.055 * torch.pow(c.clamp(min=1e-12), 1.0 / 2.4) - 0.055)


def linear_rgb_to_lab(linear_rgb: torch.Tensor) -> torch.Tensor:
    dt = torch.float64 if linear_rgb.dtype == torch.float64 else torch.float32
    lin = linear_rgb.to(dtype=dt)
    rel = (lin @ torch.tensor(_SRGB_TO_XYZ_ROWS, dtype=dt, device=lin.device).t()) / torch.tensor(
        _WHITE_D65, dtype=dt, device=lin.device
    )
    ft = torch.where(rel > _LAB_EPS, torch.pow(rel.clamp(min=_LAB_EPS), 1.0 / 3.0), (_LAB_KAPPA * rel + 16.0) / 116.0)
    return torch.stack(
        (116.0 * ft[..., 1] - 16.0, 500.0 * (ft[..., 0] - ft[..., 1]), 200.0 * (ft[..., 1] - ft[..., 2])), dim=-1
    )


def lab_to_linear_rgb(lab: torch.Tensor) -> torch.Tensor:
    dt = torch.float64 if lab.dtype == torch.float64 else torch.float32
    lf = lab.to(dtype=dt)
    fy = (lf[..., 0] + 16.0) / 116.0
    f3 = torch.stack((lf[..., 1] / 500.0 + fy, fy, fy - lf[..., 2] / 200.0), dim=-1)
    rel = torch.where(f3 > _LAB_DELTA, f3 * f3 * f3, (116.0 * f3 - 16.0) / _LAB_KAPPA)
    return (rel * torch.tensor(_WHITE_D65, dtype=dt, device=lf.device)) @ torch.tensor(
        _XYZ_TO_SRGB_ROWS, dtype=dt, device=lf.device
    ).t()


def compress_chroma_to_linear_srgb(lab: torch.Tensor, steps: int = 20) -> tuple[torch.Tensor, torch.Tensor]:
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
        probe = lab_to_linear_rgb(torch.stack((req[:, 0], req[:, 1] * mid, req[:, 2] * mid), dim=-1))
        fits = torch.all((probe >= -1e-6) & (probe <= 1.0 + 1e-6), dim=-1)
        lo = torch.where(fits, mid, lo)
        hi = torch.where(fits, hi, mid)
    linear = linear.clone()
    factors = factors.clone()
    linear[outside] = lab_to_linear_rgb(torch.stack((req[:, 0], req[:, 1] * lo, req[:, 2] * lo), dim=-1))
    factors[outside] = lo
    return linear.clamp(0.0, 1.0), factors


def smoothstep(value: torch.Tensor) -> torch.Tensor:
    t = value.clamp(0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _edge_slope(h0: float, h1: float, m0: float, m1: float) -> float:
    d = ((2.0 * h0 + h1) * m0 - h0 * m1) / (h0 + h1)
    return 0.0 if d * m0 <= 0.0 else (3.0 * m0 if m0 * m1 <= 0.0 and abs(d) > abs(3.0 * m0) else d)


def eval_pchip(knots_x: Sequence[float], knots_y: Sequence[float], query: torch.Tensor) -> torch.Tensor:
    if (m := len(knots_x)) != len(knots_y) or m < 3:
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
    xt, yt, ht, dt = (torch.tensor(v, dtype=query.dtype, device=query.device) for v in (knots_x, knots_y, h, slopes))
    xc = query.clamp(knots_x[0], knots_x[-1])
    idx = torch.searchsorted(xt[1:-1], xc, right=True)
    hk = ht[idx]
    t = (xc - xt[idx]) / hk
    t2 = t * t
    t3 = t * t * t
    return (
        (2.0 * t3 - 3.0 * t2 + 1.0) * yt[idx]
        + (t3 - 2.0 * t2 + t) * hk * dt[idx]
        + (-2.0 * t3 + 3.0 * t2) * yt[idx + 1]
        + (t3 - t2) * hk * dt[idx + 1]
    )


def enforce_monotone_knots(knots_x: Sequence[float], raw_y: Sequence[float], min_step: float = 0.25) -> list[float]:
    ys = list(raw_y)
    for idx in range(2, len(ys) - 1):
        ys[idx] = max(ys[idx - 1] + min_step, min(ys[idx], knots_x[-1] - (len(ys) - 1 - idx) * min_step))
    return ys


def compute_luma_quantiles(luma: torch.Tensor) -> tuple[list[float], torch.Tensor]:
    lf = luma.to(torch.float64)
    mids = [
        float(v.item())
        for v in torch.quantile(lf, torch.tensor(QUANTILE_MIDS, dtype=torch.float64, device=luma.device))
    ]
    return mids, torch.quantile(lf, torch.tensor(QUANTILE_BOUNDS, dtype=torch.float64, device=luma.device))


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
    conf = smoothstep((chroma - conf_lo) / conf_span)
    return (
        torch.where(lightness <= protect_l, lightness, eval_pchip(kx, ky, lightness)),
        chroma * torch.exp(conf * eval_pchip(kx, kgain, lightness)),
        hue_deg + conf * eval_pchip(kx, kdh, lightness),
    )


def grey_closing_2d(channel: torch.Tensor, kernel: int) -> torch.Tensor:
    p = kernel // 2
    dil = F.max_pool2d(F.pad(channel, (p, p, p, p), mode="replicate"), kernel_size=kernel, stride=1)
    return -F.max_pool2d(F.pad(-dil, (p, p, p, p), mode="replicate"), kernel_size=kernel, stride=1)


def box_blur_2d(channel: torch.Tensor, radius: int) -> torch.Tensor:
    return (
        channel
        if radius <= 0
        else F.avg_pool2d(F.pad(channel, (radius, radius, radius, radius), mode="reflect"), 2 * radius + 1, 1)
    )


def guided_filter_2d(guide: torch.Tensor, src: torch.Tensor, radius: int = 8, eps: float = 1e-3) -> torch.Tensor:
    mi = box_blur_2d(guide, radius)
    mp = box_blur_2d(src, radius)
    a = (box_blur_2d(guide * src, radius) - mi * mp) / (
        (box_blur_2d(guide * guide, radius) - mi * mi).clamp(min=0.0) + eps
    )
    return (box_blur_2d(a, radius) * guide + box_blur_2d(mp - a * mi, radius)).clamp(0.0, 1.0)


def gaussian_blur_2d(channel: torch.Tensor, sigma: float = 5.0) -> torch.Tensor:
    r = max(1, math.ceil(2.5 * sigma))
    k1 = torch.exp(-0.5 * (torch.arange(-r, r + 1, dtype=channel.dtype, device=channel.device) / sigma) ** 2)
    k1 = k1 / k1.sum()
    return F.conv2d(
        F.pad(
            F.conv2d(F.pad(channel, (r, r, 0, 0), mode="reflect"), k1.view(1, 1, 1, -1)), (0, 0, r, r), mode="reflect"
        ),
        k1.view(1, 1, -1, 1),
    )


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
    sf, hr, sh = (max(0.0, min(1.0, float(v))) * strength for v in (shadow_floor, highlight_rolloff, sun_halation))
    if sf == 0.0 and hr == 0.0 and sh == 0.0:
        return linear_rgb
    out_lin = linear_rgb
    lab = linear_rgb_to_lab(linear_rgb)
    luma = lab[..., 0]
    ch_a = lab[..., 1]
    ch_b = lab[..., 2]
    floor_l = 0.0
    if sf > 0.0:
        img_p1 = float(torch.quantile(luma.reshape(-1).to(torch.float32), 0.01).item())
        floor_l = min(sf * 14.0, max(0.0, 11.0 + 8.0 * max(0.0, min(1.0, float(shadow_floor))) - img_p1) * 1.15)
    if floor_l > 0.0 or hr > 0.0:
        kx = [0.0, 12.0, 24.0, 36.0, 65.0, 90.0, 95.0, 100.0]
        ky = [
            floor_l,
            12.0 + floor_l * 0.66,
            24.0 + floor_l * 0.32,
            36.0,
            65.0,
            90.0,
            95.0 - 2.4 * hr,
            100.0 - 3.8 * hr,
        ]
        damp = torch.where(luma <= 20.0, torch.ones_like(line_mask), 1.0 - 0.55 * line_mask)
        new_l = luma + (eval_pchip(kx, ky, luma) - luma) * damp
        hi_w = smoothstep((luma - 91.0) / 6.0) * hr
        new_b = ch_b - (floor_l / 14.0) * 3.0 * (1.0 - smoothstep(luma / 36.0)) * (1.0 - skin_mask) + 2.6 * hi_w
        out_lin, _ = compress_chroma_to_linear_srgb(torch.stack((new_l, ch_a + 1.2 * hi_w, new_b), dim=-1))
    if sh > 0.0:
        sun_core = smoothstep((luma - 90.0) / 5.0)
        md = min(luma.shape[0], luma.shape[1])
        s2d = sun_core.unsqueeze(0).unsqueeze(0)
        halo = (
            (
                0.60 * gaussian_blur_2d(s2d, sigma=max(4.0, 0.008 * md))
                + 0.40 * gaussian_blur_2d(s2d, sigma=max(10.0, 0.020 * md))
            )
            .squeeze(0)
            .squeeze(0)
        )
        mask = (1.0 - sun_core) * smoothstep((luma - 28.0) / 24.0) * (1.0 - line_mask) * (0.45 + 0.55 * skin_mask)
        tint = torch.tensor((1.0, 0.44, 0.26), dtype=out_lin.dtype, device=out_lin.device).view(1, 1, 3)
        out_lin = (out_lin + (sh * 0.26 * halo * mask).unsqueeze(-1) * tint).clamp(0.0, 1.0)
    return out_lin

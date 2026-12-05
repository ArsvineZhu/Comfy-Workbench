"""Pure NumPy/Pillow CIELAB transforms, ambient-aware skin gating, and per-image photometry extraction."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import cast

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageOps

_SRGB_TO_XYZ = np.array(
    [
        [0.4124564, 0.3575761, 0.1804375],
        [0.2126729, 0.7151522, 0.0721750],
        [0.0193339, 0.1191920, 0.9503041],
    ],
    dtype=np.float64,
)
_XYZ_TO_SRGB = np.array(
    [
        [3.2404548360214087, -1.5371388501025751, -0.4985315468684810],
        [-0.9692663898756538, 1.8760109288424910, 0.041556082346673545],
        [0.05564341960421367, -0.20402585426769818, 1.0572251624579290],
    ],
    dtype=np.float64,
)
_WHITE_D65 = _SRGB_TO_XYZ.sum(axis=1)
_LAB_EPS = 216.0 / 24389.0
_LAB_KAPPA = 24389.0 / 27.0
_LAB_DELTA = 6.0 / 29.0

QUANTILE_BOUNDS: tuple[float, ...] = (0.0, 0.20, 0.40, 0.62, 0.84, 1.0)
QUANTILE_MIDS: tuple[float, ...] = (0.10, 0.30, 0.51, 0.73, 0.92)
_FEATURE_WEIGHTS = np.array([1.6, 1.2, 1.1, 0.8, 1.2, 1.3, 0.7], dtype=np.float64)


def srgb_to_linear_np(rgb: NDArray[np.float32]) -> NDArray[np.float32]:
    """Convert `[0, 1]` sRGB float32 array to linear light."""
    clamped = np.clip(rgb, 0.0, 1.0)
    low = clamped / np.float32(12.92)
    high = np.power(np.clip((clamped + np.float32(0.055)) / np.float32(1.055), 0.0, None), np.float32(2.4))
    return np.where(clamped <= np.float32(0.04045), low, high).astype(np.float32)


def linear_to_srgb_np(linear: NDArray[np.float32]) -> NDArray[np.float32]:
    """Convert `[0, 1]` linear light float32 array to sRGB."""
    clamped = np.clip(linear, 0.0, 1.0)
    low = clamped * np.float32(12.92)
    safe = np.clip(clamped, np.float32(1e-12), None)
    high = np.float32(1.055) * np.power(safe, np.float32(1.0 / 2.4)) - np.float32(0.055)
    return np.where(clamped <= np.float32(0.0031308), low, high).astype(np.float32)


def linear_rgb_to_lab_np(linear_rgb: NDArray[np.float32]) -> NDArray[np.float32]:
    """Convert linear sRGB `(..., 3)` array to CIE Lab (D65)."""
    lin = np.asarray(linear_rgb, dtype=np.float64)
    xyz = lin @ _SRGB_TO_XYZ.T
    rel = xyz / _WHITE_D65
    ft = np.where(
        rel > _LAB_EPS,
        np.cbrt(np.maximum(rel, _LAB_EPS)),
        (_LAB_KAPPA * rel + 16.0) / 116.0,
    )
    luma = 116.0 * ft[..., 1] - 16.0
    ch_a = 500.0 * (ft[..., 0] - ft[..., 1])
    ch_b = 200.0 * (ft[..., 1] - ft[..., 2])
    return np.stack((luma, ch_a, ch_b), axis=-1).astype(np.float32)


def lab_to_linear_rgb_np(lab: NDArray[np.float32]) -> NDArray[np.float32]:
    """Convert CIE Lab (D65) `(..., 3)` array to unclipped linear sRGB."""
    lab_f = np.asarray(lab, dtype=np.float64)
    fy = (lab_f[..., 0] + 16.0) / 116.0
    fx = lab_f[..., 1] / 500.0 + fy
    fz = fy - lab_f[..., 2] / 200.0
    f3 = np.stack((fx, fy, fz), axis=-1)
    rel = np.where(f3 > _LAB_DELTA, f3 * f3 * f3, (116.0 * f3 - 16.0) / _LAB_KAPPA)
    return ((rel * _WHITE_D65) @ _XYZ_TO_SRGB.T).astype(np.float32)


def lch_to_srgb_hex(luma: float, chroma: float, hue_deg: float) -> str:
    """Convert CIE `(L*, C*, h_deg)` into gamut-compressed `#RRGGBB` sRGB hex."""
    rad = math.radians(hue_deg)
    cos_h, sin_h = math.cos(rad), math.sin(rad)

    def _probe(scale: float) -> NDArray[np.float32]:
        c_val = max(0.0, chroma) * scale
        pt = np.array([luma, c_val * cos_h, c_val * sin_h], dtype=np.float32)
        return lab_to_linear_rgb_np(pt)

    lin = _probe(1.0)
    if np.any((lin < -1e-6) | (lin > 1.0 + 1e-6)):
        lo, hi = 0.0, 1.0
        for _ in range(20):
            mid = 0.5 * (lo + hi)
            cand = _probe(mid)
            if bool(np.all((cand >= -1e-6) & (cand <= 1.0 + 1e-6))):
                lo = mid
            else:
                hi = mid
        lin = _probe(lo)
    srgb = linear_to_srgb_np(np.clip(lin, 0.0, 1.0))
    r, g, b = (round(float(x) * 255.0) for x in srgb.tolist())
    return f"#{max(0, min(255, r)):02X}{max(0, min(255, g)):02X}{max(0, min(255, b)):02X}"


def _smoothstep(value: NDArray[np.float32]) -> NDArray[np.float32]:
    t = np.clip(value, np.float32(0.0), np.float32(1.0))
    return (t * t * (np.float32(3.0) - np.float32(2.0) * t)).astype(np.float32)


def _box_blur_2d(channel: NDArray[np.float32], radius: int) -> NDArray[np.float32]:
    if radius <= 0:
        return channel
    k = 2 * radius + 1
    padded_h = np.pad(channel, ((0, 0), (radius, radius)), mode="edge")
    cs_h = np.pad(np.cumsum(padded_h, axis=1, dtype=np.float64), ((0, 0), (1, 0)), mode="constant")
    horiz = (cs_h[:, k:] - cs_h[:, :-k]) / float(k)
    padded_v = np.pad(horiz, ((radius, radius), (0, 0)), mode="edge")
    cs_v = np.pad(np.cumsum(padded_v, axis=0, dtype=np.float64), ((1, 0), (0, 0)), mode="constant")
    return ((cs_v[k:, :] - cs_v[:-k, :]) / float(k)).astype(np.float32)


def estimate_ambient_cast(lab: NDArray[np.float32]) -> tuple[float, float, float]:
    """Estimate scene `(bg_l50, ambient_a, ambient_b)` from frame borders and non-vivid pixels."""
    h, w, _ = lab.shape
    luma, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    chroma = np.hypot(ch_a, ch_b)
    bh = max(1, h // 7)
    bw = max(1, w // 7)
    border = np.zeros((h, w), dtype=bool)
    border[:bh, :] = True
    border[-bh:, :] = True
    border[:, :bw] = True
    border[:, -bw:] = True

    border_sel = border & (chroma <= 55.0)
    if int(border_sel.sum()) < 32:
        border_sel = border
    bg_l50 = float(np.median(luma[border_sel]))

    cast_sel = border & (luma >= 4.0) & (luma <= 92.0) & (chroma <= 48.0)
    if int(cast_sel.sum()) < 32:
        cast_sel = (luma >= 4.0) & (luma <= 92.0) & (chroma <= 45.0)
    if int(cast_sel.sum()) < 16:
        return bg_l50, 0.0, 0.0
    return bg_l50, float(np.median(ch_a[cast_sel])), float(np.median(ch_b[cast_sel]))


def estimate_skin_mask_lab(lab: NDArray[np.float32]) -> NDArray[np.float32]:
    """Compute `[0, 1]` ambient-aware anime skin probability mask from CIE Lab."""
    bg_l50, amb_a, amb_b = estimate_ambient_cast(lab)
    dark_factor = max(0.0, min(1.0, (48.0 - bg_l50) / 22.0))
    cool_factor = max(0.0, min(1.0, (60.0 - bg_l50) / 14.0)) * max(0.0, min(1.0, (-amb_b - 3.5) / 12.0))
    dim_cool = max(dark_factor, cool_factor)

    lightness = lab[..., 0]
    shift_a = max(-12.0, 0.55 * dim_cool * min(0.0, amb_a))
    shift_b = max(-18.0, 0.72 * dim_cool * min(0.0, amb_b))
    det_a = (lab[..., 1] - np.float32(shift_a)).astype(np.float32)
    det_b = (lab[..., 2] - np.float32(shift_b)).astype(np.float32)
    det_c = np.hypot(det_a, det_b).astype(np.float32)
    det_h = np.remainder(np.degrees(np.arctan2(det_b, det_a)), 360.0).astype(np.float32)

    warm_hue = _smoothstep((det_h - np.float32(4.0)) / np.float32(10.0)) * (
        np.float32(1.0) - _smoothstep((det_h - np.float32(78.0)) / np.float32(14.0))
    )
    chroma_gate = _smoothstep((det_c - np.float32(2.5)) / np.float32(5.0)) * (
        np.float32(1.0) - _smoothstep((det_c - np.float32(48.0)) / np.float32(12.0))
    )
    a_gate = _smoothstep((det_a - np.float32(0.5)) / np.float32(2.2))
    warm_skin = warm_hue * chroma_gate * a_gate

    highlight_allow = (
        _smoothstep((lightness - np.float32(82.0)) / np.float32(6.0))
        * (np.float32(1.0) - _smoothstep((-det_b - np.float32(0.8)) / np.float32(2.0)))
        * _smoothstep((det_a + np.float32(0.5)) / np.float32(2.0))
        * np.float32(0.85)
    )
    gate = np.maximum(warm_skin, highlight_allow)
    luma_cut = np.float32(24.0 - 8.0 * dim_cool)
    luma_floor = _smoothstep((lightness - luma_cut) / np.float32(12.0))
    no_green = np.float32(1.0) - _smoothstep((-det_a - np.float32(0.5)) / np.float32(2.0))
    no_cool_blue = np.float32(1.0) - _smoothstep((-det_b - np.float32(1.5)) / np.float32(2.0)) * (
        np.float32(1.0) - _smoothstep((det_a - np.float32(4.0)) / np.float32(3.0))
    )
    return np.clip(gate * luma_floor * no_green * no_cool_blue, 0.0, 1.0).astype(np.float32)


def _estimate_halation_score(lab: NDArray[np.float32], skin_mask: NDArray[np.float32]) -> float:
    luma, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    sun_core = _smoothstep((luma - np.float32(90.0)) / np.float32(5.0))
    core_frac = float(sun_core.mean())
    if core_frac < 0.004:
        return 0.0
    halo = _box_blur_2d(sun_core, max(2, min(lab.shape[0], lab.shape[1]) // 45))
    ring = (halo > 0.08) & (sun_core < 0.25) & (luma > 30.0) & (skin_mask < 0.35)
    if int(ring.sum()) < 24:
        return round(min(0.65, 0.25 + core_frac * 0.8), 4)
    warmth = float(np.median(0.7 * ch_a[ring] + 0.5 * ch_b[ring]))
    score = max(0.0, min(0.65, (warmth - 1.0) / 18.0 + core_frac * 0.35))
    return round(score, 4)


def extract_image_color_features(
    path: Path,
    *,
    rel_path: str,
    sha256: str,
    max_side: int = 384,
) -> dict[str, object]:
    """Extract per-image CIELAB scene photometry and unshifted 5-quantile skin anchors."""
    with Image.open(path) as opened:
        img = ImageOps.exif_transpose(opened).convert("RGB")
        if max(img.size) > max_side:
            img.thumbnail((max_side, max_side), Image.Resampling.BILINEAR)
        rgb = np.asarray(img, dtype=np.float32) / np.float32(255.0)

    lab = linear_rgb_to_lab_np(srgb_to_linear_np(rgb))
    luma, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    skin_mask = estimate_skin_mask_lab(lab)
    skin_sel = (skin_mask > 0.35) & (luma > 16.0)
    skin_count = int(skin_sel.sum())
    skin_coverage = float(skin_sel.mean())

    bg_sel = skin_mask < 0.25
    if float(bg_sel.mean()) < 0.12:
        bg_sel = np.ones_like(skin_sel, dtype=bool)
    bg_l = luma[bg_sel]
    bg_l10, bg_l50, bg_l90 = (float(x) for x in np.quantile(bg_l, [0.10, 0.50, 0.90]).tolist())

    amb_mask = bg_sel & (luma >= 14.0) & (luma <= 92.0)
    if int(amb_mask.sum()) < 24:
        amb_mask = bg_sel
    ambient_a = float(np.median(ch_a[amb_mask]))
    ambient_b = float(np.median(ch_b[amb_mask]))
    highlight_ratio = float((luma > 90.0).mean())
    black_floor_l, highlight_ceiling_l = (float(x) for x in np.quantile(luma, [0.01, 0.98]).tolist())
    halation = _estimate_halation_score(lab, skin_mask)

    base: dict[str, object] = {
        "relPath": rel_path,
        "sha256": sha256,
        "bgL10": round(bg_l10, 3),
        "bgL50": round(bg_l50, 3),
        "bgL90": round(bg_l90, 3),
        "highlightRatio": round(highlight_ratio, 4),
        "ambientA": round(ambient_a, 3),
        "ambientB": round(ambient_b, 3),
        "blackFloorL": round(black_floor_l, 3),
        "highlightCeilingL": round(highlight_ceiling_l, 3),
        "halationScore": round(halation, 4),
        "skinCoverage": round(skin_coverage, 4),
    }

    if skin_count < 96 or skin_coverage < 0.015:
        base.update(
            {
                "skipped": True,
                "skipReason": "low_skin_coverage",
                "skinL50": round(bg_l50, 3),
                "skinContrast": 0.0,
                "skinL": [],
                "skinC": [],
                "skinH": [],
            }
        )
        return base

    s_luma = luma[skin_sel]
    s_a = ch_a[skin_sel]
    s_b = ch_b[skin_sel]
    edges = np.quantile(s_luma, QUANTILE_BOUNDS).tolist()
    skin_l_vals = [float(x) for x in np.quantile(s_luma, QUANTILE_MIDS).tolist()]
    for idx in range(1, len(skin_l_vals)):
        if skin_l_vals[idx] < skin_l_vals[idx - 1]:
            skin_l_vals[idx] = skin_l_vals[idx - 1]

    skin_c_vals: list[float] = []
    skin_h_vals: list[float] = []
    for idx in range(5):
        band = (s_luma >= edges[idx]) & (s_luma <= edges[idx + 1])
        if int(band.sum()) < 4:
            band = np.ones_like(s_luma, dtype=bool)
        ma = float(s_a[band].mean())
        mb = float(s_b[band].mean())
        skin_c_vals.append(round(math.hypot(ma, mb), 3))
        skin_h_vals.append(round(math.degrees(math.atan2(mb, ma)) % 360.0, 3))

    base.update(
        {
            "skipped": False,
            "skipReason": "",
            "skinL50": round(skin_l_vals[2], 3),
            "skinContrast": round(skin_l_vals[4] - skin_l_vals[0], 3),
            "skinL": [round(val, 3) for val in skin_l_vals],
            "skinC": skin_c_vals,
            "skinH": skin_h_vals,
        }
    )
    return base


def num_field(mapping: Mapping[str, object], key: str, default: float = 0.0) -> float:
    raw = mapping.get(key, default)
    if isinstance(raw, int | float) and not isinstance(raw, bool):
        return float(raw)
    return default


def num_list_field(mapping: Mapping[str, object], key: str) -> list[float]:
    raw = mapping.get(key)
    if not isinstance(raw, list):
        return []
    return [float(x) for x in cast(list[object], raw) if isinstance(x, int | float) and not isinstance(x, bool)]


def robust_pool(items: Sequence[Mapping[str, object]]) -> list[Mapping[str, object]]:
    if len(items) < 8:
        return list(items)
    vals = np.array([num_field(it, "skinL50", 70.0) for it in items], dtype=np.float64)
    med = float(np.median(vals))
    mad = float(np.median(np.abs(vals - med)))
    cutoff = 3.0 * max(mad, 1.5)
    filtered = [it for it, val in zip(items, vals.tolist(), strict=True) if abs(val - med) <= cutoff]
    return filtered if len(filtered) >= 3 else list(items)


def median_key(items: Sequence[Mapping[str, object]], key: str, default: float = 0.0) -> float:
    return float(np.median([num_field(it, key, default) for it in items]))


def circular_mean_deg(angles_deg: Sequence[float]) -> float:
    s = sum(math.sin(math.radians(a)) for a in angles_deg) / max(1, len(angles_deg))
    c = sum(math.cos(math.radians(a)) for a in angles_deg) / max(1, len(angles_deg))
    return math.degrees(math.atan2(s, c)) % 360.0


def _feature_vec(feat: Mapping[str, object]) -> list[float]:
    return [
        num_field(feat, "bgL50", 55.0),
        num_field(feat, "bgL90", 75.0),
        num_field(feat, "highlightRatio", 0.0) * 100.0,
        num_field(feat, "ambientA", 0.0),
        num_field(feat, "ambientB", 0.0),
        num_field(feat, "skinL50", 70.0),
        num_field(feat, "skinContrast", 15.0),
    ]


def _cluster_label(centroid_l50: float, centroid_b: float, centroid_hi: float) -> str:
    if centroid_l50 < 45.0:
        return "低照度暗光"
    if centroid_b > 8.5 and centroid_l50 < 78.0:
        return "暖调光影"
    if centroid_l50 >= 66.0 or centroid_hi >= 0.12:
        return "高亮光影"
    return "柔和中调"


def classify_cluster_regimes(
    features: Sequence[Mapping[str, object]],
    cluster_count: int = 3,
) -> tuple[dict[str, tuple[str, str]], list[tuple[str, str]]]:
    """Deterministically cluster active images by 7-D scene photometry using K-Means++."""
    active = [f for f in features if not bool(f.get("skipped", False))]
    if not active:
        return {}, [("cluster_0", "柔和中调")]

    k = max(1, min(int(cluster_count), 4, len(active)))
    raw = np.array([_feature_vec(f) for f in active], dtype=np.float64)
    mean = raw.mean(axis=0)
    std = np.maximum(raw.std(axis=0), 1e-3)
    scaled = ((raw - mean) / std) * _FEATURE_WEIGHTS

    rng = np.random.default_rng(42)
    centers: list[NDArray[np.float64]] = [scaled[int(np.argmax(raw[:, 0]))].copy()]
    min_d2 = np.sum((scaled - centers[0]) ** 2, axis=1)
    while len(centers) < k:
        total = float(min_d2.sum())
        if total <= 1e-12:
            break
        probs = min_d2 / total
        idx = int(rng.choice(len(active), p=probs))
        centers.append(scaled[idx].copy())
        min_d2 = np.minimum(min_d2, np.sum((scaled - centers[-1]) ** 2, axis=1))

    centroids = np.stack(centers)
    k_eff = len(centroids)
    labels = np.zeros(len(active), dtype=np.int64)
    for _ in range(32):
        d2 = np.sum((scaled[:, None, :] - centroids[None, :, :]) ** 2, axis=2)
        next_labels = d2.argmin(axis=1)
        if np.array_equal(next_labels, labels):
            break
        labels = next_labels
        for ci in range(k_eff):
            members = scaled[labels == ci]
            if len(members) > 0:
                centroids[ci] = members.mean(axis=0)

    groups: list[tuple[float, float, float, list[int]]] = []
    for ci in range(k_eff):
        idxs = [i for i, lbl in enumerate(labels.tolist()) if lbl == ci]
        if not idxs:
            continue
        sub = raw[idxs]
        groups.append(
            (
                float(np.median(sub[:, 0])),
                float(np.median(sub[:, 4])),
                float(np.median(sub[:, 2])) / 100.0,
                idxs,
            )
        )
    groups.sort(key=lambda item: -item[0])

    assignments: dict[str, tuple[str, str]] = {}
    regime_defs: list[tuple[str, str]] = []
    seen_labels: dict[str, int] = {}
    for rank, (c_l50, c_b, c_hi, idxs) in enumerate(groups):
        cid = f"cluster_{rank}"
        base_lbl = _cluster_label(c_l50, c_b, c_hi)
        seen_labels[base_lbl] = seen_labels.get(base_lbl, 0) + 1
        final_lbl = base_lbl if seen_labels[base_lbl] == 1 else f"{base_lbl} #{seen_labels[base_lbl]}"
        regime_defs.append((cid, final_lbl))
        for idx in idxs:
            rel = str(active[idx]["relPath"])
            img_l50 = num_field(active[idx], "bgL50", c_l50)
            assignments[rel] = (cid, f"聚类 #{rank + 1} · L50={img_l50:.0f}")
    return assignments, regime_defs

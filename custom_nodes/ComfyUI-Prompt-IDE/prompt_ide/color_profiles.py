"""Runtime loader and continuous photometry auto-router for multi-lighting CIELAB calibration profiles."""

from __future__ import annotations

import importlib
import json
import math
import os
import pathlib
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

import torch

from ._types import is_json_dict, is_object_list
from .color import compute_luma_quantiles, enforce_monotone_knots

_SAFE_PROFILE_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_PHOTOMETRY_SCALES: tuple[float, ...] = (18.0, 18.0, 0.15, 10.0, 10.0, 16.0, 14.0)


@dataclass(frozen=True, slots=True)
class ColorRegime:
    id: str
    label: str
    sample_count: int
    low_confidence: bool
    centroid: tuple[float, ...]
    luma: tuple[float, ...]
    chroma: tuple[float, ...]
    hue_deg: tuple[float, ...]
    shadow_floor: float
    highlight_rolloff: float
    sun_halation: float


@dataclass(frozen=True, slots=True)
class ColorCalibrationProfile:
    name: str
    strategy: str
    regimes: tuple[ColorRegime, ...]


@dataclass(frozen=True, slots=True)
class ResolvedProfileGrading:
    kx: list[float]
    ky: list[float]
    kgain: list[float]
    kdh: list[float]
    shadow_floor: float
    highlight_rolloff: float
    sun_halation: float


_PROFILE_CACHE: dict[str, tuple[int, ColorCalibrationProfile]] = {}


def _is_safe_stem(name: str) -> bool:
    return bool(name and name not in {"none", ".", ".."} and _SAFE_PROFILE_RE.fullmatch(name))


def profile_search_dirs() -> list[pathlib.Path]:
    """Return ordered runtime directories searched for `.json` color calibration profiles."""
    dirs: list[pathlib.Path] = []
    if env_dir := os.environ.get("PROMPT_IDE_COLOR_PROFILES_DIR", "").strip():
        cand = pathlib.Path(env_dir).expanduser().resolve()
        if cand.is_dir():
            dirs.append(cand)
    local_dir = (pathlib.Path(__file__).resolve().parent / "color_profiles").resolve()
    if local_dir.is_dir() and local_dir not in dirs:
        dirs.append(local_dir)
    try:
        folder_paths = importlib.import_module("folder_paths")
        models_dir: object = getattr(folder_paths, "models_dir", None)
        if isinstance(models_dir, str | pathlib.Path):
            models_prof = (pathlib.Path(models_dir) / "color_profiles").resolve()
            if models_prof.is_dir() and models_prof not in dirs:
                dirs.append(models_prof)
    except ImportError:
        pass
    return dirs


def list_profile_names() -> list[str]:
    """List sorted available CIELAB calibration profile stems."""
    names: set[str] = set()
    for base in profile_search_dirs():
        for path in base.iterdir():
            if (
                path.is_file()
                and path.suffix.lower() == ".json"
                and not path.name.startswith(".")
                and _is_safe_stem(path.stem)
            ):
                names.add(path.stem)
    return sorted(names)


def _as_float(mapping: Mapping[str, object], key: str, default: float = 0.0) -> float:
    raw = mapping.get(key, default)
    if isinstance(raw, int | float) and not isinstance(raw, bool):
        return float(raw)
    return default


def _as_float5(mapping: Mapping[str, object], key: str) -> tuple[float, ...] | None:
    raw = mapping.get(key)
    if not is_object_list(raw) or len(raw) != 5:
        return None
    out: list[float] = []
    for item in raw:
        if not isinstance(item, int | float) or isinstance(item, bool):
            return None
        out.append(float(item))
    return tuple(out)


def _parse_profile(data: Mapping[str, object], fallback_name: str) -> ColorCalibrationProfile | None:
    if data.get("version") != 1:
        return None
    raw_regimes = data.get("regimes")
    if not is_object_list(raw_regimes):
        return None
    regimes: list[ColorRegime] = []
    for entry in raw_regimes:
        if not is_json_dict(entry):
            continue
        cent = entry.get("centroid")
        anchors = entry.get("skinAnchors")
        filmic = entry.get("filmic")
        if not (is_json_dict(cent) and is_json_dict(anchors) and is_json_dict(filmic)):
            continue
        luma = _as_float5(anchors, "luma")
        chroma = _as_float5(anchors, "chroma")
        hue_deg = _as_float5(anchors, "hueDeg")
        rid = str(entry.get("id") or "").strip()
        if not rid or luma is None or chroma is None or hue_deg is None:
            continue
        centroid = (
            _as_float(cent, "bgL50", 55.0),
            _as_float(cent, "bgL90", 75.0),
            _as_float(cent, "highlightRatio", 0.0),
            _as_float(cent, "ambientA", 0.0),
            _as_float(cent, "ambientB", 0.0),
            _as_float(cent, "skinL50", 70.0),
            _as_float(cent, "skinContrast", 15.0),
        )
        regimes.append(
            ColorRegime(
                id=rid,
                label=str(entry.get("label") or rid),
                sample_count=int(_as_float(entry, "sampleCount", 1.0)),
                low_confidence=bool(entry.get("lowConfidence", False)),
                centroid=centroid,
                luma=luma,
                chroma=chroma,
                hue_deg=hue_deg,
                shadow_floor=max(0.0, min(1.0, _as_float(filmic, "shadowFloor", 0.30))),
                highlight_rolloff=max(0.0, min(1.0, _as_float(filmic, "highlightRolloff", 0.25))),
                sun_halation=max(0.0, min(1.0, _as_float(filmic, "sunHalation", 0.35))),
            )
        )
    if not regimes:
        return None
    return ColorCalibrationProfile(
        name=str(data.get("name") or fallback_name),
        strategy=str(data.get("strategy") or "semantic"),
        regimes=tuple(regimes),
    )


def load_color_profile(name: str) -> ColorCalibrationProfile | None:
    """Load and mtime-cache a version-1 CIELAB calibration profile by stem name."""
    clean = name.strip()
    if not _is_safe_stem(clean):
        return None
    for base in profile_search_dirs():
        resolved_base = base.resolve()
        candidate = (resolved_base / f"{clean}.json").resolve()
        if candidate.parent != resolved_base or not candidate.is_file():
            continue
        cache_key = str(candidate)
        mtime = candidate.stat().st_mtime_ns
        cached = _PROFILE_CACHE.get(cache_key)
        if cached is not None and cached[0] == mtime:
            return cached[1]
        try:
            raw: object = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not is_json_dict(raw):
            return None
        parsed = _parse_profile(raw, clean)
        if parsed is None:
            return None
        _PROFILE_CACHE[cache_key] = (mtime, parsed)
        return parsed
    return None


def measure_frame_photometry(lab: torch.Tensor, skin_mask: torch.Tensor) -> tuple[float, ...]:
    """Compute 7-D scene photometry vector `(bgL50, bgL90, highlightRatio, ambientA, ambientB, skinL50, skinContrast)`."""
    luma, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    bg_sel = skin_mask < 0.25
    if float(bg_sel.to(torch.float32).mean().item()) < 0.12:
        bg_sel = torch.ones_like(bg_sel)
    bg_l = luma[bg_sel].to(torch.float32)
    q_pts = torch.tensor((0.50, 0.90), dtype=torch.float32, device=lab.device)
    bg_q = torch.quantile(bg_l, q_pts)
    bg_l50, bg_l90 = float(bg_q[0].item()), float(bg_q[1].item())

    amb_mask = bg_sel & (luma >= 14.0) & (luma <= 92.0)
    if int(amb_mask.sum().item()) < 24:
        amb_mask = bg_sel
    amb_a = float(torch.median(ch_a[amb_mask].to(torch.float32)).item())
    amb_b = float(torch.median(ch_b[amb_mask].to(torch.float32)).item())
    hi_ratio = float((luma > 90.0).to(torch.float32).mean().item())

    skin_sel = (skin_mask > 0.35) & (luma > 16.0)
    if int(skin_sel.sum().item()) >= 64:
        sq = torch.tensor((0.10, 0.51, 0.92), dtype=torch.float32, device=lab.device)
        sq_vals = torch.quantile(luma[skin_sel].to(torch.float32), sq)
        s10, s50, s90 = float(sq_vals[0].item()), float(sq_vals[1].item()), float(sq_vals[2].item())
        skin_l50, skin_contrast = s50, max(0.0, s90 - s10)
    else:
        skin_l50, skin_contrast = bg_l50, 0.0
    return (bg_l50, bg_l90, hi_ratio, amb_a, amb_b, skin_l50, skin_contrast)


def _compute_regime_weights(
    regimes: Sequence[ColorRegime],
    photometry: Sequence[float],
    lighting_mode: str,
) -> list[float]:
    if lighting_mode != "auto":
        for idx, reg in enumerate(regimes):
            if reg.id == lighting_mode:
                return [1.0 if i == idx else 0.0 for i in range(len(regimes))]

    has_confident = any(not reg.low_confidence for reg in regimes)
    d2_list: list[float] = []
    for reg in regimes:
        d2 = sum(((photometry[k] - reg.centroid[k]) / _PHOTOMETRY_SCALES[k]) ** 2 for k in range(7))
        if has_confident and reg.low_confidence:
            d2 += 0.55
        d2_list.append(d2)
    min_d2 = min(d2_list)
    raw_w = [math.exp(-0.5 * (d2 - min_d2)) for d2 in d2_list]
    total = sum(raw_w) or 1.0
    return [w / total for w in raw_w]


def _blend_targets(
    regimes: Sequence[ColorRegime], weights: Sequence[float]
) -> tuple[list[float], list[float], list[float]]:
    luma_t = [sum(weights[i] * regimes[i].luma[k] for i in range(len(regimes))) for k in range(5)]
    chroma_t = [sum(weights[i] * regimes[i].chroma[k] for i in range(len(regimes))) for k in range(5)]
    hue_t: list[float] = []
    for k in range(5):
        sin_s = sum(weights[i] * math.sin(math.radians(regimes[i].hue_deg[k])) for i in range(len(regimes)))
        cos_s = sum(weights[i] * math.cos(math.radians(regimes[i].hue_deg[k])) for i in range(len(regimes)))
        hue_t.append(math.degrees(math.atan2(sin_s, cos_s)) % 360.0)
    return luma_t, chroma_t, hue_t


def resolve_profile_target(
    lab: torch.Tensor,
    skin_mask: torch.Tensor,
    profile: ColorCalibrationProfile,
    *,
    protect_l: float,
    lighting_mode: str = "auto",
) -> ResolvedProfileGrading | None:
    """Match a generated frame against calibration regimes and emit monotone PCHIP anchor curves."""
    skin_sel = (skin_mask > 0.35) & (lab[..., 0] > protect_l + 0.5)
    if int(skin_sel.sum().item()) < 64:
        return None

    photometry = measure_frame_photometry(lab, skin_mask)
    weights = _compute_regime_weights(profile.regimes, photometry, lighting_mode)
    t_luma, t_chroma, t_hue = _blend_targets(profile.regimes, weights)

    s_luma = lab[..., 0][skin_sel].to(torch.float64)
    s_a = lab[..., 1][skin_sel].to(torch.float64)
    s_b = lab[..., 2][skin_sel].to(torch.float64)
    s_qs, s_edges = compute_luma_quantiles(s_luma)

    buckets: list[tuple[float, float, float, float, float, float]] = []
    for i in range(5):
        sm = (s_luma >= s_edges[i]) & (s_luma <= s_edges[i + 1])
        if int(sm.sum().item()) < 4:
            continue
        sl_m = max(protect_l + 0.5, min(98.5, s_qs[i]))
        sma, smb = float(s_a[sm].mean().item()), float(s_b[sm].mean().item())
        sc = math.hypot(sma, smb)
        sh = math.degrees(math.atan2(smb, sma)) % 360.0 if sc >= 1e-3 else t_hue[i]
        buckets.append((sl_m, max(protect_l + 0.5, min(98.5, t_luma[i])), sc, max(0.0, t_chroma[i]), sh, t_hue[i]))

    if not buckets:
        return None

    sx: list[float] = []
    ry: list[float] = []
    cgains: list[float] = []
    dhues: list[float] = []
    for sl_m, tl_m, sc, tc, sh, th in buckets:
        if sx and sl_m <= sx[-1] + 0.75:
            continue
        sx.append(sl_m)
        ry.append(tl_m)
        cgain = math.log(max(tc, 0.5) / max(sc, 0.5)) if sc >= 1.5 else 0.0
        cgains.append(max(-0.8, min(0.9, cgain)))
        raw_dh = ((th - sh + 180.0) % 360.0) - 180.0 if sc >= 2.0 else 0.0
        dhues.append(max(-90.0, min(90.0, raw_dh)))

    if len(sx) == 1:
        x0, y0, g0, h0 = sx[0], ry[0], cgains[0], dhues[0]
        lo_x = max(protect_l + 0.4, x0 - 3.5)
        hi_x = min(99.0, max(lo_x + 1.0, x0 + 3.5))
        sx = [lo_x, hi_x]
        ry = [max(protect_l + 0.4, y0 - 3.0), min(99.0, max(protect_l + 0.8, y0 + 3.0))]
        cgains = [g0, g0]
        dhues = [h0, h0]

    for idx in range(len(sx)):
        sx[idx] = min(99.2 - (len(sx) - 1 - idx) * 0.5, max(protect_l + 0.3 + idx * 0.5, sx[idx]))

    kx = [0.0, float(protect_l), *sx, 100.0]
    ky = enforce_monotone_knots(kx, [0.0, float(protect_l), *ry, 100.0])
    shadow_floor = sum(weights[i] * profile.regimes[i].shadow_floor for i in range(len(weights)))
    highlight_rolloff = sum(weights[i] * profile.regimes[i].highlight_rolloff for i in range(len(weights)))
    sun_halation = sum(weights[i] * profile.regimes[i].sun_halation for i in range(len(weights)))
    return ResolvedProfileGrading(
        kx=kx,
        ky=ky,
        kgain=[0.0, 0.0, *cgains, 0.0],
        kdh=[0.0, 0.0, *dhues, 0.0],
        shadow_floor=shadow_floor,
        highlight_rolloff=highlight_rolloff,
        sun_halation=sun_halation,
    )

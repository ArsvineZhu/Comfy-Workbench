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
from typing import TYPE_CHECKING

from ._types import is_json_dict, is_object_list

if TYPE_CHECKING:
    import torch

_SAFE_PROFILE_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_PHOTOMETRY_SCALES: tuple[float, ...] = (18.0, 18.0, 0.15, 10.0, 10.0, 16.0, 14.0)
_CENTROID_KEYS: tuple[str, ...] = (
    "bgL50",
    "bgL90",
    "highlightRatio",
    "ambientA",
    "ambientB",
    "skinL50",
    "skinContrast",
)
_FILMIC_KEYS: tuple[str, ...] = ("shadowFloor", "highlightRolloff", "sunHalation")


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
    dirs: list[pathlib.Path] = []
    env_dir = os.environ.get("PROMPT_IDE_COLOR_PROFILES_DIR", "").strip()
    if env_dir and (cand := pathlib.Path(env_dir).expanduser().resolve()).is_dir():
        dirs.append(cand)
    local_dir = (pathlib.Path(__file__).resolve().parent / "color_profiles").resolve()
    if local_dir.is_dir() and local_dir not in dirs:
        dirs.append(local_dir)
    try:
        models_dir: object = getattr(importlib.import_module("folder_paths"), "models_dir", None)
        if (
            isinstance(models_dir, str | pathlib.Path)
            and (models_prof := (pathlib.Path(models_dir) / "color_profiles").resolve()).is_dir()
            and models_prof not in dirs
        ):
            dirs.append(models_prof)
    except ImportError:
        pass
    return dirs


def list_profile_names() -> list[str]:
    return sorted(
        {
            p.stem
            for base in profile_search_dirs()
            for p in base.iterdir()
            if p.is_file() and p.suffix.lower() == ".json" and not p.name.startswith(".") and _is_safe_stem(p.stem)
        }
    )


def _req_float(mapping: Mapping[str, object], key: str) -> float | None:
    raw = mapping.get(key)
    if not isinstance(raw, int | float) or isinstance(raw, bool) or not math.isfinite(float(raw)):
        return None
    return float(raw)


def _as_float5(mapping: Mapping[str, object], key: str) -> tuple[float, ...] | None:
    raw = mapping.get(key)
    if not is_object_list(raw) or len(raw) != 5:
        return None
    out: list[float] = []
    for item in raw:
        if not isinstance(item, int | float) or isinstance(item, bool) or not math.isfinite(float(item)):
            return None
        out.append(float(item))
    return tuple(out)


def _parse_regime(entry: Mapping[str, object]) -> ColorRegime | None:
    raw_id, raw_label = entry.get("id"), entry.get("label")
    if not isinstance(raw_id, str) or not raw_id.strip() or (raw_label is not None and not isinstance(raw_label, str)):
        return None
    raw_sc, raw_lc = entry.get("sampleCount", 1), entry.get("lowConfidence", False)
    if (
        not isinstance(raw_sc, int | float)
        or isinstance(raw_sc, bool)
        or not math.isfinite(float(raw_sc))
        or int(raw_sc) < 0
    ):
        return None
    cent, anchors, filmic = entry.get("centroid"), entry.get("skinAnchors"), entry.get("filmic")
    if not isinstance(raw_lc, bool) or not (is_json_dict(cent) and is_json_dict(anchors) and is_json_dict(filmic)):
        return None
    cent_vals = [_req_float(cent, k) for k in _CENTROID_KEYS]
    film_vals = [_req_float(filmic, k) for k in _FILMIC_KEYS]
    luma, chroma, hue_deg = _as_float5(anchors, "luma"), _as_float5(anchors, "chroma"), _as_float5(anchors, "hueDeg")
    if any(v is None for v in (*cent_vals, *film_vals)) or luma is None or chroma is None or hue_deg is None:
        return None
    rid = raw_id.strip()
    c_tuple = tuple(float(v) for v in cent_vals if v is not None)
    f_list = [max(0.0, min(1.0, float(v))) for v in film_vals if v is not None]
    return ColorRegime(
        id=rid,
        label=raw_label.strip() if isinstance(raw_label, str) and raw_label.strip() else rid,
        sample_count=int(raw_sc),
        low_confidence=raw_lc,
        centroid=c_tuple,
        luma=luma,
        chroma=chroma,
        hue_deg=hue_deg,
        shadow_floor=f_list[0],
        highlight_rolloff=f_list[1],
        sun_halation=f_list[2],
    )


def parse_color_profile(data: Mapping[str, object], fallback_name: str) -> ColorCalibrationProfile | None:
    raw_name, raw_strategy, raw_regimes = data.get("name"), data.get("strategy"), data.get("regimes")
    if (raw_name is not None and not isinstance(raw_name, str)) or (
        raw_strategy is not None and not isinstance(raw_strategy, str)
    ):
        return None
    if not is_object_list(raw_regimes) or not raw_regimes:
        return None
    regimes: list[ColorRegime] = []
    seen_ids: set[str] = set()
    for entry in raw_regimes:
        if not is_json_dict(entry) or (regime := _parse_regime(entry)) is None or regime.id in seen_ids:
            return None
        seen_ids.add(regime.id)
        regimes.append(regime)
    return ColorCalibrationProfile(
        name=raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else fallback_name,
        strategy=raw_strategy.strip() if isinstance(raw_strategy, str) and raw_strategy.strip() else "semantic",
        regimes=tuple(regimes),
    )


def load_color_profile(name: str) -> ColorCalibrationProfile | None:
    clean = name.strip()
    if not _is_safe_stem(clean):
        return None
    for base in profile_search_dirs():
        resolved_base = base.resolve()
        candidate = (resolved_base / f"{clean}.json").resolve()
        if candidate.parent != resolved_base or not candidate.is_file():
            continue
        cache_key, mtime = str(candidate), candidate.stat().st_mtime_ns
        if (cached := _PROFILE_CACHE.get(cache_key)) is not None and cached[0] == mtime:
            return cached[1]
        try:
            raw: object = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not is_json_dict(raw) or (parsed := parse_color_profile(raw, clean)) is None:
            return None
        _PROFILE_CACHE[cache_key] = (mtime, parsed)
        return parsed
    return None


def measure_frame_photometry(lab: torch.Tensor, skin_mask: torch.Tensor) -> tuple[float, ...]:
    import torch

    luma, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    bg_sel = skin_mask < 0.25
    if float(bg_sel.to(torch.float32).mean().item()) < 0.12:
        bg_sel = torch.ones_like(bg_sel)
    bg_q = torch.quantile(
        luma[bg_sel].to(torch.float32), torch.tensor((0.50, 0.90), dtype=torch.float32, device=lab.device)
    )
    bg_l50, bg_l90 = float(bg_q[0].item()), float(bg_q[1].item())
    amb_mask = bg_sel & (luma >= 14.0) & (luma <= 92.0)
    if int(amb_mask.sum().item()) < 24:
        amb_mask = bg_sel
    amb_a = float(torch.median(ch_a[amb_mask].to(torch.float32)).item())
    amb_b = float(torch.median(ch_b[amb_mask].to(torch.float32)).item())
    hi_ratio = float((luma > 90.0).to(torch.float32).mean().item())
    skin_sel = (skin_mask > 0.35) & (luma > 16.0)
    if int(skin_sel.sum().item()) >= 64:
        sq = torch.quantile(
            luma[skin_sel].to(torch.float32), torch.tensor((0.10, 0.51, 0.92), dtype=torch.float32, device=lab.device)
        )
        skin_l50, skin_contrast = float(sq[1].item()), max(0.0, float(sq[2].item()) - float(sq[0].item()))
    else:
        skin_l50, skin_contrast = bg_l50, 0.0
    return (bg_l50, bg_l90, hi_ratio, amb_a, amb_b, skin_l50, skin_contrast)


def compute_regime_weights(
    regimes: Sequence[ColorRegime], photometry: Sequence[float], lighting_mode: str
) -> list[float]:
    if lighting_mode != "auto":
        for idx, reg in enumerate(regimes):
            if reg.id == lighting_mode:
                return [1.0 if i == idx else 0.0 for i in range(len(regimes))]
    has_confident = any(not reg.low_confidence for reg in regimes)
    d2_list = [
        sum(((photometry[k] - r.centroid[k]) / _PHOTOMETRY_SCALES[k]) ** 2 for k in range(7))
        + (0.55 if has_confident and r.low_confidence else 0.0)
        for r in regimes
    ]
    min_d2 = min(d2_list)
    raw_w = [math.exp(-0.5 * (d2 - min_d2)) for d2 in d2_list]
    total = sum(raw_w) or 1.0
    return [w / total for w in raw_w]


def blend_regime_targets(
    regimes: Sequence[ColorRegime], weights: Sequence[float]
) -> tuple[list[float], list[float], list[float]]:
    luma_t = [sum(weights[i] * regimes[i].luma[k] for i in range(len(regimes))) for k in range(5)]
    chroma_t = [sum(weights[i] * regimes[i].chroma[k] for i in range(len(regimes))) for k in range(5)]
    hue_t = [
        math.degrees(
            math.atan2(
                sum(weights[i] * math.sin(math.radians(regimes[i].hue_deg[k])) for i in range(len(regimes))),
                sum(weights[i] * math.cos(math.radians(regimes[i].hue_deg[k])) for i in range(len(regimes))),
            )
        )
        % 360.0
        for k in range(5)
    ]
    return luma_t, chroma_t, hue_t


def resolve_profile_target(
    lab: torch.Tensor,
    skin_mask: torch.Tensor,
    profile: ColorCalibrationProfile,
    *,
    protect_l: float,
    lighting_mode: str = "auto",
) -> ResolvedProfileGrading | None:
    import torch

    from .color import compute_luma_quantiles, enforce_monotone_knots

    skin_sel = (skin_mask > 0.35) & (lab[..., 0] > protect_l + 0.5)
    if int(skin_sel.sum().item()) < 64:
        return None
    weights = compute_regime_weights(profile.regimes, measure_frame_photometry(lab, skin_mask), lighting_mode)
    t_luma, t_chroma, t_hue = blend_regime_targets(profile.regimes, weights)
    s_luma, s_a, s_b = (lab[..., c][skin_sel].to(torch.float64) for c in (0, 1, 2))
    s_qs, s_edges = compute_luma_quantiles(s_luma)
    buckets: list[tuple[float, float, float, float, float, float]] = []
    for i in range(5):
        sm = (s_luma >= s_edges[i]) & (s_luma <= s_edges[i + 1])
        if int(sm.sum().item()) < 4:
            continue
        sma, smb = float(s_a[sm].mean().item()), float(s_b[sm].mean().item())
        sc = math.hypot(sma, smb)
        sh = math.degrees(math.atan2(smb, sma)) % 360.0 if sc >= 1e-3 else t_hue[i]
        buckets.append(
            (
                max(protect_l + 0.5, min(98.5, s_qs[i])),
                max(protect_l + 0.5, min(98.5, t_luma[i])),
                sc,
                max(0.0, t_chroma[i]),
                sh,
                t_hue[i],
            )
        )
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
        cgains.append(max(-0.8, min(0.9, math.log(max(tc, 0.5) / max(sc, 0.5)) if sc >= 1.5 else 0.0)))
        dhues.append(max(-90.0, min(90.0, ((th - sh + 180.0) % 360.0) - 180.0 if sc >= 2.0 else 0.0)))

    if len(sx) == 1:
        x0, y0, g0, h0 = sx[0], ry[0], cgains[0], dhues[0]
        lo_x = max(protect_l + 0.4, x0 - 3.5)
        sx, ry = (
            [lo_x, min(99.0, max(lo_x + 1.0, x0 + 3.5))],
            [max(protect_l + 0.4, y0 - 3.0), min(99.0, max(protect_l + 0.8, y0 + 3.0))],
        )
        cgains, dhues = [g0, g0], [h0, h0]
    for idx in range(len(sx)):
        sx[idx] = min(99.2 - (len(sx) - 1 - idx) * 0.5, max(protect_l + 0.3 + idx * 0.5, sx[idx]))
    kx = [0.0, float(protect_l), *sx, 100.0]
    return ResolvedProfileGrading(
        kx=kx,
        ky=enforce_monotone_knots(kx, [0.0, float(protect_l), *ry, 100.0]),
        kgain=[0.0, 0.0, *cgains, 0.0],
        kdh=[0.0, 0.0, *dhues, 0.0],
        shadow_floor=sum(weights[i] * profile.regimes[i].shadow_floor for i in range(len(weights))),
        highlight_rolloff=sum(weights[i] * profile.regimes[i].highlight_rolloff for i in range(len(weights))),
        sun_halation=sum(weights[i] * profile.regimes[i].sun_halation for i in range(len(weights))),
    )

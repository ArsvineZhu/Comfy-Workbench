from __future__ import annotations

import contextlib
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
_CENTROID_KEYS = ("bgL50", "bgL90", "highlightRatio", "ambientA", "ambientB", "skinL50", "skinContrast")
_FILMIC_KEYS = ("shadowFloor", "highlightRolloff", "sunHalation")
_PROFILE_CACHE: dict[str, tuple[int, ColorCalibrationProfile]] = {}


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


def _is_safe_stem(name: str) -> bool:
    return bool(name and name not in {"none", ".", ".."} and _SAFE_PROFILE_RE.fullmatch(name))


def profile_search_dirs() -> list[pathlib.Path]:
    dirs: list[pathlib.Path] = []
    if (env_dir := os.environ.get("PROMPT_IDE_COLOR_PROFILES_DIR", "").strip()) and (
        cand := pathlib.Path(env_dir).expanduser().resolve()
    ).is_dir():
        dirs.append(cand)
    if (
        local_dir := (pathlib.Path(__file__).resolve().parent / "color_profiles").resolve()
    ).is_dir() and local_dir not in dirs:
        dirs.append(local_dir)
    with contextlib.suppress(ImportError):
        mdir: object = getattr(importlib.import_module("folder_paths"), "models_dir", None)
        if (
            isinstance(mdir, str | pathlib.Path)
            and (mp := (pathlib.Path(mdir) / "color_profiles").resolve()).is_dir()
            and mp not in dirs
        ):
            dirs.append(mp)
    return dirs


def list_profile_names() -> list[str]:
    return sorted(
        {
            p.stem
            for b in profile_search_dirs()
            for p in b.iterdir()
            if p.is_file() and p.suffix.lower() == ".json" and not p.name.startswith(".") and _is_safe_stem(p.stem)
        }
    )


def _req_float(mapping: Mapping[str, object], key: str) -> float | None:
    return (
        float(raw)
        if isinstance(raw := mapping.get(key), int | float) and not isinstance(raw, bool) and math.isfinite(float(raw))
        else None
    )


def _as_float5(mapping: Mapping[str, object], key: str) -> tuple[float, ...] | None:
    if not is_object_list(raw := mapping.get(key)) or len(raw) != 5:
        return None
    vals = [float(x) for x in raw if isinstance(x, int | float) and not isinstance(x, bool) and math.isfinite(float(x))]
    return tuple(vals) if len(vals) == 5 else None


def _parse_regime(entry: Mapping[str, object]) -> ColorRegime | None:
    raw_id = entry.get("id")
    raw_label = entry.get("label")
    sc = entry.get("sampleCount", 1)
    lc = entry.get("lowConfidence", False)
    if not isinstance(raw_id, str) or not raw_id.strip() or (raw_label is not None and not isinstance(raw_label, str)):
        return None
    if not isinstance(sc, int | float) or isinstance(sc, bool) or not math.isfinite(float(sc)) or int(sc) < 0:
        return None
    cent = entry.get("centroid")
    anc = entry.get("skinAnchors")
    film = entry.get("filmic")
    if not isinstance(lc, bool) or not (is_json_dict(cent) and is_json_dict(anc) and is_json_dict(film)):
        return None
    cv = [_req_float(cent, k) for k in _CENTROID_KEYS]
    fv = [_req_float(film, k) for k in _FILMIC_KEYS]
    luma = _as_float5(anc, "luma")
    chroma = _as_float5(anc, "chroma")
    hue_deg = _as_float5(anc, "hueDeg")
    if any(v is None for v in (*cv, *fv)) or luma is None or chroma is None or hue_deg is None:
        return None
    rid = raw_id.strip()
    fl = [max(0.0, min(1.0, float(v))) for v in fv if v is not None]
    lbl = raw_label.strip() if isinstance(raw_label, str) and raw_label.strip() else rid
    return ColorRegime(
        rid, lbl, int(sc), lc, tuple(float(v) for v in cv if v is not None), luma, chroma, hue_deg, fl[0], fl[1], fl[2]
    )


def parse_color_profile(data: Mapping[str, object], fallback_name: str) -> ColorCalibrationProfile | None:
    rn = data.get("name")
    rs = data.get("strategy")
    rr = data.get("regimes")
    if (
        (rn is not None and not isinstance(rn, str))
        or (rs is not None and not isinstance(rs, str))
        or not is_object_list(rr)
        or not rr
    ):
        return None
    regimes = list[ColorRegime]()
    seen = set[str]()
    for entry in rr:
        if not is_json_dict(entry) or (reg := _parse_regime(entry)) is None or reg.id in seen:
            return None
        seen.add(reg.id)
        regimes.append(reg)
    return ColorCalibrationProfile(
        rn.strip() if isinstance(rn, str) and rn.strip() else fallback_name,
        rs.strip() if isinstance(rs, str) and rs.strip() else "semantic",
        tuple(regimes),
    )


def load_color_profile(name: str) -> ColorCalibrationProfile | None:
    if not _is_safe_stem(clean := name.strip()):
        return None
    for base in profile_search_dirs():
        rbase = base.resolve()
        if (cand := (rbase / f"{clean}.json").resolve()).parent != rbase or not cand.is_file():
            continue
        ck = str(cand)
        mtime = cand.stat().st_mtime_ns
        if (cached := _PROFILE_CACHE.get(ck)) is not None and cached[0] == mtime:
            return cached[1]
        try:
            raw: object = json.loads(cand.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not is_json_dict(raw) or (parsed := parse_color_profile(raw, clean)) is None:
            return None
        _PROFILE_CACHE[ck] = (mtime, parsed)
        return parsed
    return None


def measure_frame_photometry(lab: torch.Tensor, skin_mask: torch.Tensor) -> tuple[float, ...]:
    import torch

    luma = lab[..., 0]
    ch_a = lab[..., 1]
    ch_b = lab[..., 2]
    bg_sel = (
        torch.ones_like(skin_mask < 0.25)
        if float((skin_mask < 0.25).to(torch.float32).mean().item()) < 0.12
        else (skin_mask < 0.25)
    )
    bg_q = torch.quantile(
        luma[bg_sel].to(torch.float32), torch.tensor((0.50, 0.90), dtype=torch.float32, device=lab.device)
    )
    bg_l50 = float(bg_q[0].item())
    bg_l90 = float(bg_q[1].item())
    amb = bg_sel if int((cand_amb := bg_sel & (luma >= 14.0) & (luma <= 92.0)).sum().item()) < 24 else cand_amb
    amb_a = float(torch.median(ch_a[amb].to(torch.float32)).item())
    amb_b = float(torch.median(ch_b[amb].to(torch.float32)).item())
    hi_ratio = float((luma > 90.0).to(torch.float32).mean().item())
    if int((s_sel := (skin_mask > 0.35) & (luma > 16.0)).sum().item()) >= 64:
        sq = torch.quantile(
            luma[s_sel].to(torch.float32), torch.tensor((0.10, 0.51, 0.92), dtype=torch.float32, device=lab.device)
        )
        s_l50 = float(sq[1].item())
        s_con = max(0.0, float(sq[2].item()) - float(sq[0].item()))
    else:
        s_l50 = bg_l50
        s_con = 0.0
    return (bg_l50, bg_l90, hi_ratio, amb_a, amb_b, s_l50, s_con)


def compute_regime_weights(
    regimes: Sequence[ColorRegime], photometry: Sequence[float], lighting_mode: str
) -> list[float]:
    if lighting_mode != "auto":
        for idx, reg in enumerate(regimes):
            if reg.id == lighting_mode:
                return [1.0 if i == idx else 0.0 for i in range(len(regimes))]
    has_conf = any(not r.low_confidence for r in regimes)
    d2s = [
        sum(((photometry[k] - r.centroid[k]) / _PHOTOMETRY_SCALES[k]) ** 2 for k in range(7))
        + (0.55 if has_conf and r.low_confidence else 0.0)
        for r in regimes
    ]
    lo = min(d2s)
    rw = [math.exp(-0.5 * (d2 - lo)) for d2 in d2s]
    tot = sum(rw) or 1.0
    return [w / tot for w in rw]


def blend_regime_targets(
    regimes: Sequence[ColorRegime], weights: Sequence[float]
) -> tuple[list[float], list[float], list[float]]:
    n = len(regimes)
    lt = [sum(weights[i] * regimes[i].luma[k] for i in range(n)) for k in range(5)]
    ct = [sum(weights[i] * regimes[i].chroma[k] for i in range(n)) for k in range(5)]
    ht = [
        math.degrees(
            math.atan2(
                sum(weights[i] * math.sin(math.radians(regimes[i].hue_deg[k])) for i in range(n)),
                sum(weights[i] * math.cos(math.radians(regimes[i].hue_deg[k])) for i in range(n)),
            )
        )
        % 360.0
        for k in range(5)
    ]
    return lt, ct, ht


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

    if int((s_sel := (skin_mask > 0.35) & (lab[..., 0] > protect_l + 0.5)).sum().item()) < 64:
        return None
    w = compute_regime_weights(profile.regimes, measure_frame_photometry(lab, skin_mask), lighting_mode)
    t_l, t_c, t_h = blend_regime_targets(profile.regimes, w)
    s_l, s_a, s_b = (lab[..., ch][s_sel].to(torch.float64) for ch in (0, 1, 2))
    s_qs, s_edges = compute_luma_quantiles(s_l)
    sx = list[float]()
    ry = list[float]()
    cg = list[float]()
    dh = list[float]()
    for i in range(5):
        if int((sm := (s_l >= s_edges[i]) & (s_l <= s_edges[i + 1])).sum().item()) >= 4:
            sma = float(s_a[sm].mean().item())
            smb = float(s_b[sm].mean().item())
            sc = math.hypot(sma, smb)
            tc = max(0.0, t_c[i])
            sh = math.degrees(math.atan2(smb, sma)) % 360.0 if sc >= 1e-3 else t_h[i]
            sl_m = max(protect_l + 0.5, min(98.5, s_qs[i]))
            tl_m = max(protect_l + 0.5, min(98.5, t_l[i]))
            if not sx or sl_m > sx[-1] + 0.75:
                sx.append(sl_m)
                ry.append(tl_m)
                cg.append(max(-0.8, min(0.9, math.log(max(tc, 0.5) / max(sc, 0.5)) if sc >= 1.5 else 0.0)))
                dh.append(max(-90.0, min(90.0, ((t_h[i] - sh + 180.0) % 360.0) - 180.0 if sc >= 2.0 else 0.0)))
    if not sx:
        return None
    if len(sx) == 1:
        x0 = sx[0]
        y0 = ry[0]
        g0 = cg[0]
        h0 = dh[0]
        lo_x = max(protect_l + 0.4, x0 - 3.5)
        sx = [lo_x, min(99.0, max(lo_x + 1.0, x0 + 3.5))]
        ry = [max(protect_l + 0.4, y0 - 3.0), min(99.0, max(protect_l + 0.8, y0 + 3.0))]
        cg = [g0, g0]
        dh = [h0, h0]
    for idx in range(len(sx)):
        sx[idx] = min(99.2 - (len(sx) - 1 - idx) * 0.5, max(protect_l + 0.3 + idx * 0.5, sx[idx]))
    kx = [0.0, float(protect_l), *sx, 100.0]
    n = len(w)
    sf, hr, sh_f = (
        sum(w[i] * getattr(profile.regimes[i], f) for i in range(n))
        for f in ("shadow_floor", "highlight_rolloff", "sun_halation")
    )
    return ResolvedProfileGrading(
        kx,
        enforce_monotone_knots(kx, [0.0, float(protect_l), *ry, 100.0]),
        [0.0, 0.0, *cg, 0.0],
        [0.0, 0.0, *dh, 0.0],
        sf,
        hr,
        sh_f,
    )

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass
from importlib import import_module
from typing import cast

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from . import palette_core as palette

FloatArray = NDArray[np.float64]
BoolArray = NDArray[np.bool_]
Int32Array = NDArray[np.int32]
Uint8Array = NDArray[np.uint8]


def connected_components_with_stats(mask: Uint8Array) -> tuple[int, Int32Array, Int32Array, FloatArray]:
    return cast("Callable[..., tuple[int, Int32Array, Int32Array, FloatArray]]", cv2.connectedComponentsWithStats)(
        mask, connectivity=8
    )


@dataclass(frozen=True, slots=True)
class ColorCandidate:
    hex: str
    score: float = 0.0
    coverage: float = 0.0
    chroma: float = 0.0
    contrast: float = 0.0


@dataclass(frozen=True, slots=True)
class AccentCandidate:
    hex: str
    score: float
    source_core: float
    largest_component: int


def lab_delta_e(first: FloatArray, second: FloatArray) -> float:
    return float(
        cast("Callable[[FloatArray, FloatArray], float]", import_module("skimage.color").deltaE_ciede2000)(
            first, second
        )
    )


def hex_to_lab(hex_color: str) -> FloatArray:
    return cast("FloatArray", palette.rgb_to_lab(np.array([list(bytes.fromhex(hex_color[1:]))], dtype=np.uint8))[0])


def weighted_quantile(values: FloatArray, weights: FloatArray, quantile: float) -> float:
    order = np.argsort(values)
    idx = int(np.searchsorted(np.cumsum(weights[order]), quantile * float(weights.sum()), side="left"))
    return float(values[order[min(idx, len(order) - 1)]])


def same_color_family(first: FloatArray, second: FloatArray) -> bool:
    if lab_delta_e(first, second) < 15.0:
        return True
    c1 = float(np.linalg.norm(first[1:]))
    c2 = float(np.linalg.norm(second[1:]))
    if min(c1, c2) < 10.0:
        return False
    h1 = math.degrees(math.atan2(float(first[2]), float(first[1]))) % 360.0
    h2 = math.degrees(math.atan2(float(second[2]), float(second[1]))) % 360.0
    hd = min(abs(h1 - h2), 360.0 - abs(h1 - h2))
    r1 = c1 / max(float(first[0]), 5.0)
    r2 = c2 / max(float(second[0]), 5.0)
    sim_c = abs(c1 - c2) <= 0.25 * max(c1, c2)
    sim_r = min(r1, r2) >= 0.7 * max(r1, r2)
    return hd <= 25.0 and (sim_c or (hd <= 12.0 and sim_r))


def hue_candidates(
    image: Image.Image, core_weights: FloatArray, outside_skin: BoolArray | None
) -> list[AccentCandidate]:
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    rgb = rgba[..., :3].copy()
    weights = core_weights.copy()
    if outside_skin is not None:
        weights = np.where((rgba[..., 3] > 127) & (weights == 0) & ~outside_skin, 0.05, weights)
    lab = palette.rgb_to_lab(rgb.reshape(-1, 3)).reshape(rgb.shape)
    chroma: FloatArray = np.linalg.norm(lab[..., 1:], axis=2)
    hue = (np.degrees(np.arctan2(lab[..., 2], lab[..., 1])) + 360.0) % 360.0
    hsv = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV))
    eligible = (weights > 0) & (chroma >= 5) & (hsv[..., 1] >= 30) & (hsv[..., 2] >= 45)
    if not bool(np.any(eligible)):
        return []
    fg_center = np.average(lab[core_weights > 0], axis=0, weights=core_weights[core_weights > 0])
    total = float(weights.sum())
    border = np.zeros(weights.shape, dtype=bool)
    border[[0, -1], :] = border[:, [0, -1]] = True
    results: list[AccentCandidate] = []
    for angle in range(0, 360, 15):
        diff = np.abs(hue - angle)
        group = eligible & (np.minimum(diff, 360.0 - diff) <= 15.0)
        if (g_cnt := int(group.sum())) < 20 or (
            cov := float((mass := cast("FloatArray", weights[group])).sum() / total)
        ) < 0.0002:
            continue
        labs = lab[group]
        fam = np.average(labs, axis=0, weights=mass)
        if (mag := float(np.linalg.norm(fam[1:]))) < 1e-6:
            continue
        tc = weighted_quantile(chroma[group], mass, 0.75)
        tgt = np.array([float(fam[0]), float(fam[1]) / mag * tc, float(fam[2]) / mag * tc], dtype=np.float64)
        rv = rgb[group][int(np.square(labs - tgt).sum(axis=1).argmin())]
        nov = float(np.linalg.norm(fam[1:] - fg_center[1:]))
        con = float(np.linalg.norm(fam - fg_center))
        cc, _, stats, _ = connected_components_with_stats(group.astype(np.uint8))
        largest = int(stats[1:, cv2.CC_STAT_AREA].max()) if cc > 1 else 0
        core_sh = float(np.mean(core_weights[group] > 0))
        bg_pen = 0.1 if (float(group.mean()) > 0.12 and float(np.mean(group[border])) > 0.35 and core_sh < 0.5) else 1.0
        sc = (
            (cov**0.15)
            * (0.35 + min(nov / 18.0, 1.8))
            * (0.6 + min(con / 40.0, 2.0))
            * (0.7 + 0.3 * (largest / g_cnt))
            * bg_pen
        )
        results.append(AccentCandidate(f"#{int(rv[0]):02X}{int(rv[1]):02X}{int(rv[2]):02X}", sc, core_sh, largest))
    return sorted(results, key=lambda it: -it.score)


def augment_palette(
    base_candidates: list[ColorCandidate], base: list[ColorCandidate], accents: list[AccentCandidate], max_colors: int
) -> list[ColorCandidate]:
    base_labs = [hex_to_lab(it.hex) for it in base]
    scores = {it.hex: it.score for it in base_candidates}
    base_scores = [scores[it.hex] for it in base]
    possible: list[tuple[float, float, AccentCandidate, FloatArray]] = []
    for it in accents:
        lab = hex_to_lab(it.hex)
        if (cc := float(np.linalg.norm(lab[1:]))) < 12.0 or it.largest_component < 15:
            continue
        if (adj := it.score * math.sqrt(0.4 + 0.6 * it.source_core)) < 0.65 * base_candidates[0].score:
            continue
        pri = adj * min(cc / 20.0, 1.0)
        if (dup := next((i for i, pv in enumerate(base_labs) if same_color_family(lab, pv)), None)) is not None:
            base_scores[dup] = max(base_scores[dup], pri)
            continue
        if it.source_core < 0.2:
            hue = math.degrees(math.atan2(float(lab[2]), float(lab[1]))) % 360.0
            if any(
                (pc := float(np.linalg.norm(pv[1:]))) >= 20.0
                and cc <= 0.5 * pc
                and min(d := abs(hue - (math.degrees(math.atan2(float(pv[2]), float(pv[1]))) % 360.0)), 360.0 - d)
                <= 25.0
                for pv in base_labs
            ):
                continue
        possible.append((pri, adj, it, lab))
    if not possible:
        return base
    possible.sort(key=lambda e: -e[0])
    if max_colors == 1:
        return [ColorCandidate(hex=possible[0][2].hex)] if possible[0][1] > base_candidates[0].score else base
    sel: list[tuple[ColorCandidate, FloatArray, float]] = list(zip(base, base_labs, base_scores, strict=True))
    added = False
    for pri, _, ch, lab in possible:
        if any(same_color_family(lab, pl) for _, pl, _ in sel):
            continue
        if len(sel) >= max_colors:
            wk = min(range(len(sel)), key=lambda i: sel[i][2])
            if added and pri <= sel[wk][2]:
                continue
            sel.pop(wk)
        sel.append((ColorCandidate(hex=ch.hex), lab, pri))
        added = True
    return [it for it, _, _ in sel]

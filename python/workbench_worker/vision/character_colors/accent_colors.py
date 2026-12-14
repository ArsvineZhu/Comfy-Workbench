"""Find small chromatic accents from one image without model weights."""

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
    fn = cast(
        "Callable[..., tuple[int, Int32Array, Int32Array, FloatArray]]",
        cv2.connectedComponentsWithStats,
    )
    return fn(mask, connectivity=8)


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
    fn = cast("Callable[[FloatArray, FloatArray], float]", import_module("skimage.color").deltaE_ciede2000)
    return float(fn(first, second))


def hex_to_lab(hex_color: str) -> FloatArray:
    rgb = np.array([list(bytes.fromhex(hex_color[1:]))], dtype=np.uint8)
    return cast("FloatArray", palette.rgb_to_lab(rgb)[0])


def weighted_quantile(values: FloatArray, weights: FloatArray, quantile: float) -> float:
    order = np.argsort(values)
    index = int(np.searchsorted(np.cumsum(weights[order]), quantile * float(weights.sum()), side="left"))
    return float(values[order[min(index, len(order) - 1)]])


def same_color_family(first: FloatArray, second: FloatArray) -> bool:
    if lab_delta_e(first, second) < 15.0:
        return True
    first_chroma = float(np.linalg.norm(first[1:]))
    second_chroma = float(np.linalg.norm(second[1:]))
    if min(first_chroma, second_chroma) < 10.0:
        return False
    first_hue = math.degrees(math.atan2(float(first[2]), float(first[1]))) % 360.0
    second_hue = math.degrees(math.atan2(float(second[2]), float(second[1]))) % 360.0
    hue_difference = abs(first_hue - second_hue)
    hue_difference = min(hue_difference, 360.0 - hue_difference)
    similar_chroma = abs(first_chroma - second_chroma) <= 0.25 * max(first_chroma, second_chroma)
    first_relative = first_chroma / max(float(first[0]), 5.0)
    second_relative = second_chroma / max(float(second[0]), 5.0)
    similar_relative = min(first_relative, second_relative) >= 0.7 * max(first_relative, second_relative)
    return hue_difference <= 25.0 and (similar_chroma or (hue_difference <= 12.0 and similar_relative))


def hue_candidates(
    image: Image.Image,
    core_weights: FloatArray,
    outside_skin: BoolArray | None,
) -> list[AccentCandidate]:
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    rgb = rgba[..., :3].copy()
    weights = core_weights.copy()
    visible = rgba[..., 3] > 127
    if outside_skin is not None:
        outside = visible & (weights == 0) & ~outside_skin
        weights = np.where(outside, 0.05, weights)
    lab = palette.rgb_to_lab(rgb.reshape(-1, 3)).reshape(rgb.shape)
    chroma = cast("FloatArray", np.linalg.norm(lab[..., 1:], axis=2))
    hue = (np.degrees(np.arctan2(lab[..., 2], lab[..., 1])) + 360.0) % 360.0
    hsv = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV))
    eligible = (weights > 0) & (chroma >= 5) & (hsv[..., 1] >= 30) & (hsv[..., 2] >= 45)
    if not bool(np.any(eligible)):
        return []
    foreground_center = np.average(lab[core_weights > 0], axis=0, weights=core_weights[core_weights > 0])
    total = float(weights.sum())
    border = np.zeros(weights.shape, dtype=bool)
    border[[0, -1], :] = True
    border[:, [0, -1]] = True
    results: list[AccentCandidate] = []
    for angle in range(0, 360, 15):
        difference = np.abs(hue - angle)
        group = eligible & (np.minimum(difference, 360.0 - difference) <= 15.0)
        group_count = int(group.sum())
        if group_count < 20:
            continue
        mass = cast("FloatArray", weights[group])
        coverage = float(mass.sum() / total)
        if coverage < 0.0002:
            continue
        labs = lab[group]
        family = np.average(labs, axis=0, weights=mass)
        target_chroma = weighted_quantile(chroma[group], mass, 0.75)
        direction = family[1:]
        magnitude = float(np.linalg.norm(direction))
        if magnitude < 1e-6:
            continue
        target = np.array(
            [
                float(family[0]),
                float(direction[0]) / magnitude * target_chroma,
                float(direction[1]) / magnitude * target_chroma,
            ],
            dtype=np.float64,
        )
        representative = int(np.square(labs - target).sum(axis=1).argmin())
        rgb_value = rgb[group][representative]
        novelty = float(np.linalg.norm(family[1:] - foreground_center[1:]))
        contrast = float(np.linalg.norm(family - foreground_center))
        component_count, _, stats, _ = connected_components_with_stats(group.astype(np.uint8))
        largest = int(stats[1:, cv2.CC_STAT_AREA].max()) if component_count > 1 else 0
        coherence = largest / max(group_count, 1)
        edge_ratio = float(np.mean(group[border]))
        core_share = float(np.mean(core_weights[group] > 0))
        background_penalty = 0.1 if (float(group.mean()) > 0.12 and edge_ratio > 0.35 and core_share < 0.5) else 1.0
        score = (
            coverage**0.15
            * (0.35 + min(novelty / 18.0, 1.8))
            * (0.6 + min(contrast / 40.0, 2.0))
            * (0.7 + 0.3 * coherence)
            * background_penalty
        )
        results.append(
            AccentCandidate(
                hex=f"#{int(rgb_value[0]):02X}{int(rgb_value[1]):02X}{int(rgb_value[2]):02X}",
                score=score,
                source_core=core_share,
                largest_component=largest,
            )
        )
    return sorted(results, key=lambda item: -item.score)


def augment_palette(
    base_candidates: list[ColorCandidate],
    base: list[ColorCandidate],
    accents: list[AccentCandidate],
    max_colors: int,
) -> list[ColorCandidate]:
    base_labs = [hex_to_lab(item.hex) for item in base]
    scores = {item.hex: item.score for item in base_candidates}
    base_scores = [scores[item.hex] for item in base]
    possible: list[tuple[float, float, AccentCandidate, FloatArray]] = []
    for item in accents:
        lab = hex_to_lab(item.hex)
        color_chroma = float(np.linalg.norm(lab[1:]))
        if color_chroma < 12.0 or item.largest_component < 15:
            continue
        adjusted = item.score * math.sqrt(0.4 + 0.6 * item.source_core)
        if adjusted < 0.65 * base_candidates[0].score:
            continue
        priority = adjusted * min(color_chroma / 20.0, 1.0)
        duplicate = next((i for i, previous in enumerate(base_labs) if same_color_family(lab, previous)), None)
        if duplicate is not None:
            base_scores[duplicate] = max(base_scores[duplicate], priority)
            continue
        if item.source_core < 0.2:
            hue = math.degrees(math.atan2(float(lab[2]), float(lab[1]))) % 360.0
            muted_shade = False
            for previous in base_labs:
                previous_chroma = float(np.linalg.norm(previous[1:]))
                if previous_chroma < 20.0 or color_chroma > 0.5 * previous_chroma:
                    continue
                previous_hue = math.degrees(math.atan2(float(previous[2]), float(previous[1]))) % 360.0
                difference = abs(hue - previous_hue)
                if min(difference, 360.0 - difference) <= 25.0:
                    muted_shade = True
                    break
            if muted_shade:
                continue
        possible.append((priority, adjusted, item, lab))
    if not possible:
        return base
    possible.sort(key=lambda entry: -entry[0])
    if max_colors == 1:
        _, adjusted, chosen, _ = possible[0]
        extra = ColorCandidate(hex=chosen.hex)
        return [extra] if adjusted > base_candidates[0].score else base
    selected: list[tuple[ColorCandidate, FloatArray, float]] = list(zip(base, base_labs, base_scores, strict=True))
    added = False
    for priority, _, chosen, lab in possible:
        if any(same_color_family(lab, previous_lab) for _, previous_lab, _ in selected):
            continue
        if len(selected) >= max_colors:
            weakest = min(range(len(selected)), key=lambda index: selected[index][2])
            if added and priority <= selected[weakest][2]:
                continue
            selected.pop(weakest)
        selected.append((ColorCandidate(hex=chosen.hex), lab, priority))
        added = True
    return [item for item, _, _ in selected]

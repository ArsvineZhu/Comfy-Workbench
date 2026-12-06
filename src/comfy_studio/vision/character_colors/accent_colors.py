# pyright: basic
"""Find small chromatic accents from one image without model weights."""

from __future__ import annotations

import math

import cv2
import numpy as np
from PIL import Image
from skimage.color import deltaE_ciede2000

from . import palette_core as palette


def weighted_quantile(values: np.ndarray, weights: np.ndarray, quantile: float) -> float:
    order = np.argsort(values)
    index = np.searchsorted(np.cumsum(weights[order]), quantile * weights.sum(), side="left")
    return float(values[order[min(index, len(order) - 1)]])


def same_color_family(first: np.ndarray, second: np.ndarray) -> bool:
    if float(deltaE_ciede2000(first, second)) < 15:
        return True
    first_chroma = float(np.linalg.norm(first[1:]))
    second_chroma = float(np.linalg.norm(second[1:]))
    if min(first_chroma, second_chroma) < 10:
        return False
    first_hue = math.degrees(math.atan2(first[2], first[1])) % 360
    second_hue = math.degrees(math.atan2(second[2], second[1])) % 360
    hue_difference = abs(first_hue - second_hue)
    hue_difference = min(hue_difference, 360 - hue_difference)
    similar_chroma = abs(first_chroma - second_chroma) <= 0.25 * max(first_chroma, second_chroma)
    first_relative = first_chroma / max(float(first[0]), 5.0)
    second_relative = second_chroma / max(float(second[0]), 5.0)
    similar_relative = min(first_relative, second_relative) >= 0.7 * max(first_relative, second_relative)
    return hue_difference <= 25 and (similar_chroma or (hue_difference <= 12 and similar_relative))


def hue_candidates(
    image: Image.Image,
    foreground: np.ndarray,
    core_weights: np.ndarray,
    outside_skin: np.ndarray | None,
) -> list[dict]:
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    rgb = rgba[..., :3].copy()
    weights = core_weights.copy()
    visible = rgba[..., 3] > 127
    if outside_skin is not None:
        outside = visible & (weights == 0) & ~outside_skin
        weights = np.where(outside, 0.05, weights)
    lab = palette.rgb_to_lab(rgb.reshape(-1, 3)).reshape(rgb.shape)
    chroma = np.linalg.norm(lab[..., 1:], axis=2)
    hue = (np.degrees(np.arctan2(lab[..., 2], lab[..., 1])) + 360) % 360
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    eligible = (weights > 0) & (chroma >= 5) & (hsv[..., 1] >= 30) & (hsv[..., 2] >= 45)
    if not np.any(eligible):
        return []
    foreground_center = np.average(lab[core_weights > 0], axis=0, weights=core_weights[core_weights > 0])
    total = float(weights.sum())
    border = np.zeros(weights.shape, dtype=bool)
    border[[0, -1], :] = True
    border[:, [0, -1]] = True
    results = []
    for angle in range(0, 360, 15):
        difference = np.abs(hue - angle)
        group = eligible & (np.minimum(difference, 360 - difference) <= 15)
        if int(group.sum()) < 20:
            continue
        mass = weights[group]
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
        target = np.r_[family[0], direction / magnitude * target_chroma]
        representative = int(np.square(labs - target).sum(axis=1).argmin())
        rgb_value = rgb[group][representative]
        novelty = float(np.linalg.norm(family[1:] - foreground_center[1:]))
        contrast = float(np.linalg.norm(family - foreground_center))
        component_count, _, stats, _ = cv2.connectedComponentsWithStats(group.astype(np.uint8), connectivity=8)
        largest = int(stats[1:, cv2.CC_STAT_AREA].max()) if component_count > 1 else 0
        coherence = largest / max(int(group.sum()), 1)
        edge_ratio = float(np.mean(group[border]))
        core_share = float(np.mean(core_weights[group] > 0))
        background_penalty = 0.1 if (float(group.mean()) > 0.12 and edge_ratio > 0.35 and core_share < 0.5) else 1.0
        score = (
            coverage**0.15
            * (0.35 + min(novelty / 18, 1.8))
            * (0.6 + min(contrast / 40, 2))
            * (0.7 + 0.3 * coherence)
            * background_penalty
        )
        results.append(
            {
                "hex": "#{:02X}{:02X}{:02X}".format(*tuple(int(x) for x in rgb_value)),
                "score": score,
                "source_core": core_share,
                "largest_component": largest,
                "background_penalty": background_penalty,
            }
        )
    return sorted(results, key=lambda item: -item["score"])


def augment_palette(
    base_candidates: list[dict], base: list[dict], accents: list[dict], max_colors: int, include_evidence: bool = False
) -> list[dict]:
    if include_evidence:
        base = [{**item, "origin": "foreground"} for item in base]
    base_labs = [palette.rgb_to_lab(np.array([list(bytes.fromhex(item["hex"][1:]))]))[0] for item in base]
    scores = {item["hex"]: item["score"] for item in base_candidates}
    base_scores = [scores[item["hex"]] for item in base]
    possible = []
    for item in accents:
        lab = palette.rgb_to_lab(np.array([list(bytes.fromhex(item["hex"][1:]))]))[0]
        color_chroma = float(np.linalg.norm(lab[1:]))
        if color_chroma < 12 or item["largest_component"] < 15:
            continue
        adjusted = item["score"] * math.sqrt(0.4 + 0.6 * item["source_core"])
        if adjusted < 0.65 * base_candidates[0]["score"]:
            continue
        priority = adjusted * min(color_chroma / 20, 1.0)
        duplicate = next((i for i, previous in enumerate(base_labs) if same_color_family(lab, previous)), None)
        if duplicate is not None:
            base_scores[duplicate] = max(base_scores[duplicate], priority)
            continue
        if item["source_core"] < 0.2:
            hue = math.degrees(math.atan2(lab[2], lab[1])) % 360
            muted_shade = False
            for previous in base_labs:
                previous_chroma = float(np.linalg.norm(previous[1:]))
                if previous_chroma < 20 or color_chroma > 0.5 * previous_chroma:
                    continue
                previous_hue = math.degrees(math.atan2(previous[2], previous[1])) % 360
                difference = abs(hue - previous_hue)
                if min(difference, 360 - difference) <= 25:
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
        extra = {"hex": chosen["hex"]}
        if include_evidence:
            extra.update(
                {
                    "origin": "accent",
                    "foreground_support": round(chosen["source_core"], 4),
                    "background_penalty": chosen["background_penalty"],
                }
            )
        return [extra] if adjusted > base_candidates[0]["score"] else base
    selected = list(zip(base, base_labs, base_scores, strict=True))
    added = False
    for priority, _, chosen, lab in possible:
        if any(same_color_family(lab, previous_lab) for _, previous_lab, _ in selected):
            continue
        if len(selected) >= max_colors:
            weakest = min(range(len(selected)), key=lambda index: selected[index][2])
            if added and priority <= selected[weakest][2]:
                continue
            selected.pop(weakest)
        extra = {"hex": chosen["hex"]}
        if include_evidence:
            extra.update(
                {
                    "origin": "accent",
                    "foreground_support": round(chosen["source_core"], 4),
                    "background_penalty": chosen["background_penalty"],
                }
            )
        selected.append((extra, lab, priority))
        added = True
    return [item for item, _, _ in selected]

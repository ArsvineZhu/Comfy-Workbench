"""Extract character color candidates using GrabCut foreground isolation and CIELAB clustering."""

from __future__ import annotations

import dataclasses
from pathlib import Path
from typing import cast

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image, UnidentifiedImageError

from . import palette_core as palette
from .accent_colors import (
    ColorCandidate,
    augment_palette,
    connected_components_with_stats,
    hex_to_lab,
    hue_candidates,
    lab_delta_e,
    same_color_family,
)

BoolArray = NDArray[np.bool_]
FloatArray = NDArray[np.float64]
Uint8Array = NDArray[np.uint8]


def skin_candidates(rgb: Uint8Array, foreground: BoolArray) -> BoolArray:
    ycrcb = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb))
    hsv = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV))
    y, cr, cb = ycrcb[..., 0], ycrcb[..., 1], ycrcb[..., 2]
    return (y > 100) & (cr >= 136) & (cr <= 180) & (cb >= 92) & (cb <= 128) & (hsv[..., 1] >= 20) & foreground


def skin_mask(rgb: Uint8Array, foreground: BoolArray) -> BoolArray:
    broad = skin_candidates(rgb, foreground)
    if not bool(np.any(broad)):
        return broad
    lab = palette.rgb_to_lab(rgb.reshape(-1, 3)).reshape(rgb.shape)
    chroma = cast("FloatArray", np.linalg.norm(lab[..., 1:], axis=2))
    y = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb))[..., 0]
    seeds = broad & (y > 150) & (chroma <= 25.0)
    minimum_seeds = max(50, int(foreground.sum() * 0.005))
    if int(seeds.sum()) < minimum_seeds:
        seeds = broad & (chroma <= 25.0)
    if int(seeds.sum()) < minimum_seeds:
        return broad
    threshold = max(30.0, float(np.percentile(chroma[seeds], 95)) + 8.0)
    uncertain = broad & (chroma > threshold)
    core = broad & ~uncertain
    count, labels, stats, _ = connected_components_with_stats(uncertain.astype(np.uint8))
    skin = broad.copy()
    minimum = max(30, int(foreground.size * 0.001))
    height, width = int(foreground.shape[0]), int(foreground.shape[1])
    for label_id in range(1, count):
        if int(stats[label_id, cv2.CC_STAT_AREA]) < minimum:
            continue
        x = int(stats[label_id, cv2.CC_STAT_LEFT])
        y0 = int(stats[label_id, cv2.CC_STAT_TOP])
        w = int(stats[label_id, cv2.CC_STAT_WIDTH])
        h = int(stats[label_id, cv2.CC_STAT_HEIGHT])
        left, top, right, bottom = max(0, x - 1), max(0, y0 - 1), min(width, x + w + 1), min(height, y0 + h + 1)
        component = cast("BoolArray", labels[top:bottom, left:right] == label_id)
        dilated = cast("Uint8Array", cv2.dilate(component.astype(np.uint8), np.ones((3, 3), np.uint8)))
        boundary = (dilated > 0) & ~component
        if bool(boundary.any()) and float(np.mean(core[top:bottom, left:right][boundary])) >= 0.9:
            continue
        section = skin[top:bottom, left:right]
        section[component] = False
    return skin


def automatic_mask(image: Image.Image) -> BoolArray:
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    rgb = rgba[..., :3].copy()
    h, w = int(rgb.shape[0]), int(rgb.shape[1])
    if float(np.mean(rgba[..., 3] < 128)) > 0.01:
        return rgba[..., 3] > 127

    cut = np.zeros((h, w), np.uint8)
    margin_x, margin_y = max(1, w // 20), max(1, h // 20)
    rect = (margin_x, margin_y, w - 2 * margin_x, h - 2 * margin_y)
    interior_size = max(0, rect[2]) * max(0, rect[3])
    colors = np.unique(rgb.reshape(-1, 3), axis=0)
    border = np.concatenate(
        [
            rgb[:margin_y].reshape(-1, 3),
            rgb[-margin_y:].reshape(-1, 3),
            rgb[:, :margin_x].reshape(-1, 3),
            rgb[:, -margin_x:].reshape(-1, 3),
        ]
    )
    # GrabCut fits five Gaussian components; it can hang when <5 unique colors appear in both interior & border.
    whole_image = (
        interior_size < 5
        or h * w - interior_size < 5
        or (len(colors) < 5 and len(np.unique(border, axis=0)) == len(colors))
    )
    if whole_image:
        return np.ones((h, w), dtype=bool)

    cv2.setRNGSeed(0)
    try:
        cv2.grabCut(
            rgb,
            cut,
            rect,
            np.zeros((1, 65), dtype=np.float64),
            np.zeros((1, 65), dtype=np.float64),
            5,
            cv2.GC_INIT_WITH_RECT,
        )
    except cv2.error as error:
        raise ValueError("The image's subject could not be separated for color extraction.") from error
    foreground = cast("BoolArray", (cut == cv2.GC_FGD) | (cut == cv2.GC_PR_FGD))
    if float(np.mean(foreground)) < 0.01:
        candidates: list[BoolArray] = []
        for seed in (1, 7, 23):
            retry = np.zeros((h, w), np.uint8)
            cv2.setRNGSeed(seed)
            try:
                cv2.grabCut(
                    rgb,
                    retry,
                    rect,
                    np.zeros((1, 65), dtype=np.float64),
                    np.zeros((1, 65), dtype=np.float64),
                    5,
                    cv2.GC_INIT_WITH_RECT,
                )
            except cv2.error:
                continue
            candidate = cast("BoolArray", (retry == cv2.GC_FGD) | (retry == cv2.GC_PR_FGD))
            if 0.01 <= float(np.mean(candidate)) <= 0.9:
                candidates.append(candidate)
        best: BoolArray | None = None
        best_size = 0
        for i, first in enumerate(candidates):
            for second in candidates[i + 1 :]:
                overlap = first & second
                size = int(overlap.sum())
                union = int((first | second).sum())
                smaller = min(int(first.sum()), int(second.sum()))
                if size / max(smaller, 1) >= 0.8 and size / max(union, 1) >= 0.3 and size > best_size:
                    best, best_size = overlap, size
        if best is not None and best_size >= foreground.size * 0.01:
            foreground = best
    return foreground


def foreground_weights(image: Image.Image, foreground: BoolArray) -> FloatArray:
    """Include a low-confidence band around an opaque image's estimated foreground."""
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    h, w = int(rgba.shape[0]), int(rgba.shape[1])
    transparent = float(np.mean(rgba[..., 3] < 128)) > 0.01
    if transparent or float(np.mean(foreground)) < 0.01:
        region = foreground
    else:
        radius = max(2, round(min(w, h) * 0.05))
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * radius + 1, 2 * radius + 1))
        region = cast("Uint8Array", cv2.dilate(foreground.astype(np.uint8), kernel)) > 0
    region = region & (rgba[..., 3] > 127)
    skin = skin_mask(rgba[..., :3].copy(), region)
    return cast("FloatArray", np.where(foreground, 1.0, 0.35) * (region & ~skin))


def select_colors(colors: list[ColorCandidate], max_colors: int) -> list[ColorCandidate]:
    if not colors:
        raise ValueError("No color candidate survived the foreground filter")
    top_score = colors[0].score
    chosen: list[ColorCandidate] = []
    chosen_lab: list[FloatArray] = []
    chosen_source: list[ColorCandidate] = []
    for color in colors:
        if color.score < top_score * 0.65:
            break
        lab = hex_to_lab(color.hex)
        duplicate = next((index for index, previous in enumerate(chosen_lab) if same_color_family(lab, previous)), None)
        if duplicate is not None:
            previous = chosen_source[duplicate]
            if color.score >= 0.9 * previous.score and color.coverage > previous.coverage:
                chosen[duplicate] = ColorCandidate(hex=color.hex)
                chosen_lab[duplicate] = lab
                chosen_source[duplicate] = color
            continue
        if len(chosen) < max_colors:
            chosen.append(ColorCandidate(hex=color.hex))
            chosen_lab.append(lab)
            chosen_source.append(color)
    if max_colors < 2 or len(chosen) >= max_colors:
        return chosen
    if sum(float(np.linalg.norm(lab[1:])) >= 15.0 for lab in chosen_lab) > 1:
        return chosen
    neutrals: list[tuple[ColorCandidate, FloatArray]] = []
    for color in colors:
        if color.coverage < 0.08 or color.score < 0.2 * top_score:
            continue
        lab = hex_to_lab(color.hex)
        if float(np.linalg.norm(lab[1:])) < 12.0:
            neutrals.append((color, lab))
    dark = [entry for entry in neutrals if float(entry[1][0]) < 45.0]
    light = [entry for entry in neutrals if float(entry[1][0]) > 65.0]
    if not dark or not light:
        return chosen
    first = max(dark, key=lambda entry: entry[0].coverage)
    second = max(light, key=lambda entry: entry[0].coverage)
    if first[0].coverage + second[0].coverage < 0.35:
        return chosen
    result: list[ColorCandidate] = []
    labs: list[FloatArray] = []
    for color, lab in sorted((first, second), key=lambda entry: -entry[0].coverage):
        if len(result) < max_colors:
            result.append(ColorCandidate(hex=color.hex))
            labs.append(lab)
    for item, lab in zip(chosen, chosen_lab, strict=True):
        if len(result) >= max_colors:
            break
        if all(lab_delta_e(lab, previous) >= 15.0 for previous in labs):
            result.append(item)
            labs.append(lab)
    return result


def extract(
    path: Path,
    *,
    max_colors: int,
    family_threshold: float,
    jnd: float,
) -> list[ColorCandidate]:
    try:
        with Image.open(path) as source:
            data = palette.prepare_data(source, jnd=jnd)
            image = source.convert("RGBA")
    except UnidentifiedImageError as error:
        raise ValueError(f"Not a valid image file: {error}") from error
    source_metrics = palette.compute_color_metrics(data)
    h, w = data.image_shape
    image = image.resize((w, h), Image.Resampling.LANCZOS)
    pixels = np.asarray(image.convert("RGB"), dtype=np.uint8)
    rgba = np.asarray(image, dtype=np.uint8)
    foreground = automatic_mask(image)
    weights = foreground_weights(image, foreground)
    if not bool(np.any(foreground & (weights > 0))):
        raise ValueError("Could not identify non-skin colors in the subject.")
    valid = weights > 0
    pixel_weights = weights[valid]
    total_weight = float(pixel_weights.sum())
    if int(valid.sum()) < 10:
        raise ValueError("The selected foreground contains too few usable pixels")
    bins, inverse = np.unique(data.coarse_binned[valid], axis=0, return_inverse=True)
    inv_idx = inverse
    mass = cast("FloatArray", np.bincount(inv_idx, weights=pixel_weights, minlength=len(bins)))
    rgb_values = pixels[valid].astype(np.float64)
    sums = np.stack(
        [np.bincount(inv_idx, weights=rgb_values[:, i] * pixel_weights, minlength=len(bins)) for i in range(3)],
        axis=1,
    )
    metrics: dict[palette.BinKey, palette.ColorMetrics] = {}
    average_rgb: dict[palette.BinKey, FloatArray] = {}
    for i in range(int(bins.shape[0])):
        b = bins[i]
        key: palette.BinKey = (int(b[0]), int(b[1]), int(b[2]))
        if float(mass[i]) < 5.0 or key not in source_metrics:
            continue
        metrics[key] = dataclasses.replace(source_metrics[key], coverage=float(mass[i] / total_weight))
        average_rgb[key] = cast("FloatArray", sums[i] / mass[i])
    if not metrics:
        raise ValueError("No stable color candidates found in the selected foreground")
    groups = palette.cluster_into_families(metrics, family_threshold=family_threshold)
    opaque_auto = float(np.mean(rgba[..., 3] < 128)) <= 0.01
    encoded = palette.encode_bins(data.coarse_binned) if opaque_auto else None
    border = np.zeros((h, w), dtype=bool)
    if opaque_auto:
        border[[0, -1], :] = True
        border[:, [0, -1]] = True
    all_keys = list(metrics)
    image_center = np.average(
        np.array([metrics[key].lab for key in all_keys], dtype=np.float64),
        axis=0,
        weights=np.array([metrics[key].coverage for key in all_keys], dtype=np.float64),
    )
    colors: list[ColorCandidate] = []
    for group in groups:
        group_weights = np.array([metrics[key].coverage for key in group], dtype=np.float64)
        coverage = float(group_weights.sum())
        if coverage < 0.001:
            continue
        labs = np.array([metrics[key].lab for key in group], dtype=np.float64)
        center = np.average(labs, axis=0, weights=group_weights)
        representative = group[int(np.argmin(np.linalg.norm(labs - center, axis=1)))]
        rgb_rep = np.clip(np.rint(average_rgb[representative]), 0, 255).astype(int)
        chroma = float(np.linalg.norm(center[1:]))
        contrast = float(np.average([metrics[key].local_contrast for key in group], weights=group_weights))
        coherence = float(np.average([metrics[key].coherence for key in group], weights=group_weights))
        global_contrast = float(np.linalg.norm(center - image_center))
        background_penalty = 1.0
        if opaque_auto and encoded is not None:
            codes = np.array([palette.encode_bin_key(key) for key in group], dtype=np.int64)
            family_pixels = np.isin(encoded, codes)
            family_count = int(family_pixels.sum())
            if family_count:
                area = family_count / family_pixels.size
                border_share = float(np.mean(family_pixels[border]))
                foreground_share = float(np.sum(family_pixels & foreground)) / family_count
                if area >= 0.12 and border_share >= 0.35 and foreground_share < 0.1:
                    background_penalty = 0.2
        score = (
            coverage**0.25
            * (0.35 + min(chroma / 45.0, 1.2))
            * (0.6 + min(global_contrast / 40.0, 2.0))
            * (0.7 + 0.3 * coherence)
            * (1.0 + min(contrast, 40.0) / 100.0)
            * background_penalty
        )
        colors.append(
            ColorCandidate(
                hex=f"#{int(rgb_rep[0]):02X}{int(rgb_rep[1]):02X}{int(rgb_rep[2]):02X}",
                score=score,
                coverage=coverage,
                chroma=chroma,
                contrast=global_contrast,
            )
        )
    colors.sort(key=lambda color: -color.score)
    if not colors:
        raise ValueError("No color candidate survived the foreground filter")
    base = select_colors(colors, max_colors)
    can_use_outside = opaque_auto and float(np.mean(foreground)) >= 0.01
    outside_skin = skin_candidates(pixels, rgba[..., 3] > 127) if can_use_outside else None
    accents = hue_candidates(image, weights, outside_skin)
    return augment_palette(colors, base, accents, max_colors)

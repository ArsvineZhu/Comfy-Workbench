# pyright: basic
"""Extract character color candidates using local image processing."""

from __future__ import annotations

import dataclasses
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, UnidentifiedImageError
from skimage.color import deltaE_ciede2000

from . import palette_core as palette
from .accent_colors import augment_palette, hue_candidates, same_color_family


def skin_candidates(rgb: np.ndarray, foreground: np.ndarray) -> np.ndarray:
    ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    y, cr, cb = (ycrcb[..., i] for i in range(3))
    return (y > 100) & (cr >= 136) & (cr <= 180) & (cb >= 92) & (cb <= 128) & (hsv[..., 1] >= 20) & foreground


def skin_mask(rgb: np.ndarray, foreground: np.ndarray) -> np.ndarray:
    broad = skin_candidates(rgb, foreground)
    if not np.any(broad):
        return broad
    lab = palette.rgb_to_lab(rgb.reshape(-1, 3)).reshape(rgb.shape)
    chroma = np.linalg.norm(lab[..., 1:], axis=2)
    y = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)[..., 0]
    seeds = broad & (y > 150) & (chroma <= 25)
    minimum_seeds = max(50, int(foreground.sum() * 0.005))
    if int(seeds.sum()) < minimum_seeds:
        seeds = broad & (chroma <= 25)
    if int(seeds.sum()) < minimum_seeds:
        return broad
    threshold = max(30.0, float(np.percentile(chroma[seeds], 95)) + 8)
    uncertain = broad & (chroma > threshold)
    core = broad & ~uncertain
    count, labels, stats, _ = cv2.connectedComponentsWithStats(uncertain.astype(np.uint8), connectivity=8)
    skin = broad.copy()
    minimum = max(30, int(foreground.size * 0.001))
    height, width = foreground.shape
    for label in range(1, count):
        if stats[label, cv2.CC_STAT_AREA] < minimum:
            continue
        x, y0, w, h = (
            int(stats[label, field])
            for field in (cv2.CC_STAT_LEFT, cv2.CC_STAT_TOP, cv2.CC_STAT_WIDTH, cv2.CC_STAT_HEIGHT)
        )
        left, top, right, bottom = max(0, x - 1), max(0, y0 - 1), min(width, x + w + 1), min(height, y0 + h + 1)
        component = labels[top:bottom, left:right] == label
        boundary = (cv2.dilate(component.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0) & ~component
        if boundary.any() and np.mean(core[top:bottom, left:right][boundary]) >= 0.9:
            continue
        section = skin[top:bottom, left:right]
        section[component] = False
    return skin


def automatic_mask(image: Image.Image) -> np.ndarray:
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    rgb = rgba[..., :3].copy()
    h, w = rgb.shape[:2]
    if np.mean(rgba[..., 3] < 128) > 0.01:
        foreground = rgba[..., 3] > 127
    else:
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
        # GrabCut fits five Gaussian components. It can hang when a very small
        # palette occurs both inside the rectangle and along the image border.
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
        foreground = (cut == cv2.GC_FGD) | (cut == cv2.GC_PR_FGD)
        if np.mean(foreground) < 0.01:
            candidates = []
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
                candidate = (retry == cv2.GC_FGD) | (retry == cv2.GC_PR_FGD)
                if 0.01 <= np.mean(candidate) <= 0.9:
                    candidates.append(candidate)
            best = None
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


def foreground_weights(image: Image.Image, foreground: np.ndarray) -> np.ndarray:
    """Include a low-confidence band around an opaque image's estimated foreground."""
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    h, w = rgba.shape[:2]
    transparent = np.mean(rgba[..., 3] < 128) > 0.01
    if transparent or np.mean(foreground) < 0.01:
        region = foreground
    else:
        radius = max(2, round(min(w, h) * 0.05))
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * radius + 1, 2 * radius + 1))
        region = cv2.dilate(foreground.astype(np.uint8), kernel) > 0
    region = region & (rgba[..., 3] > 127)
    skin = skin_mask(rgba[..., :3].copy(), region)
    return np.where(foreground, 1.0, 0.35) * (region & ~skin)


def select_colors(colors: list[dict], max_colors: int) -> list[dict]:
    if not colors:
        raise ValueError("No color candidate survived the foreground filter")
    top_score = colors[0]["score"]
    chosen = []
    chosen_lab = []
    chosen_source = []
    for color in colors:
        if color["score"] < top_score * 0.65:
            break
        lab = palette.rgb_to_lab(np.array([list(bytes.fromhex(color["hex"][1:]))]))[0]
        duplicate = next((index for index, previous in enumerate(chosen_lab) if same_color_family(lab, previous)), None)
        if duplicate is not None:
            previous = chosen_source[duplicate]
            if color["score"] >= 0.9 * previous["score"] and color.get("coverage", 0) > previous.get("coverage", 0):
                chosen[duplicate] = {"hex": color["hex"]}
                chosen_lab[duplicate] = lab
                chosen_source[duplicate] = color
            continue
        if len(chosen) < max_colors:
            chosen.append({"hex": color["hex"]})
            chosen_lab.append(lab)
            chosen_source.append(color)
    if max_colors < 2 or len(chosen) >= max_colors:
        return chosen
    if sum(float(np.linalg.norm(lab[1:])) >= 15 for lab in chosen_lab) > 1:
        return chosen
    neutrals = []
    for color in colors:
        if color.get("coverage", 0) < 0.08 or color["score"] < 0.2 * top_score:
            continue
        lab = palette.rgb_to_lab(np.array([list(bytes.fromhex(color["hex"][1:]))]))[0]
        if float(np.linalg.norm(lab[1:])) < 12:
            neutrals.append((color, lab))
    dark = [entry for entry in neutrals if entry[1][0] < 45]
    light = [entry for entry in neutrals if entry[1][0] > 65]
    if not dark or not light:
        return chosen
    first = max(dark, key=lambda entry: entry[0]["coverage"])
    second = max(light, key=lambda entry: entry[0]["coverage"])
    if first[0]["coverage"] + second[0]["coverage"] < 0.35:
        return chosen
    result = []
    labs = []
    for color, lab in sorted((first, second), key=lambda entry: -entry[0]["coverage"]):
        if len(result) < max_colors:
            result.append({"hex": color["hex"]})
            labs.append(lab)
    for item, lab in zip(chosen, chosen_lab, strict=False):
        if len(result) >= max_colors:
            break
        if all(float(deltaE_ciede2000(lab, previous)) >= 15 for previous in labs):
            result.append(item)
            labs.append(lab)
    return result


def extract(path: Path, max_colors: int = 3) -> list[dict[str, object]]:
    try:
        with Image.open(path) as source:
            data = palette.prepare_data(source)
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
    if not np.any(foreground & (weights > 0)):
        raise ValueError("Could not identify non-skin colors in the subject.")
    valid = weights > 0
    pixel_weights = weights[valid]
    total_weight = float(pixel_weights.sum())
    if int(valid.sum()) < 10:
        raise ValueError("The selected foreground contains too few usable pixels")
    bins, inverse = np.unique(data.coarse_binned[valid], axis=0, return_inverse=True)
    mass = np.bincount(inverse, weights=pixel_weights, minlength=len(bins))
    rgb_values = pixels[valid].astype(np.float64)
    sums = np.stack(
        [np.bincount(inverse, weights=rgb_values[:, i] * pixel_weights, minlength=len(bins)) for i in range(3)], axis=1
    )
    metrics: dict = {}
    average_rgb = {}
    for i, b in enumerate(bins):
        key = (int(b[0]), int(b[1]), int(b[2]))
        if mass[i] < 5 or key not in source_metrics:
            continue
        metrics[key] = dataclasses.replace(source_metrics[key], coverage=float(mass[i] / total_weight))
        average_rgb[key] = sums[i] / mass[i]
    if not metrics:
        raise ValueError("No stable color candidates found in the selected foreground")
    groups = palette.cluster_into_families(metrics, threshold=22.0)
    opaque_auto = np.mean(rgba[..., 3] < 128) <= 0.01
    if opaque_auto:
        encoded = palette.encode_bins(data.coarse_binned)
        border = np.zeros((h, w), dtype=bool)
        border[[0, -1], :] = True
        border[:, [0, -1]] = True
    all_keys = list(metrics)
    image_center = np.average(
        np.array([metrics[key].lab for key in all_keys]),
        axis=0,
        weights=np.array([metrics[key].coverage for key in all_keys]),
    )
    colors = []
    for group in groups:
        group_weights = np.array([metrics[key].coverage for key in group], dtype=np.float64)
        coverage = float(group_weights.sum())
        if coverage < 0.001:
            continue
        labs = np.array([metrics[key].lab for key in group])
        center = np.average(labs, axis=0, weights=group_weights)
        representative = group[int(np.argmin(np.linalg.norm(labs - center, axis=1)))]
        rgb = np.clip(np.rint(average_rgb[representative]), 0, 255).astype(int)
        chroma = float(np.linalg.norm(center[1:]))
        contrast = float(np.average([metrics[key].local_contrast for key in group], weights=group_weights))
        coherence = float(np.average([metrics[key].coherence for key in group], weights=group_weights))
        global_contrast = float(np.linalg.norm(center - image_center))
        background_penalty = 1.0
        if opaque_auto:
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
            * (0.35 + min(chroma / 45, 1.2))
            * (0.6 + min(global_contrast / 40, 2))
            * (0.7 + 0.3 * coherence)
            * (1 + min(contrast, 40) / 100)
            * background_penalty
        )
        colors.append(
            {
                "hex": "#{:02X}{:02X}{:02X}".format(*tuple(rgb)),
                "score": score,
                "coverage": coverage,
                "chroma": chroma,
                "contrast": global_contrast,
            }
        )
    colors.sort(key=lambda color: -color["score"])
    if not colors:
        raise ValueError("No color candidate survived the foreground filter")
    base = select_colors(colors, max_colors)
    can_use_outside = opaque_auto and np.mean(foreground) >= 0.01
    outside_skin = skin_candidates(pixels, rgba[..., 3] > 127) if can_use_outside else None
    accents = hue_candidates(image, weights, outside_skin)
    return augment_palette(colors, base, accents, max_colors)

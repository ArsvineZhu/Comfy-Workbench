"""Oklab perceptual palette extraction with optional U2Net subject mask weighting."""

from __future__ import annotations

from dataclasses import dataclass
from typing import cast

import numpy as np
from numpy.typing import ArrayLike, NDArray
from PIL import Image, ImageOps

from .u2net import SubjectMask

_M1 = np.array(
    [
        [0.4122214708, 0.5363325363, 0.0514459929],
        [0.2119034982, 0.6806995451, 0.1073969566],
        [0.0883024619, 0.2817188376, 0.6299787005],
    ]
)
_M2 = np.array(
    [
        [0.2104542553, 0.7936177850, -0.0040720468],
        [1.9779984951, -2.4285922050, 0.4505937099],
        [0.0259040371, 0.7827717662, -0.8086757660],
    ]
)


@dataclass(frozen=True, slots=True)
class Rgb:
    r: int
    g: int
    b: int

    @property
    def hex(self) -> str:
        return f"#{self.r:02X}{self.g:02X}{self.b:02X}"


@dataclass(frozen=True, slots=True)
class PaletteEntry:
    color: Rgb
    fraction: float


@dataclass(frozen=True, slots=True)
class ColorAnalysis:
    average: Rgb
    selected_average: Rgb
    palette: tuple[PaletteEntry, ...]
    width: int
    height: int
    coverage: float
    is_subject: bool


def _linear_srgb(rgb: ArrayLike) -> NDArray[np.float64]:
    srgb = np.asarray(rgb, dtype=np.float64) / 255.0
    return np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)


def rgb_to_oklab(rgb: ArrayLike) -> NDArray[np.float64]:
    """Convert sRGB values on the 0 to 255 scale with RGB in the last axis."""
    return np.cbrt(_linear_srgb(rgb) @ _M1.T) @ _M2.T


def _round_rgb(rgb: NDArray[np.float64]) -> Rgb:
    r, g, b = np.floor(rgb + 0.5).clip(0, 255)
    return Rgb(int(r), int(g), int(b))


def _weighted_sums(
    keys: NDArray[np.int32] | NDArray[np.intp],
    channels: NDArray[np.float64],
    size: int,
) -> NDArray[np.float64]:
    return np.stack(
        [cast("NDArray[np.float64]", np.bincount(keys, weights=channel, minlength=size)) for channel in channels],
        axis=1,
    )


def _cluster(
    rgb_sums: NDArray[np.float64],
    weights: NDArray[np.float64],
    count: int,
    total_weight: float,
) -> tuple[PaletteEntry, ...]:
    lab = rgb_to_oklab(rgb_sums / weights[:, None])
    centers = [lab[int(weights.argmax())]]
    nearest = np.full(len(weights), np.inf)
    while len(centers) < count:
        nearest = np.minimum(nearest, np.square(lab - centers[-1]).sum(axis=1))
        scores = nearest * weights
        index = int(scores.argmax())
        if scores[index] < 1e-12:
            break
        centers.append(lab[index])

    centroids = np.stack(centers)
    size = len(centers)
    weighted_lab = lab * weights[:, None]
    iteration = 1
    while True:
        distances = np.square(lab[:, None, :] - centroids).sum(axis=2)
        assignments = cast("NDArray[np.intp]", distances.argmin(axis=1))
        mass = cast("NDArray[np.float64]", np.bincount(assignments, weights=weights, minlength=size))
        if iteration == 9:
            break
        active = mass > 0
        sums = _weighted_sums(assignments, weighted_lab.T, size)
        centroids[active] = sums[active] / mass[active, None]
        iteration += 1

    clustered_rgb = _weighted_sums(assignments, rgb_sums.T, size)
    return tuple(
        PaletteEntry(_round_rgb(clustered_rgb[index] / mass[index]), float(mass[index] / total_weight))
        for index in np.argsort(-mass, kind="stable")
        if mass[index] > 0
    )


def analyze_image(
    image: Image.Image,
    *,
    threshold: float,
    color_count: int,
    mask: SubjectMask | None = None,
) -> ColorAnalysis:
    clamped_threshold = min(max(threshold, 0.05), 0.95)
    clamped_count = min(max(color_count, 2), 8)
    transposed = ImageOps.exif_transpose(image)
    rgba = (transposed if transposed is not None else image).convert("RGBA")
    width, height = rgba.size
    pixels = np.asarray(rgba, dtype=np.uint8).reshape(-1, 4)
    rgb = pixels[:, :3]
    alpha = pixels[:, 3].astype(np.float64) / 255.0
    visible_area = float(alpha.sum())
    if visible_area <= 0:
        raise ValueError("The image has no visible pixels.")
    average = _round_rgb(alpha @ rgb / visible_area)

    selected_area = visible_area
    if mask is None:
        positive = alpha > 0
        rgb, weights = rgb[positive], alpha[positive]
    else:
        confidence = mask.sample_grid(width, height).ravel()
        selected = (alpha > 0) & (confidence >= clamped_threshold)
        rgb = rgb[selected]
        selected_alpha = alpha[selected]
        selected_area = float(selected_alpha.sum())
        weights = selected_alpha * confidence[selected]

    total_weight = float(weights.sum())
    if total_weight <= 0:
        raise ValueError("The mask selects no visible subject pixels.")
    selected_average = _round_rgb(weights @ rgb / total_weight)

    red, green, blue = rgb.astype(np.int32).T >> 3
    keys = cast("NDArray[np.int32]", (red << 10) | (green << 5) | blue)
    bin_weights = cast("NDArray[np.float64]", np.bincount(keys, weights=weights, minlength=32768))
    occupied = bin_weights > 0
    bin_rgb_sums = _weighted_sums(keys, (rgb * weights[:, None]).T, 32768)[occupied]
    palette = _cluster(bin_rgb_sums, bin_weights[occupied], clamped_count, total_weight)
    return ColorAnalysis(
        average, selected_average, palette, width, height, selected_area / visible_area, mask is not None
    )

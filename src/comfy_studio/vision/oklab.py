from __future__ import annotations

import math
from dataclasses import dataclass
from string import hexdigits
from typing import cast

import numpy as np
from numpy.typing import ArrayLike, NDArray
from PIL import Image, ImageOps

from .u2net import SubjectMask

# Linear sRGB to LMS, then cube-root LMS to Oklab.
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
_SRGB_XYZ = np.array(
    [
        [0.4124564, 0.3575761, 0.1804375],
        [0.2126729, 0.7151522, 0.0721750],
        [0.0193339, 0.1191920, 0.9503041],
    ]
)
_D65 = np.array([0.95047, 1.0, 1.08883])


@dataclass(frozen=True, slots=True)
class Rgb:
    r: int
    g: int
    b: int

    @property
    def hex(self) -> str:
        return f"#{self.r:02X}{self.g:02X}{self.b:02X}"

    @property
    def css(self) -> str:
        return f"rgb({self.r} {self.g} {self.b})"

    @classmethod
    def try_parse(cls, text: str | None) -> Rgb | None:
        value = (text or "").strip().lstrip("#")
        if len(value) == 3:
            value = "".join(char * 2 for char in value)
        if len(value) != 6 or any(char not in hexdigits for char in value):
            return None
        return cls(int(value[:2], 16), int(value[2:4], 16), int(value[4:], 16))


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
    keys: NDArray[np.signedinteger],
    channels: NDArray[np.float64],
    size: int,
) -> NDArray[np.float64]:
    return np.stack(
        [cast(NDArray[np.float64], np.bincount(keys, weights=channel, minlength=size)) for channel in channels],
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
        assignments = distances.argmin(axis=1)
        mass = np.bincount(assignments, weights=weights, minlength=size)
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
    mask: SubjectMask | None = None,
    threshold: float = 0.5,
    color_count: int = 5,
) -> ColorAnalysis:
    threshold = min(max(threshold, 0.05), 0.95)
    color_count = min(max(color_count, 2), 8)
    rgba = ImageOps.exif_transpose(image).convert("RGBA")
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
        selected = (alpha > 0) & (confidence >= threshold)
        rgb = rgb[selected]
        selected_alpha = alpha[selected]
        selected_area = float(selected_alpha.sum())
        weights = selected_alpha * confidence[selected]

    total_weight = float(weights.sum())
    if total_weight <= 0:
        raise ValueError("The mask selects no visible subject pixels.")
    selected_average = _round_rgb(weights @ rgb / total_weight)

    red, green, blue = rgb.astype(np.int32).T >> 3
    keys = (red << 10) | (green << 5) | blue
    bin_weights = np.bincount(keys, weights=weights, minlength=32768)
    occupied = bin_weights > 0
    bin_rgb_sums = _weighted_sums(keys, (rgb * weights[:, None]).T, 32768)[occupied]
    palette = _cluster(bin_rgb_sums, bin_weights[occupied], color_count, total_weight)
    return ColorAnalysis(
        average, selected_average, palette, width, height, selected_area / visible_area, mask is not None
    )


def wcag_contrast(a: Rgb, b: Rgb) -> float:
    linear = _linear_srgb(((a.r, a.g, a.b), (b.r, b.g, b.b)))
    luminance = linear @ np.array([0.2126, 0.7152, 0.0722])
    dark, light = sorted(float(value) for value in luminance)
    return (light + 0.05) / (dark + 0.05)


def _cie_lab(color: Rgb) -> tuple[float, float, float]:
    xyz = (_SRGB_XYZ @ _linear_srgb((color.r, color.g, color.b))) / _D65
    delta = 6 / 29
    x, y, z = (float(v) for v in np.where(xyz > delta**3, np.cbrt(xyz), xyz / (3 * delta**2) + 4 / 29))
    return 116 * y - 16, 500 * (x - y), 200 * (y - z)


def delta_e00(a: Rgb, b: Rgb) -> float:
    """Return the CIEDE2000 difference in D65 CIELAB with unit parametric weights."""
    light_1, a_1, b_1 = _cie_lab(a)
    light_2, a_2, b_2 = _cie_lab(b)
    chroma_mean = (math.hypot(a_1, b_1) + math.hypot(a_2, b_2)) / 2
    gain = 0.5 * (1 - math.sqrt(chroma_mean**7 / (chroma_mean**7 + 25**7)))
    adjusted_a_1 = (1 + gain) * a_1
    adjusted_a_2 = (1 + gain) * a_2
    chroma_1 = math.hypot(adjusted_a_1, b_1)
    chroma_2 = math.hypot(adjusted_a_2, b_2)
    hue_1 = math.degrees(math.atan2(b_1, adjusted_a_1)) % 360
    hue_2 = math.degrees(math.atan2(b_2, adjusted_a_2)) % 360
    hue_delta = hue_2 - hue_1
    hue_sum = hue_1 + hue_2
    if chroma_1 * chroma_2 == 0:
        hue_delta = 0
        hue_mean = hue_sum
    elif abs(hue_delta) <= 180:
        hue_mean = hue_sum / 2
    else:
        hue_delta -= math.copysign(360, hue_delta)
        hue_mean = (hue_sum + (360 if hue_sum < 360 else -360)) / 2

    light_mean = (light_1 + light_2) / 2
    chroma_mean = (chroma_1 + chroma_2) / 2
    light_offset_squared = (light_mean - 50) ** 2
    hue_weight = (
        1
        - 0.17 * math.cos(math.radians(hue_mean - 30))
        + 0.24 * math.cos(math.radians(2 * hue_mean))
        + 0.32 * math.cos(math.radians(3 * hue_mean + 6))
        - 0.20 * math.cos(math.radians(4 * hue_mean - 63))
    )
    rotation_angle = 30 * math.exp(-(((hue_mean - 275) / 25) ** 2))
    rotation = -2 * math.sqrt(chroma_mean**7 / (chroma_mean**7 + 25**7)) * math.sin(math.radians(2 * rotation_angle))
    light = (light_2 - light_1) / (1 + 0.015 * light_offset_squared / math.sqrt(20 + light_offset_squared))
    chroma = (chroma_2 - chroma_1) / (1 + 0.045 * chroma_mean)
    hue = 2 * math.sqrt(chroma_1 * chroma_2) * math.sin(math.radians(hue_delta / 2))
    hue /= 1 + 0.015 * chroma_mean * hue_weight
    return math.sqrt(light**2 + chroma**2 + hue**2 + rotation * chroma * hue)

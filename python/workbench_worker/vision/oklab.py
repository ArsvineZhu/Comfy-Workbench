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


def rgb_to_oklab(rgb: ArrayLike) -> NDArray[np.float64]:
    s = np.asarray(rgb, dtype=np.float64) / 255.0
    lin = np.where(s <= 0.04045, s / 12.92, ((s + 0.055) / 1.055) ** 2.4)
    return np.cbrt(lin @ _M1.T) @ _M2.T


def _round_rgb(rgb: NDArray[np.float64]) -> Rgb:
    r, g, b = np.floor(rgb + 0.5).clip(0, 255)
    return Rgb(int(r), int(g), int(b))


def _weighted_sums(
    keys: NDArray[np.int32] | NDArray[np.intp], channels: NDArray[np.float64], size: int
) -> NDArray[np.float64]:
    return np.stack(
        [cast("NDArray[np.float64]", np.bincount(keys, weights=ch, minlength=size)) for ch in channels], axis=1
    )


def _cluster(
    rgb_sums: NDArray[np.float64], weights: NDArray[np.float64], count: int, total_weight: float
) -> tuple[PaletteEntry, ...]:
    lab = rgb_to_oklab(rgb_sums / weights[:, None])
    centers, nearest = [lab[int(weights.argmax())]], np.full(len(weights), np.inf)
    while len(centers) < count:
        nearest = np.minimum(nearest, np.square(lab - centers[-1]).sum(axis=1))
        scores = nearest * weights
        if scores[idx := int(scores.argmax())] < 1e-12:
            break
        centers.append(lab[idx])
    centroids, size, w_lab = np.stack(centers), len(centers), lab * weights[:, None]
    assign, mass = np.zeros(len(weights), dtype=np.intp), np.zeros(size, dtype=np.float64)
    for it in range(1, 10):
        assign = cast("NDArray[np.intp]", np.square(lab[:, None, :] - centroids).sum(axis=2).argmin(axis=1))
        mass = cast("NDArray[np.float64]", np.bincount(assign, weights=weights, minlength=size))
        if it < 9:
            act = mass > 0
            centroids[act] = _weighted_sums(assign, w_lab.T, size)[act] / mass[act, None]
    c_rgb = _weighted_sums(assign, rgb_sums.T, size)
    return tuple(
        PaletteEntry(_round_rgb(c_rgb[i] / mass[i]), float(mass[i] / total_weight))
        for i in np.argsort(-mass, kind="stable")
        if mass[i] > 0
    )


def analyze_image(
    image: Image.Image, *, threshold: float, color_count: int, mask: SubjectMask | None = None
) -> ColorAnalysis:
    ct, cc = min(max(threshold, 0.05), 0.95), min(max(color_count, 2), 8)
    rgba = (tr if (tr := ImageOps.exif_transpose(image)) is not None else image).convert("RGBA")
    w, h = rgba.size
    px = np.asarray(rgba, dtype=np.uint8).reshape(-1, 4)
    rgb, alpha = px[:, :3], px[:, 3].astype(np.float64) / 255.0
    if (vis := float(alpha.sum())) <= 0:
        raise ValueError("The image has no visible pixels.")
    avg, sel_area = _round_rgb(alpha @ rgb / vis), vis
    if mask is None:
        pos = alpha > 0
        rgb, weights = rgb[pos], alpha[pos]
    else:
        conf = mask.sample_grid(w, h).ravel()
        sel = (alpha > 0) & (conf >= ct)
        rgb, sel_a = rgb[sel], alpha[sel]
        sel_area, weights = float(sel_a.sum()), sel_a * conf[sel]
    if (tw := float(weights.sum())) <= 0:
        raise ValueError("The mask selects no visible subject pixels.")
    r, g, b = rgb.astype(np.int32).T >> 3
    keys = cast("NDArray[np.int32]", (r << 10) | (g << 5) | b)
    bw = cast("NDArray[np.float64]", np.bincount(keys, weights=weights, minlength=32768))
    occ = bw > 0
    pal = _cluster(_weighted_sums(keys, (rgb * weights[:, None]).T, 32768)[occ], bw[occ], cc, tw)
    return ColorAnalysis(avg, _round_rgb(weights @ rgb / tw), pal, w, h, sel_area / vis, mask is not None)

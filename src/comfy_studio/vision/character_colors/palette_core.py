# pyright: basic
"""LAB color and spatial features used by character color extraction.

Adapted from palette-extractor; see THIRD_PARTY.md for attribution and license.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import cast

import numpy as np
from numpy.typing import NDArray
from PIL import Image
from scipy.cluster.hierarchy import fcluster, linkage
from scipy.ndimage import label

BinKey = tuple[int, int, int]
JND = 2.3
FINE_SCALE = 1.0
COARSE_SCALE = 5.0
MAX_IMAGE_PIXELS = 50_000_000
MAX_IMAGE_DIMENSION = 10_000


@dataclass
class BinData:
    lab: np.ndarray
    count: int


@dataclass
class PreparedData:
    coarse_bins: dict[BinKey, BinData]
    total_pixels: int
    image_shape: tuple[int, int]
    coarse_binned: np.ndarray
    mapped_coarse: np.ndarray


@dataclass
class ColorMetrics:
    coverage: float
    local_contrast: float
    coherence: float
    lab: np.ndarray


def rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """Convert sRGB values from 0 to 255 into CIELAB (D65)."""
    rgb_norm = rgb.astype(np.float64) / 255.0
    rgb_linear = np.where(rgb_norm > 0.04045, ((rgb_norm + 0.055) / 1.055) ** 2.4, rgb_norm / 12.92)
    r, g, b = rgb_linear[:, 0], rgb_linear[:, 1], rgb_linear[:, 2]
    x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047
    y = r * 0.2126729 + g * 0.7151522 + b * 0.0721750
    z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883
    epsilon, kappa = 0.008856, 903.3
    fx = np.where(x > epsilon, x ** (1 / 3), (kappa * x + 16) / 116)
    fy = np.where(y > epsilon, y ** (1 / 3), (kappa * y + 16) / 116)
    fz = np.where(z > epsilon, z ** (1 / 3), (kappa * z + 16) / 116)
    return np.column_stack([116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)])


def encode_bins(bins: np.ndarray) -> np.ndarray:
    shifted = bins.astype(np.int64) + 128
    return shifted[..., 0] * 65536 + shifted[..., 1] * 256 + shifted[..., 2]


def encode_bin_key(bin_key: BinKey) -> int:
    lightness, a, b = bin_key
    return (lightness + 128) * 65536 + (a + 128) * 256 + (b + 128)


def decode_bins(encoded: np.ndarray) -> np.ndarray:
    encoded = encoded.astype(np.int64)
    lightness = (encoded // 65536) - 128
    a = ((encoded % 65536) // 256) - 128
    b = (encoded % 256) - 128
    return np.stack([lightness, a, b], axis=-1).astype(np.int32)


def prepare_data(source: Image.Image) -> PreparedData:
    width, height = source.size
    if width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION:
        raise ValueError(f"Image dimensions {width}x{height} exceed maximum {MAX_IMAGE_DIMENSION}.")
    if width * height > MAX_IMAGE_PIXELS:
        raise ValueError(f"Image has {width * height:,} pixels, exceeding maximum {MAX_IMAGE_PIXELS:,}.")
    image = source
    if max(width, height) > 256:
        scale = 256 / max(width, height)
        image = source.resize((max(1, int(width * scale)), max(1, int(height * scale))), Image.Resampling.LANCZOS)

    pixels = np.asarray(image.convert("RGB"))
    h, w = pixels.shape[:2]
    lab = rgb_to_lab(pixels.reshape(-1, 3)).reshape(h, w, 3)
    fine_size, coarse_size = FINE_SCALE * JND, COARSE_SCALE * JND
    fine_binned = np.round(lab / fine_size).astype(np.int32)
    coarse_binned = np.round(lab / coarse_size).astype(np.int32)
    mapped_coarse = np.round(fine_binned.astype(np.float64) * fine_size / coarse_size).astype(np.int32)
    unique, counts = np.unique(coarse_binned.reshape(-1, 3), axis=0, return_counts=True)
    coarse_bins = {
        tuple(bin_arr): BinData(lab=bin_arr.astype(np.float64) * coarse_size, count=int(count))
        for bin_arr, count in zip(unique, counts, strict=True)
    }
    return PreparedData(coarse_bins, h * w, (h, w), coarse_binned, mapped_coarse)


def _coarse_neighbors(data: PreparedData) -> dict[BinKey, set[BinKey]]:
    h, w = data.image_shape
    encoded = encode_bins(data.mapped_coarse)
    pairs: list[np.ndarray] = []
    for dy, dx in ((0, 1), (1, -1), (1, 0), (1, 1)):
        src = encoded[max(0, -dy) : h - max(0, dy), max(0, -dx) : w - max(0, dx)]
        dst = encoded[max(0, dy) : h - max(0, -dy), max(0, dx) : w - max(0, -dx)]
        changed = src != dst
        if np.any(changed):
            a, b = src[changed], dst[changed]
            pairs.append(np.column_stack((np.minimum(a, b), np.maximum(a, b))))

    neighbors: dict[BinKey, set[BinKey]] = {key: set() for key in data.coarse_bins}
    if not pairs:
        return neighbors
    edges = np.unique(np.concatenate(pairs), axis=0)
    left, right = decode_bins(edges[:, 0]), decode_bins(edges[:, 1])
    for first, second in zip(left, right, strict=True):
        a, b = tuple(first), tuple(second)
        neighbors[a].add(b)
        neighbors[b].add(a)
    return neighbors


def _coherence(data: PreparedData) -> dict[BinKey, float]:
    encoded = encode_bins(data.coarse_binned)
    structure = np.ones((3, 3), dtype=int)
    result: dict[BinKey, float] = {}
    for key, bin_data in data.coarse_bins.items():
        components, count = cast(
            tuple[NDArray[np.int32], int], label(encoded == encode_bin_key(key), structure=structure)
        )
        if count == 0:
            result[key] = 0.0
            continue
        sizes = np.bincount(components.ravel())[1:]
        result[key] = int(np.max(sizes)) / bin_data.count
    return result


def compute_color_metrics(data: PreparedData) -> dict[BinKey, ColorMetrics]:
    neighbors = _coarse_neighbors(data)
    coherence = _coherence(data)
    metrics: dict[BinKey, ColorMetrics] = {}
    for key, bin_data in data.coarse_bins.items():
        distances = [np.linalg.norm(bin_data.lab - data.coarse_bins[neighbor].lab) for neighbor in neighbors[key]]
        metrics[key] = ColorMetrics(
            coverage=bin_data.count / data.total_pixels,
            local_contrast=float(np.mean(distances)) if distances else 0.0,
            coherence=coherence.get(key, 0.0),
            lab=bin_data.lab,
        )
    return metrics


def cluster_into_families(metrics: dict[BinKey, ColorMetrics], threshold: float = 30.0) -> list[list[BinKey]]:
    bins = list(metrics)
    if len(bins) < 2:
        return [[key] for key in bins]
    labs = np.array([metrics[key].lab for key in bins])
    clusters = fcluster(linkage(labs, method="average", metric="euclidean"), t=threshold, criterion="distance")
    families: dict[int, list[BinKey]] = {}
    for key, cluster in zip(bins, clusters, strict=True):
        families.setdefault(int(cluster), []).append(key)
    return list(families.values())

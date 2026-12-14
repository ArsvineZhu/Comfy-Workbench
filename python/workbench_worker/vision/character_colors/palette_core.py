"""LAB color and spatial features used by character color extraction.

Adapted from palette-extractor; see THIRD_PARTY.md for attribution and license.
"""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass
from importlib import import_module
from typing import cast

import numpy as np
from numpy.typing import NDArray
from PIL import Image


def _scipy_label(mask: NDArray[np.bool_], structure: NDArray[np.int_]) -> tuple[NDArray[np.int32], int]:
    fn = cast("Callable[..., tuple[NDArray[np.int32], int]]", import_module("scipy.ndimage").label)
    return fn(mask, structure=structure)


def _scipy_cluster(labs: NDArray[np.float64], threshold: float) -> NDArray[np.int32]:
    hier = import_module("scipy.cluster.hierarchy")
    linkage_fn = cast("Callable[..., NDArray[np.float64]]", hier.linkage)
    fcluster_fn = cast("Callable[..., NDArray[np.int32]]", hier.fcluster)
    link_matrix = linkage_fn(labs, method="average", metric="euclidean")
    return fcluster_fn(link_matrix, t=threshold, criterion="distance")


BinKey = tuple[int, int, int]
FloatArray = NDArray[np.float64]
Int32Array = NDArray[np.int32]
Int64Array = NDArray[np.int64]

FINE_SCALE = 1.0
COARSE_SCALE = 5.0
MAX_IMAGE_PIXELS = 50_000_000
MAX_IMAGE_DIMENSION = 10_000


@dataclass
class BinData:
    lab: FloatArray
    count: int


@dataclass
class PreparedData:
    coarse_bins: dict[BinKey, BinData]
    total_pixels: int
    image_shape: tuple[int, int]
    coarse_binned: Int32Array
    mapped_coarse: Int32Array


@dataclass
class ColorMetrics:
    coverage: float
    local_contrast: float
    coherence: float
    lab: FloatArray


def rgb_to_lab(rgb: NDArray[np.uint8] | NDArray[np.int64] | FloatArray) -> FloatArray:
    """Convert sRGB values from 0 to 255 into CIELAB (D65)."""
    rgb_norm = np.asarray(rgb, dtype=np.float64) / 255.0
    rgb_linear = np.where(rgb_norm > 0.04045, ((rgb_norm + 0.055) / 1.055) ** 2.4, rgb_norm / 12.92)
    r, g, b = rgb_linear[:, 0], rgb_linear[:, 1], rgb_linear[:, 2]
    x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047
    y = r * 0.2126729 + g * 0.7151522 + b * 0.0721750
    z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883
    epsilon, kappa = 0.008856, 903.3
    fx = np.where(x > epsilon, np.cbrt(np.maximum(x, 0.0)), (kappa * x + 16.0) / 116.0)
    fy = np.where(y > epsilon, np.cbrt(np.maximum(y, 0.0)), (kappa * y + 16.0) / 116.0)
    fz = np.where(z > epsilon, np.cbrt(np.maximum(z, 0.0)), (kappa * z + 16.0) / 116.0)
    return np.column_stack([116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)])


def encode_bins(bins: Int32Array) -> Int64Array:
    shifted = bins.astype(np.int64) + 128
    return cast("Int64Array", shifted[..., 0] * 65536 + shifted[..., 1] * 256 + shifted[..., 2])


def encode_bin_key(bin_key: BinKey) -> int:
    lightness, a, b = bin_key
    return (lightness + 128) * 65536 + (a + 128) * 256 + (b + 128)


def decode_bins(encoded: Int64Array) -> Int32Array:
    vals = encoded.astype(np.int64)
    lightness = (vals // 65536) - 128
    a = ((vals % 65536) // 256) - 128
    b = (vals % 256) - 128
    return np.stack([lightness, a, b], axis=-1).astype(np.int32)


def prepare_data(source: Image.Image, *, jnd: float) -> PreparedData:
    if not math.isfinite(jnd) or jnd <= 0:
        raise ValueError("jnd must be a finite positive number.")
    width, height = source.size
    if width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION:
        raise ValueError(f"Image dimensions {width}x{height} exceed maximum {MAX_IMAGE_DIMENSION}.")
    if width * height > MAX_IMAGE_PIXELS:
        raise ValueError(f"Image has {width * height:,} pixels, exceeding maximum {MAX_IMAGE_PIXELS:,}.")
    image = source
    if max(width, height) > 256:
        scale = 256 / max(width, height)
        image = source.resize((max(1, int(width * scale)), max(1, int(height * scale))), Image.Resampling.LANCZOS)

    pixels = np.asarray(image.convert("RGB"), dtype=np.uint8)
    h, w = int(pixels.shape[0]), int(pixels.shape[1])
    lab = rgb_to_lab(pixels.reshape(-1, 3)).reshape(h, w, 3)
    fine_size, coarse_size = FINE_SCALE * jnd, COARSE_SCALE * jnd
    fine_binned = np.round(lab / fine_size).astype(np.int32)
    coarse_binned = np.round(lab / coarse_size).astype(np.int32)
    mapped_coarse = np.round(fine_binned.astype(np.float64) * fine_size / coarse_size).astype(np.int32)
    unique_raw, counts_raw = np.unique(coarse_binned.reshape(-1, 3), axis=0, return_counts=True)
    coarse_bins: dict[BinKey, BinData] = {}
    for idx in range(int(unique_raw.shape[0])):
        row = unique_raw[idx]
        key: BinKey = (int(row[0]), int(row[1]), int(row[2]))
        coarse_bins[key] = BinData(lab=row.astype(np.float64) * coarse_size, count=int(counts_raw[idx]))
    return PreparedData(coarse_bins, h * w, (h, w), coarse_binned, mapped_coarse)


def _coarse_neighbors(data: PreparedData) -> dict[BinKey, set[BinKey]]:
    h, w = data.image_shape
    encoded = encode_bins(data.mapped_coarse)
    pairs: list[Int64Array] = []
    for dy, dx in ((0, 1), (1, -1), (1, 0), (1, 1)):
        src = encoded[max(0, -dy) : h - max(0, dy), max(0, -dx) : w - max(0, dx)]
        dst = encoded[max(0, dy) : h - max(0, -dy), max(0, dx) : w - max(0, -dx)]
        changed = src != dst
        if bool(np.any(changed)):
            left_edge, right_edge = src[changed], dst[changed]
            pairs.append(np.column_stack((np.minimum(left_edge, right_edge), np.maximum(left_edge, right_edge))))

    neighbors: dict[BinKey, set[BinKey]] = {key: set() for key in data.coarse_bins}
    if not pairs:
        return neighbors
    edges = np.unique(np.concatenate(pairs), axis=0)
    left = decode_bins(edges[:, 0])
    right = decode_bins(edges[:, 1])
    for idx in range(int(left.shape[0])):
        first, second = left[idx], right[idx]
        key_a: BinKey = (int(first[0]), int(first[1]), int(first[2]))
        key_b: BinKey = (int(second[0]), int(second[1]), int(second[2]))
        neighbors[key_a].add(key_b)
        neighbors[key_b].add(key_a)
    return neighbors


def _coherence(data: PreparedData) -> dict[BinKey, float]:
    encoded = encode_bins(data.coarse_binned)
    structure = np.ones((3, 3), dtype=int)
    result: dict[BinKey, float] = {}
    for key, bin_data in data.coarse_bins.items():
        components, count = _scipy_label(encoded == encode_bin_key(key), structure)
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
        distances = [
            float(np.linalg.norm(bin_data.lab - data.coarse_bins[neighbor].lab)) for neighbor in neighbors[key]
        ]
        metrics[key] = ColorMetrics(
            coverage=bin_data.count / data.total_pixels,
            local_contrast=float(np.mean(distances)) if distances else 0.0,
            coherence=coherence.get(key, 0.0),
            lab=bin_data.lab,
        )
    return metrics


def cluster_into_families(
    metrics: dict[BinKey, ColorMetrics],
    *,
    family_threshold: float,
) -> list[list[BinKey]]:
    if not math.isfinite(family_threshold) or family_threshold <= 0:
        raise ValueError("familyThreshold must be a finite positive number.")
    bins = list(metrics)
    if len(bins) < 2:
        return [[key] for key in bins]
    labs = np.array([metrics[key].lab for key in bins], dtype=np.float64)
    clusters = _scipy_cluster(labs, family_threshold)
    families: dict[int, list[BinKey]] = {}
    for key, cluster in zip(bins, clusters.tolist(), strict=True):
        families.setdefault(int(cluster), []).append(key)
    return list(families.values())

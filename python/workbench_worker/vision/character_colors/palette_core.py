from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass
from importlib import import_module
from typing import cast

import numpy as np
from numpy.typing import NDArray
from PIL import Image

BinKey = tuple[int, int, int]
FloatArray = NDArray[np.float64]
Int32Array = NDArray[np.int32]
Int64Array = NDArray[np.int64]
FINE_SCALE = 1.0
COARSE_SCALE = 5.0
MAX_IMAGE_PIXELS = 50_000_000
MAX_IMAGE_DIMENSION = 10_000


def _scipy_label(mask: NDArray[np.bool_], structure: NDArray[np.int_]) -> tuple[Int32Array, int]:
    fn = cast("Callable[..., tuple[Int32Array, int]]", import_module("scipy.ndimage").label)
    return fn(mask, structure=structure)


def _scipy_cluster(labs: FloatArray, threshold: float) -> Int32Array:
    hier = import_module("scipy.cluster.hierarchy")
    link_m = cast("Callable[..., FloatArray]", hier.linkage)(labs, method="average", metric="euclidean")
    return cast("Callable[..., Int32Array]", hier.fcluster)(link_m, t=threshold, criterion="distance")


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
    n = np.asarray(rgb, dtype=np.float64) / 255.0
    lin = np.where(n > 0.04045, ((n + 0.055) / 1.055) ** 2.4, n / 12.92)
    r = lin[:, 0]
    g = lin[:, 1]
    b = lin[:, 2]
    x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047
    y = r * 0.2126729 + g * 0.7151522 + b * 0.0721750
    z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883
    fx, fy, fz = (np.where(c > 0.008856, np.cbrt(np.maximum(c, 0.0)), (903.3 * c + 16.0) / 116.0) for c in (x, y, z))
    return np.column_stack([116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)])


def encode_bins(bins: Int32Array) -> Int64Array:
    s = bins.astype(np.int64) + 128
    return cast("Int64Array", s[..., 0] * 65536 + s[..., 1] * 256 + s[..., 2])


def encode_bin_key(bin_key: BinKey) -> int:
    return (bin_key[0] + 128) * 65536 + (bin_key[1] + 128) * 256 + (bin_key[2] + 128)


def decode_bins(encoded: Int64Array) -> Int32Array:
    v = encoded.astype(np.int64)
    return np.stack([(v // 65536) - 128, ((v % 65536) // 256) - 128, (v % 256) - 128], axis=-1).astype(np.int32)


def prepare_data(source: Image.Image, *, jnd: float) -> PreparedData:
    if not math.isfinite(jnd) or jnd <= 0:
        raise ValueError("jnd must be a finite positive number.")
    w0, h0 = source.size
    if w0 > MAX_IMAGE_DIMENSION or h0 > MAX_IMAGE_DIMENSION:
        raise ValueError(f"Image dimensions {w0}x{h0} exceed maximum {MAX_IMAGE_DIMENSION}.")
    if w0 * h0 > MAX_IMAGE_PIXELS:
        raise ValueError(f"Image has {w0 * h0:,} pixels, exceeding maximum {MAX_IMAGE_PIXELS:,}.")
    sc = 256 / max(w0, h0)
    img = source.resize((max(1, int(w0 * sc)), max(1, int(h0 * sc))), Image.Resampling.LANCZOS) if sc < 1 else source
    pixels = np.asarray(img.convert("RGB"), dtype=np.uint8)
    h = int(pixels.shape[0])
    w = int(pixels.shape[1])
    lab = rgb_to_lab(pixels.reshape(-1, 3)).reshape(h, w, 3)
    fs = FINE_SCALE * jnd
    cs = COARSE_SCALE * jnd
    fine_b = np.round(lab / fs).astype(np.int32)
    coarse_b = np.round(lab / cs).astype(np.int32)
    mapped_c = np.round(fine_b.astype(np.float64) * fs / cs).astype(np.int32)
    uniq, cnts = np.unique(coarse_b.reshape(-1, 3), axis=0, return_counts=True)
    cbins = {
        (int(r[0]), int(r[1]), int(r[2])): BinData(r.astype(np.float64) * cs, int(c))
        for r, c in zip(uniq, cnts, strict=True)
    }
    return PreparedData(cbins, h * w, (h, w), coarse_b, mapped_c)


def _coarse_neighbors(data: PreparedData) -> dict[BinKey, set[BinKey]]:
    h, w = data.image_shape
    enc = encode_bins(data.mapped_coarse)
    pairs = list[Int64Array]()
    for dy, dx in ((0, 1), (1, -1), (1, 0), (1, 1)):
        src = enc[max(0, -dy) : h - max(0, dy), max(0, -dx) : w - max(0, dx)]
        dst = enc[max(0, dy) : h - max(0, -dy), max(0, dx) : w - max(0, -dx)]
        if bool(np.any(ch := src != dst)):
            pairs.append(np.column_stack((np.minimum(src[ch], dst[ch]), np.maximum(src[ch], dst[ch]))))
    neighbors: dict[BinKey, set[BinKey]] = {k: set() for k in data.coarse_bins}
    if pairs:
        edges = np.unique(np.concatenate(pairs), axis=0)
        for a, b in zip(decode_bins(edges[:, 0]), decode_bins(edges[:, 1]), strict=True):
            ka = (int(a[0]), int(a[1]), int(a[2]))
            kb = (int(b[0]), int(b[1]), int(b[2]))
            neighbors[ka].add(kb)
            neighbors[kb].add(ka)
    return neighbors


def compute_color_metrics(data: PreparedData) -> dict[BinKey, ColorMetrics]:
    neighbors = _coarse_neighbors(data)
    enc = encode_bins(data.coarse_binned)
    struct = np.ones((3, 3), dtype=int)
    metrics: dict[BinKey, ColorMetrics] = {}
    for key, bd in data.coarse_bins.items():
        comps, cnt = _scipy_label(enc == encode_bin_key(key), struct)
        coh = (int(np.max(np.bincount(comps.ravel())[1:])) / bd.count) if cnt else 0.0
        dists = [float(np.linalg.norm(bd.lab - data.coarse_bins[nb].lab)) for nb in neighbors[key]]
        metrics[key] = ColorMetrics(bd.count / data.total_pixels, float(np.mean(dists)) if dists else 0.0, coh, bd.lab)
    return metrics


def cluster_into_families(metrics: dict[BinKey, ColorMetrics], *, family_threshold: float) -> list[list[BinKey]]:
    if not math.isfinite(family_threshold) or family_threshold <= 0:
        raise ValueError("familyThreshold must be a finite positive number.")
    if len(bins := list(metrics)) < 2:
        return [[k] for k in bins]
    clusters = _scipy_cluster(np.array([metrics[k].lab for k in bins], dtype=np.float64), family_threshold)
    families: dict[int, list[BinKey]] = {}
    for k, cl in zip(bins, clusters.tolist(), strict=True):
        families.setdefault(int(cl), []).append(k)
    return list(families.values())

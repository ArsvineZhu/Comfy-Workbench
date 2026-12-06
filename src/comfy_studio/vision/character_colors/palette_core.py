"""Palette-extractor functions used by character color extraction.

Copyright Simon Sorkin; MIT license. See THIRD_PARTY.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from PIL import Image, UnidentifiedImageError
from scipy.ndimage import label

BinKey = tuple[int, int, int]
Position = tuple[int, int]
JND = 2.3
FINE_SCALE = 1.0
COARSE_SCALE = 5.0
MAX_IMAGE_PIXELS = 50_000_000
MAX_IMAGE_DIMENSION = 10_000
FAMILY_CLUSTER_THRESHOLD = 30.0

def rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """Convert RGB array (0-255) to LAB color space."""
    rgb_norm = rgb.astype(np.float64) / 255.0

    # Apply gamma correction
    mask = rgb_norm > 0.04045
    rgb_linear = np.where(mask, ((rgb_norm + 0.055) / 1.055) ** 2.4, rgb_norm / 12.92)

    # RGB to XYZ matrix
    r, g, b = rgb_linear[:, 0], rgb_linear[:, 1], rgb_linear[:, 2]
    x = r * 0.4124564 + g * 0.3575761 + b * 0.1804375
    y = r * 0.2126729 + g * 0.7151522 + b * 0.0721750
    z = r * 0.0193339 + g * 0.1191920 + b * 0.9503041

    # XYZ to LAB (D65 reference white)
    xn, yn, zn = 0.95047, 1.0, 1.08883
    x, y, z = x / xn, y / yn, z / zn

    epsilon = 0.008856
    kappa = 903.3
    fx = np.where(x > epsilon, x ** (1/3), (kappa * x + 16) / 116)
    fy = np.where(y > epsilon, y ** (1/3), (kappa * y + 16) / 116)
    fz = np.where(z > epsilon, z ** (1/3), (kappa * z + 16) / 116)

    L = 116 * fy - 16
    a = 500 * (fx - fy)
    b_val = 200 * (fy - fz)

    return np.column_stack([L, a, b_val])


def compute_chroma(lab: np.ndarray) -> float:
    """Compute chroma (saturation) from LAB coordinates."""
    return float(np.sqrt(lab[1]**2 + lab[2]**2))


def compute_hue(lab: np.ndarray) -> float:
    """Compute hue angle (0-360 degrees) from LAB coordinates."""
    return float(np.degrees(np.arctan2(lab[2], lab[1])) % 360)


def encode_bins(bins: np.ndarray) -> np.ndarray:
    """
    Encode 3D bin indices to single int64 values for fast numpy operations.

    Args:
        bins: Array of shape (..., 3) with int32 bin indices (L, a, b)

    Returns:
        Array of shape (...) with int64 encoded values
    """
    # Shift to positive range (bins can be negative for a/b channels)
    # L bins: 0 to ~43, a/b bins: -56 to +55 (all fit in 8 bits after +128 shift)
    shifted = bins.astype(np.int64) + 128
    return shifted[..., 0] * 65536 + shifted[..., 1] * 256 + shifted[..., 2]


def encode_bin_key(bin_key: BinKey) -> int:
    """Encode a single bin key tuple to int64 (avoids array creation overhead)."""
    L, a, b = bin_key
    return (L + 128) * 65536 + (a + 128) * 256 + (b + 128)


def decode_bins(encoded: np.ndarray) -> np.ndarray:
    """
    Decode int64 encoded bins back to 3D bin indices.

    Args:
        encoded: Array of int64 encoded bin values

    Returns:
        Array of shape (..., 3) with int32 bin indices (L, a, b)
    """
    encoded = encoded.astype(np.int64)
    L = (encoded // 65536) - 128
    a = ((encoded % 65536) // 256) - 128
    b = (encoded % 256) - 128
    return np.stack([L, a, b], axis=-1).astype(np.int32)


@dataclass
class BinData:
    """Data for a single color bin."""
    lab: np.ndarray  # Representative LAB value
    count: int  # Pixel count
    positions: list[Position] = field(default_factory=list)  # (y, x) positions


@dataclass
class PreparedData:
    """Output of Stage 1: Data Preparation."""
    fine_bins: dict[BinKey, BinData]
    coarse_bins: dict[BinKey, BinData]
    fine_to_coarse: dict[BinKey, BinKey]
    coarse_to_fine: dict[BinKey, list[BinKey]]
    total_pixels: int
    image_shape: tuple[int, int]
    # Pre-built arrays for vectorized operations
    fine_binned: np.ndarray  # (h, w, 3) array of fine bin indices
    coarse_binned: np.ndarray  # (h, w, 3) array of coarse bin indices


def prepare_data(image_path: str, downscale: bool = True) -> PreparedData:
    """
    Stage 1: Load image and quantize at two scales.

    Fine scale (JND): preserves gradient steps
    Coarse scale (~5x JND): captures major color blocks

    Args:
        image_path: Path to the image file
        downscale: If True, resize images so longest edge is 256px (default: True)

    Raises:
        FileNotFoundError: If image file doesn't exist
        ValueError: If file is not a valid image or exceeds size limits
    """
    # Load image with validation
    try:
        img = Image.open(image_path)
    except FileNotFoundError:
        raise FileNotFoundError(f"Image not found: {image_path}")
    except UnidentifiedImageError as e:
        raise ValueError(f"Not a valid image file: {e}")
    except IOError as e:
        raise ValueError(f"Could not read image: {e}")

    # Validate image dimensions (security: prevent decompression bombs)
    width, height = img.size
    if width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION:
        raise ValueError(
            f"Image dimensions {width}x{height} exceed maximum "
            f"{MAX_IMAGE_DIMENSION}x{MAX_IMAGE_DIMENSION}"
        )
    if width * height > MAX_IMAGE_PIXELS:
        raise ValueError(
            f"Image has {width * height:,} pixels, exceeding maximum {MAX_IMAGE_PIXELS:,}"
        )

    # Downscale if enabled and image exceeds 256px on longest edge
    if downscale and max(width, height) > 256:
        scale = 256 / max(width, height)
        new_width = int(width * scale)
        new_height = int(height * scale)
        img = img.resize((new_width, new_height), Image.Resampling.LANCZOS)

    img = img.convert('RGB')
    pixels = np.array(img)
    h, w = pixels.shape[:2]

    # Convert to LAB
    lab_flat = rgb_to_lab(pixels.reshape(-1, 3))
    lab_image = lab_flat.reshape(h, w, 3)

    # Quantize at both scales
    fine_size = FINE_SCALE * JND
    coarse_size = COARSE_SCALE * JND

    fine_binned = np.round(lab_image / fine_size).astype(np.int32)
    coarse_binned = np.round(lab_image / coarse_size).astype(np.int32)

    # Vectorized bin data extraction using np.unique
    # Reshape to (n_pixels, 3) for unique operation
    fine_flat = fine_binned.reshape(-1, 3)
    coarse_flat = coarse_binned.reshape(-1, 3)

    # Get unique bins and counts for fine scale
    fine_unique, fine_inverse, fine_counts = np.unique(
        fine_flat, axis=0, return_inverse=True, return_counts=True
    )

    # Get unique bins and counts for coarse scale
    coarse_unique, coarse_inverse, coarse_counts = np.unique(
        coarse_flat, axis=0, return_inverse=True, return_counts=True
    )

    # Build fine bins dict (without positions - use arrays directly)
    fine_bins: dict[BinKey, BinData] = {}
    for i, (bin_arr, count) in enumerate(zip(fine_unique, fine_counts)):
        bin_key = tuple(bin_arr)
        fine_lab = bin_arr.astype(np.float64) * fine_size
        fine_bins[bin_key] = BinData(lab=fine_lab, count=int(count), positions=[])

    # Build coarse bins dict
    coarse_bins: dict[BinKey, BinData] = {}
    for i, (bin_arr, count) in enumerate(zip(coarse_unique, coarse_counts)):
        bin_key = tuple(bin_arr)
        coarse_lab = bin_arr.astype(np.float64) * coarse_size
        coarse_bins[bin_key] = BinData(lab=coarse_lab, count=int(count), positions=[])

    # Build scale mappings using vectorized lookup
    # For each fine bin, find corresponding coarse bin
    fine_to_coarse: dict[BinKey, BinKey] = {}
    coarse_to_fine: dict[BinKey, list[BinKey]] = {}

    for fine_bin in fine_bins:
        # Get one pixel position with this fine bin to find its coarse bin
        fine_arr = np.array(fine_bin)
        coarse_arr = np.round(fine_arr * fine_size / coarse_size).astype(np.int32)
        coarse_bin = tuple(coarse_arr)
        fine_to_coarse[fine_bin] = coarse_bin
        if coarse_bin not in coarse_to_fine:
            coarse_to_fine[coarse_bin] = []
        coarse_to_fine[coarse_bin].append(fine_bin)

    return PreparedData(
        fine_bins=fine_bins,
        coarse_bins=coarse_bins,
        fine_to_coarse=fine_to_coarse,
        coarse_to_fine=coarse_to_fine,
        total_pixels=h * w,
        image_shape=(h, w),
        fine_binned=fine_binned,
        coarse_binned=coarse_binned,
    )


@dataclass
class StabilityInfo:
    """Scale stability classification for a coarse bin."""
    stability_type: str  # 'anchor', 'gradient', 'texture'
    fine_count: int  # Number of fine children
    fine_variance: float  # LAB variance of fine children
    dominant_axis: str | None = None  # 'L', 'a', 'b' if gradient


@dataclass
class ColorMetrics:
    """Per-color metrics."""
    coverage: float
    chroma: float
    hue: float
    local_contrast: float
    coherence: float
    isolation: float
    lab: np.ndarray


def analyze_scale_stability(data: PreparedData) -> dict:
    """
    Stage 2a: Classify each coarse bin by its fine-scale structure.

    ANCHOR: 1-2 fine children, color is stable
    GRADIENT: 3+ fine children with monotonic LAB progression
    TEXTURE: 3+ fine children scattered in LAB space
    """
    stability = {}
    fine_size = FINE_SCALE * JND

    for coarse_bin, fine_list in data.coarse_to_fine.items():
        fine_count = len(fine_list)

        if fine_count <= 2:
            stability[coarse_bin] = StabilityInfo(
                stability_type='anchor',
                fine_count=fine_count,
                fine_variance=0.0
            )
            continue

        # Get LAB values of fine children
        fine_labs = np.array([np.array(fb) * fine_size for fb in fine_list])

        # Compute variance in each dimension
        var_L = np.var(fine_labs[:, 0])
        var_a = np.var(fine_labs[:, 1])
        var_b = np.var(fine_labs[:, 2])
        total_var = var_L + var_a + var_b

        # Check for monotonic progression (gradient vs texture)
        # A gradient has most variance in one axis with monotonic progression
        max_var_axis = np.argmax([var_L, var_a, var_b])
        axis_names = ['L', 'a', 'b']

        # Sort fine bins by the dominant axis
        sorted_labs = fine_labs[fine_labs[:, max_var_axis].argsort()]

        # Check monotonicity: differences should be mostly same sign
        diffs = np.diff(sorted_labs[:, max_var_axis])
        if len(diffs) > 0:
            pos_ratio = np.sum(diffs >= 0) / len(diffs)
            is_monotonic = pos_ratio > 0.7 or pos_ratio < 0.3
        else:
            is_monotonic = False

        # Gradient: one dominant axis with monotonic progression
        dominant_var_ratio = max(var_L, var_a, var_b) / (total_var + 1e-10)

        if is_monotonic and dominant_var_ratio > 0.5:
            stability[coarse_bin] = StabilityInfo(
                stability_type='gradient',
                fine_count=fine_count,
                fine_variance=total_var,
                dominant_axis=axis_names[max_var_axis]
            )
        else:
            stability[coarse_bin] = StabilityInfo(
                stability_type='texture',
                fine_count=fine_count,
                fine_variance=total_var
            )

    return stability


def build_adjacency_graph(data: PreparedData) -> tuple[dict, dict]:
    """
    Build adjacency graph at fine scale with 8-connectivity.

    Uses vectorized numpy operations with bin encoding for fast aggregation.

    Returns:
        adjacency: {(b1, b2): count} - symmetric edge counts
        directional: {(b1, b2): {'right': n, 'left': n, ...}} - directional counts
    """
    fine_binned = data.fine_binned  # (h, w, 3) array

    # Direction mappings: (dy, dx) -> direction name
    DIRECTIONS = [
        ((-1, -1), 'up_left'),    ((-1, 0), 'above'),    ((-1, 1), 'up_right'),
        ((0, -1), 'left'),                                ((0, 1), 'right'),
        ((1, -1), 'down_left'),   ((1, 0), 'below'),     ((1, 1), 'down_right')
    ]
    ALL_DIRS = [name for _, name in DIRECTIONS]

    # Collect all edges across all directions
    all_src_encoded: list[np.ndarray] = []
    all_nbr_encoded: list[np.ndarray] = []
    all_dir_indices: list[np.ndarray] = []

    for dir_idx, ((dy, dx), dir_name) in enumerate(DIRECTIONS):
        # Define slices for source and neighbor regions
        if dy == -1:
            src_y, nbr_y = slice(1, None), slice(None, -1)
        elif dy == 1:
            src_y, nbr_y = slice(None, -1), slice(1, None)
        else:
            src_y, nbr_y = slice(None), slice(None)

        if dx == -1:
            src_x, nbr_x = slice(1, None), slice(None, -1)
        elif dx == 1:
            src_x, nbr_x = slice(None, -1), slice(1, None)
        else:
            src_x, nbr_x = slice(None), slice(None)

        # Extract aligned regions
        src = fine_binned[src_y, src_x]  # Source pixels
        nbr = fine_binned[nbr_y, nbr_x]  # Neighbor pixels in this direction

        # Find where colors differ (edge exists)
        diff_mask = np.any(src != nbr, axis=2)

        # Get bin values at edge locations
        edge_ys, edge_xs = np.where(diff_mask)
        if len(edge_ys) == 0:
            continue

        src_bins = src[edge_ys, edge_xs]  # (n_edges, 3)
        nbr_bins = nbr[edge_ys, edge_xs]  # (n_edges, 3)

        # Encode bins to int64 for fast operations
        src_encoded = encode_bins(src_bins)
        nbr_encoded = encode_bins(nbr_bins)

        all_src_encoded.append(src_encoded)
        all_nbr_encoded.append(nbr_encoded)
        all_dir_indices.append(np.full(len(src_encoded), dir_idx, dtype=np.int64))

    # Early exit if no edges found
    if not all_src_encoded:
        return {}, {}

    # Concatenate all edges
    src_all = np.concatenate(all_src_encoded)
    nbr_all = np.concatenate(all_nbr_encoded)
    dir_all = np.concatenate(all_dir_indices)

    # === Build symmetric adjacency using np.unique ===
    # Sort each pair so (a,b) and (b,a) map to same key
    pairs = np.column_stack([src_all, nbr_all])
    symmetric_pairs = np.sort(pairs, axis=1)

    # Aggregate counts with np.unique
    unique_sym, sym_counts = np.unique(symmetric_pairs, axis=0, return_counts=True)

    # Decode all bins at once (vectorized), then build dict
    decoded_sym_b1 = decode_bins(unique_sym[:, 0])  # (n, 3)
    decoded_sym_b2 = decode_bins(unique_sym[:, 1])  # (n, 3)

    adjacency: dict[tuple[BinKey, BinKey], int] = {}
    for i in range(len(unique_sym)):
        b1 = tuple(decoded_sym_b1[i])
        b2 = tuple(decoded_sym_b2[i])
        adjacency[(b1, b2)] = int(sym_counts[i])

    # === Build directional counts using np.unique ===
    # Stack (src, nbr, direction) triplets
    directed_triplets = np.column_stack([src_all, nbr_all, dir_all])
    unique_dir, dir_counts = np.unique(directed_triplets, axis=0, return_counts=True)

    # Decode all bins at once (vectorized), then build dict
    decoded_dir_b1 = decode_bins(unique_dir[:, 0])  # (n, 3)
    decoded_dir_b2 = decode_bins(unique_dir[:, 1])  # (n, 3)

    directional: dict[tuple[BinKey, BinKey], dict[str, int]] = {}
    for i in range(len(unique_dir)):
        b1 = tuple(decoded_dir_b1[i])
        b2 = tuple(decoded_dir_b2[i])
        dir_idx = int(unique_dir[i, 2])
        dir_name = ALL_DIRS[dir_idx]

        key = (b1, b2)
        if key not in directional:
            directional[key] = {d: 0 for d in ALL_DIRS}
        directional[key][dir_name] = int(dir_counts[i])

    return adjacency, directional


def compute_color_metrics(data: PreparedData, adjacency: dict, stability: dict) -> dict:
    """
    Stage 2c: Compute per-color metrics for coarse bins.
    """
    coarse_size = COARSE_SCALE * JND
    fine_size = FINE_SCALE * JND
    metrics = {}

    # Build neighbor lookup for coarse bins (via fine adjacency)
    coarse_neighbors = {b: set() for b in data.coarse_bins}
    coarse_adjacency_count = {b: 0 for b in data.coarse_bins}

    for (f1, f2), count in adjacency.items():
        c1 = data.fine_to_coarse.get(f1)
        c2 = data.fine_to_coarse.get(f2)
        if c1 and c2 and c1 != c2:
            coarse_neighbors[c1].add(c2)
            coarse_neighbors[c2].add(c1)
            coarse_adjacency_count[c1] += count
            coarse_adjacency_count[c2] += count

    # Compute local contrast (average LAB distance to neighbors)
    local_contrast = {}
    for coarse_bin, neighbors in coarse_neighbors.items():
        if not neighbors:
            local_contrast[coarse_bin] = 0.0
            continue

        lab = data.coarse_bins[coarse_bin].lab
        distances = []
        for neighbor in neighbors:
            neighbor_lab = data.coarse_bins[neighbor].lab
            distances.append(np.linalg.norm(lab - neighbor_lab))
        local_contrast[coarse_bin] = np.mean(distances) if distances else 0.0

    # Compute coherence (largest blob / total pixels)
    coherence = compute_coherence(data)

    # Compute isolation (inverse of neighbor count, normalized)
    max_neighbors = max(len(n) for n in coarse_neighbors.values()) if coarse_neighbors else 1

    for coarse_bin, bin_data in data.coarse_bins.items():
        lab = bin_data.lab
        chroma = compute_chroma(lab)
        hue = compute_hue(lab)
        coverage = bin_data.count / data.total_pixels

        neighbor_count = len(coarse_neighbors[coarse_bin])
        isolation = 1.0 - (neighbor_count / (max_neighbors + 1))

        metrics[coarse_bin] = ColorMetrics(
            coverage=coverage,
            chroma=chroma,
            hue=hue,
            local_contrast=local_contrast.get(coarse_bin, 0.0),
            coherence=coherence.get(coarse_bin, 0.0),
            isolation=isolation,
            lab=lab
        )

    return metrics


def compute_coherence(data: PreparedData) -> dict[BinKey, float]:
    """Compute spatial coherence for each coarse bin."""
    coarse_binned = data.coarse_binned
    h, w = data.image_shape

    # Pre-encode coarse bins to int64 for fast scalar comparison
    # This replaces 3-element array comparison with single integer comparison
    coarse_encoded = encode_bins(coarse_binned.reshape(-1, 3)).reshape(h, w)

    coherence: dict[BinKey, float] = {}
    structure = np.ones((3, 3), dtype=int)

    for coarse_bin, bin_data in data.coarse_bins.items():
        if bin_data.count == 0:
            coherence[coarse_bin] = 0.0
            continue

        # Encode bin key and compare as scalar (much faster than 3-way comparison)
        bin_encoded = encode_bin_key(coarse_bin)
        mask = coarse_encoded == bin_encoded

        # Find connected components
        labeled, num_blobs = label(mask, structure=structure)

        if num_blobs == 0:
            coherence[coarse_bin] = 0.0
            continue

        blob_sizes = np.bincount(labeled.ravel())[1:]
        largest_blob = int(np.max(blob_sizes))
        coherence[coarse_bin] = largest_blob / bin_data.count

    return coherence


def cluster_into_families(metrics: dict[BinKey, ColorMetrics],
                          threshold: float = FAMILY_CLUSTER_THRESHOLD) -> list[list[BinKey]]:
    """
    Cluster coarse bins into color families using hierarchical clustering.

    Colors within `threshold` LAB distance are grouped together, capturing
    perceptually similar colors regardless of their hue/lightness classification.
    """
    from scipy.cluster.hierarchy import fcluster, linkage

    bins = list(metrics.keys())
    if len(bins) < 2:
        return [[b] for b in bins]

    # Build LAB matrix from metrics
    labs = np.array([metrics[b].lab for b in bins])

    # Hierarchical clustering with average linkage
    Z = linkage(labs, method='average', metric='euclidean')
    labels = fcluster(Z, t=threshold, criterion='distance')

    # Group bins by cluster label
    families: dict[int, list[BinKey]] = {}
    for bin_key, label in zip(bins, labels):
        families.setdefault(label, []).append(bin_key)

    return list(families.values())

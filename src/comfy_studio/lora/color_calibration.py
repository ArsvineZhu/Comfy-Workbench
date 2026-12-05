"""Multi-lighting corpus CIELAB calibration, clustering, override merging, and profile publishing."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import cast

import numpy as np

from .audit_data import cleaned_general_tags
from .color_calibration_math import (
    QUANTILE_MIDS,
    circular_mean_deg,
    classify_cluster_regimes,
    extract_image_color_features,
    lch_to_srgb_hex,
    median_key,
    num_field,
    num_list_field,
    robust_pool,
)
from .project import (
    IMAGE_SUFFIXES,
    ProjectPaths,
    atomic_write_json,
    discover_raw_images,
    is_excluded,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
    normalize_tag,
    sha256_file,
)

SEMANTIC_REGIMES: tuple[tuple[str, str], ...] = (
    ("sunlit_day", "室外强光"),
    ("soft_indoor", "室内柔光"),
    ("warm_sunset", "黄昏暖光"),
    ("night_dim", "夜晚暗光"),
)
SEMANTIC_LABELS: dict[str, str] = dict(SEMANTIC_REGIMES)

_NIGHT_TAGS = frozenset(
    {
        "night",
        "night sky",
        "moonlight",
        "starry sky",
        "dark",
        "dim lighting",
        "neon lights",
        "evening",
        "dark background",
    }
)
_SUNSET_TAGS = frozenset({"sunset", "sunrise", "golden hour", "twilight", "dusk", "dawn", "warm lighting"})
_INDOOR_TAGS = frozenset(
    {
        "indoors",
        "bedroom",
        "classroom",
        "living room",
        "kitchen",
        "bathroom",
        "library",
        "hallway",
        "cafe",
        "office",
        "room",
        "on bed",
        "window",
        "curtains",
    }
)
_OUTDOOR_SUN_TAGS = frozenset(
    {
        "outdoors",
        "sunlight",
        "blue sky",
        "day",
        "dappled sunlight",
        "sunbeam",
        "lens flare",
        "backlighting",
        "sky",
        "beach",
        "park",
        "street",
        "grass",
        "trees",
        "cloudy sky",
    }
)
_SAFE_PROFILE_RE = re.compile(r"[^A-Za-z0-9._-]+")


def sanitize_profile_name(raw: str) -> str:
    """Normalize a calibration profile name into a safe cross-platform filename stem."""
    cleaned = _SAFE_PROFILE_RE.sub("_", raw.strip()).strip("._-")
    if not cleaned or cleaned in {".", "..", "none"}:
        raise ValueError("Invalid calibration profile name")
    return cleaned


def _first_hit(tags: set[str], vocab: frozenset[str]) -> str | None:
    hits = sorted(tags & vocab)
    return hits[0] if hits else None


def classify_semantic_regime(feat: Mapping[str, object], tags: set[str]) -> tuple[str, str]:
    """Classify one image into `(regime_id, reason)` using Danbooru lighting tags + scene photometry."""
    bg_l50 = num_field(feat, "bgL50", 55.0)
    bg_l90 = num_field(feat, "bgL90", 75.0)
    hi_ratio = num_field(feat, "highlightRatio", 0.0)
    amb_a = num_field(feat, "ambientA", 0.0)
    amb_b = num_field(feat, "ambientB", 0.0)
    skin_l50 = num_field(feat, "skinL50", bg_l50)

    night_hit = _first_hit(tags, _NIGHT_TAGS)
    sunset_hit = _first_hit(tags, _SUNSET_TAGS)
    indoor_hit = _first_hit(tags, _INDOOR_TAGS)
    outdoor_hit = _first_hit(tags, _OUTDOOR_SUN_TAGS)

    if (
        bg_l50 < 36.0
        or (bg_l50 < 46.0 and skin_l50 < 66.0 and bg_l90 < 72.0)
        or (night_hit is not None and bg_l50 < 62.0 and hi_ratio < 0.20)
        or (bg_l50 < 52.0 and amb_b < -6.0 and hi_ratio < 0.08)
    ):
        reason = f"标签 {night_hit} · L50={bg_l50:.0f}" if night_hit else f"光度暗调 L50={bg_l50:.0f}"
        return "night_dim", reason

    if (sunset_hit is not None and (amb_b > 4.0 or amb_a > 2.5)) or (amb_b > 12.0 and amb_a > 3.0 and bg_l50 < 78.0):
        reason = f"标签 {sunset_hit} · b*={amb_b:.0f}" if sunset_hit else f"光度暖氛围 b*={amb_b:.0f}"
        return "warm_sunset", reason

    if (
        (outdoor_hit is not None and (bg_l90 >= 78.0 or hi_ratio >= 0.06 or skin_l50 >= 76.0))
        or (bg_l90 >= 88.0 and hi_ratio >= 0.12 and skin_l50 >= 77.0)
        or (bg_l50 >= 66.0 and skin_l50 >= 78.0)
    ):
        reason = f"标签 {outdoor_hit} · L90={bg_l90:.0f}" if outdoor_hit else f"光度高光 {hi_ratio * 100:.0f}%"
        return "sunlit_day", reason

    reason = f"标签 {indoor_hit} · L50={bg_l50:.0f}" if indoor_hit else f"光度柔光 L50={bg_l50:.0f}"
    return "soft_indoor", reason


def _aggregate_regime(regime_id: str, label: str, members: Sequence[Mapping[str, object]]) -> dict[str, object]:
    pool = robust_pool(members)
    l_mat = np.array([num_list_field(it, "skinL") for it in pool], dtype=np.float64)
    c_mat = np.array([num_list_field(it, "skinC") for it in pool], dtype=np.float64)
    h_mat = np.array([num_list_field(it, "skinH") for it in pool], dtype=np.float64)

    luma = [float(x) for x in np.median(l_mat, axis=0).tolist()]
    for idx in range(1, 5):
        luma[idx] = max(luma[idx], min(99.5 - (4 - idx) * 0.5, luma[idx - 1] + 0.5))
    chroma = [max(0.0, float(x)) for x in np.median(c_mat, axis=0).tolist()]
    hue_deg = [circular_mean_deg(h_mat[:, col].tolist()) for col in range(5)]
    swatches = [lch_to_srgb_hex(luma[i], chroma[i], hue_deg[i]) for i in range(5)]

    black_floor_l = median_key(pool, "blackFloorL", 10.0)
    highlight_ceil_l = median_key(pool, "highlightCeilingL", 97.0)
    halation = median_key(pool, "halationScore", 0.1)
    shadow_floor = max(0.0, min(0.65, (black_floor_l - 4.0) / 24.0))
    highlight_rolloff = max(0.05, min(0.55, (99.5 - highlight_ceil_l) / 14.0))
    sun_halation = max(0.0, min(0.65, halation))

    return {
        "id": regime_id,
        "label": label,
        "sampleCount": len(members),
        "lowConfidence": len(members) < 5,
        "centroid": {
            "bgL50": round(median_key(pool, "bgL50", 55.0), 3),
            "bgL90": round(median_key(pool, "bgL90", 75.0), 3),
            "highlightRatio": round(median_key(pool, "highlightRatio", 0.0), 4),
            "ambientA": round(median_key(pool, "ambientA", 0.0), 3),
            "ambientB": round(median_key(pool, "ambientB", 0.0), 3),
            "skinL50": round(median_key(pool, "skinL50", 70.0), 3),
            "skinContrast": round(median_key(pool, "skinContrast", 15.0), 3),
        },
        "skinAnchors": {
            "quantiles": list(QUANTILE_MIDS),
            "luma": [round(val, 3) for val in luma],
            "chroma": [round(val, 3) for val in chroma],
            "hueDeg": [round(val, 3) for val in hue_deg],
            "swatches": swatches,
        },
        "filmic": {
            "blackFloorL": round(black_floor_l, 3),
            "highlightCeilingL": round(highlight_ceil_l, 3),
            "shadowFloor": round(shadow_floor, 3),
            "highlightRolloff": round(highlight_rolloff, 3),
            "sunHalation": round(sun_halation, 3),
        },
    }


def _extract_cached_features(
    entries: Sequence[tuple[str, str, Path]],
    cached_features: Mapping[str, Mapping[str, object]],
    *,
    force_reextract: bool,
) -> tuple[list[dict[str, object]], dict[str, dict[str, object]]]:
    ordered: list[dict[str, object]] = []
    next_cache: dict[str, dict[str, object]] = {}
    for rel_path, sha256, img_path in entries:
        prev = None if force_reextract else cached_features.get(rel_path)
        if isinstance(prev, Mapping) and str(prev.get("sha256", "")) == sha256 and isinstance(prev.get("skinL"), list):
            feat = {str(k): v for k, v in prev.items()}
        else:
            feat = extract_image_color_features(img_path, rel_path=rel_path, sha256=sha256)
        ordered.append(feat)
        next_cache[rel_path] = feat
    return ordered, next_cache


def build_calibration_workspace(
    *,
    profile_name: str,
    features: Sequence[Mapping[str, object]],
    tags_by_rel: Mapping[str, set[str]],
    strategy: str = "semantic",
    cluster_count: int = 3,
    overrides: Mapping[str, str] | None = None,
) -> dict[str, object]:
    """Classify images, apply per-image overrides, aggregate lighting regimes, and build UI/profile payload."""
    clean_name = sanitize_profile_name(profile_name)
    norm_strategy = "cluster" if strategy == "cluster" else "semantic"
    norm_k = max(2, min(4, int(cluster_count)))
    override_map = {str(k): str(v) for k, v in (overrides or {}).items() if str(v).strip()}

    if norm_strategy == "cluster":
        auto_map, regime_defs = classify_cluster_regimes(features, cluster_count=norm_k)
    else:
        regime_defs = list(SEMANTIC_REGIMES)
        auto_map = {
            str(f["relPath"]): classify_semantic_regime(f, tags_by_rel.get(str(f["relPath"]), set()))
            for f in features
            if not bool(f.get("skipped", False))
        }

    valid_ids = {rid for rid, _ in regime_defs}
    label_by_id = dict(regime_defs)
    grouped: dict[str, list[Mapping[str, object]]] = {rid: [] for rid, _ in regime_defs}
    items_out: list[dict[str, object]] = []
    override_count = 0
    skipped_count = 0

    for feat in features:
        rel = str(feat["relPath"])
        sha = str(feat["sha256"])
        skipped = bool(feat.get("skipped", False))
        if skipped:
            skipped_count += 1
            items_out.append(
                {
                    "relPath": rel,
                    "sha256": sha,
                    "autoRegime": None,
                    "effectiveRegime": None,
                    "overridden": False,
                    "reason": str(feat.get("skipReason") or "low_skin_coverage"),
                    "skipped": True,
                    "skinCoverage": num_field(feat, "skinCoverage", 0.0),
                    "bgL50": num_field(feat, "bgL50", 0.0),
                    "ambientB": num_field(feat, "ambientB", 0.0),
                    "skinL50": num_field(feat, "skinL50", 0.0),
                }
            )
            continue

        auto_regime, reason = auto_map.get(rel, (regime_defs[0][0], "默认归类"))
        requested = override_map.get(rel)
        if requested and requested in valid_ids and requested != auto_regime:
            effective = requested
            overridden = True
            override_count += 1
        else:
            effective = auto_regime
            overridden = False

        grouped[effective].append(feat)
        items_out.append(
            {
                "relPath": rel,
                "sha256": sha,
                "autoRegime": auto_regime,
                "effectiveRegime": effective,
                "overridden": overridden,
                "reason": reason,
                "skipped": False,
                "skinCoverage": num_field(feat, "skinCoverage", 0.0),
                "bgL50": num_field(feat, "bgL50", 0.0),
                "ambientB": num_field(feat, "ambientB", 0.0),
                "skinL50": num_field(feat, "skinL50", 0.0),
            }
        )

    regimes = [
        _aggregate_regime(rid, label_by_id[rid], grouped[rid]) for rid, _ in regime_defs if len(grouped[rid]) > 0
    ]
    used_count = len(features) - skipped_count
    created_at = datetime.now(UTC).isoformat()
    profile = {
        "version": 1,
        "name": clean_name,
        "strategy": norm_strategy,
        "clusterCount": norm_k if norm_strategy == "cluster" else len(regimes),
        "createdAt": created_at,
        "sourceCount": len(features),
        "usedCount": used_count,
        "skippedCount": skipped_count,
        "overrideCount": override_count,
        "regimes": regimes,
    }
    return {
        "profile": profile,
        "availableRegimes": [{"id": rid, "label": lbl} for rid, lbl in regime_defs],
        "items": items_out,
    }


def _load_json_dict(path: Path) -> dict[str, object]:
    if not path.is_file():
        return {}
    try:
        raw: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {str(k): v for k, v in cast(dict[object, object], raw).items()} if isinstance(raw, dict) else {}


def _tags_for_lora_item(
    sha256: str,
    raw_tags: Mapping[str, Mapping[str, object]],
    cfg_min_threshold: float,
    caption_override: str | None,
) -> set[str]:
    if caption_override is not None:
        return {normalize_tag(p) for p in caption_override.split(",") if p.strip()}
    raw_entry = raw_tags.get(sha256)
    if not isinstance(raw_entry, Mapping):
        return set()
    cats_raw = raw_entry.get("categories")
    if not isinstance(cats_raw, Mapping):
        return set()
    cats = cast(dict[str, object], cats_raw)
    general = cats.get("general")
    if not isinstance(general, Mapping):
        return set()
    thresh = min(cfg_min_threshold, 0.20)
    return {
        normalize_tag(str(tag))
        for tag, score in cast(dict[object, object], general).items()
        if isinstance(score, int | float) and float(score) >= thresh
    }


def calibrate_lora_project(
    project_dir: Path,
    *,
    strategy: str = "semantic",
    cluster_count: int = 3,
    overrides: Mapping[str, str] | None = None,
    caption_overrides: Mapping[str, str] | None = None,
    force_reextract: bool = False,
) -> dict[str, object]:
    """Extract/update CIELAB features for active LoRA raw images and save `03_reports/color_calibration.json`."""
    root = project_dir.resolve()
    paths = ProjectPaths(root)
    cfg = load_project_config(root)
    exclude_set = load_exclude_set(root)
    raw_images = [img for img in discover_raw_images(root) if not is_excluded(img.rel_path, exclude_set)]
    raw_tags = load_raw_tags_cache(root)
    blacklist = set[str]()
    if not raw_images:
        raise ValueError("01_raw contains no active images to calibrate.")

    feat_cache_path = paths.reports_dir / "color_features.json"
    raw_cache = _load_json_dict(feat_cache_path)
    cached_items_raw = raw_cache.get("images")
    cached_items: dict[str, Mapping[str, object]] = (
        {
            str(k): cast(Mapping[str, object], v)
            for k, v in cast(dict[object, object], cached_items_raw).items()
            if isinstance(v, Mapping)
        }
        if isinstance(cached_items_raw, dict)
        else {}
    )

    entries = [(img.rel_path, img.sha256, img.path) for img in raw_images]
    features, next_cache = _extract_cached_features(entries, cached_items, force_reextract=force_reextract)
    atomic_write_json(feat_cache_path, {"version": 1, "images": next_cache})

    tags_by_rel: dict[str, set[str]] = {}
    for img in raw_images:
        override_txt = caption_overrides.get(img.sha256) if caption_overrides is not None else None
        tags = _tags_for_lora_item(img.sha256, raw_tags, cfg.general_threshold, override_txt)
        if override_txt is None and img.sha256 in raw_tags:
            cats = raw_tags[img.sha256].get("categories")
            if isinstance(cats, dict):
                tags.update(cleaned_general_tags(cast(dict[str, object], cats), cfg, blacklist))
        tags_by_rel[img.rel_path] = tags

    workspace = build_calibration_workspace(
        profile_name=cfg.name or root.name,
        features=features,
        tags_by_rel=tags_by_rel,
        strategy=strategy,
        cluster_count=cluster_count,
        overrides=overrides,
    )
    atomic_write_json(paths.reports_dir / "color_calibration.json", workspace, indent=2)
    return workspace


def calibrate_folder(
    folder: Path,
    *,
    profile_name: str,
    strategy: str = "semantic",
    cluster_count: int = 3,
    max_side: int = 384,
) -> dict[str, object]:
    """Extract a multi-lighting CIELAB calibration workspace from any image directory."""
    src_dir = folder.resolve()
    if not src_dir.is_dir():
        raise FileNotFoundError(f"Calibration image folder not found: {src_dir}")
    features: list[dict[str, object]] = []
    tags_by_rel: dict[str, set[str]] = {}
    for candidate in sorted(src_dir.rglob("*"), key=lambda p: p.as_posix().casefold()):
        if not candidate.is_file() or candidate.suffix.lower() not in IMAGE_SUFFIXES:
            continue
        rel = candidate.relative_to(src_dir).as_posix()
        sha = sha256_file(candidate)
        features.append(extract_image_color_features(candidate, rel_path=rel, sha256=sha, max_side=max_side))
        txt = candidate.with_suffix(".txt")
        if txt.is_file():
            raw_txt = txt.read_text(encoding="utf-8", errors="replace")
            tags_by_rel[rel] = {normalize_tag(part) for part in raw_txt.split(",") if part.strip()}
        else:
            tags_by_rel[rel] = set()
    if not features:
        raise ValueError(f"No supported images found under {src_dir}")
    return build_calibration_workspace(
        profile_name=profile_name,
        features=features,
        tags_by_rel=tags_by_rel,
        strategy=strategy,
        cluster_count=cluster_count,
    )


def publish_color_profile(profile: Mapping[str, object], *, targets: Sequence[Path]) -> list[Path]:
    """Write calibration profile JSON atomically to all target runtime directories."""
    name = sanitize_profile_name(str(profile.get("name", "")))
    written: list[Path] = []
    seen: set[Path] = set()
    for target_dir in targets:
        resolved = target_dir.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        dest = resolved / f"{name}.json"
        atomic_write_json(dest, dict(profile), indent=2)
        written.append(dest)
    return written

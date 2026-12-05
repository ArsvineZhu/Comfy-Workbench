"""Image integrity checks, SDXL bucketing geometry, dHash clustering, and structured audit metrics."""

from __future__ import annotations

from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from PIL import Image, ImageOps

from .project import (
    CONFIGS_DIR,
    ProjectConfig,
    RawImage,
    build_blacklist,
    is_excluded,
    load_word_list,
    normalize_tag,
)


@dataclass(frozen=True, slots=True)
class ImageAudit:
    raw: RawImage
    excluded: bool
    corrupt: bool
    error: str
    width: int
    height: int
    mode: str
    short_side: int
    long_side: int
    bucket: tuple[int, int]
    dhash: int


def compute_dhash(image: Image.Image) -> int:
    gray = image.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    pixels = gray.tobytes()
    bits = 0
    bit_index = 0
    for y in range(8):
        offset = y * 9
        for x in range(8):
            if pixels[offset + x] > pixels[offset + x + 1]:
                bits |= 1 << bit_index
            bit_index += 1
    return bits


def hamming_distance(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def assign_sdxl_bucket(
    width: int,
    height: int,
    *,
    target_area: int = 1024 * 1024,
    min_reso: int = 512,
    max_reso: int = 1536,
    step: int = 64,
    no_upscale: bool = True,
) -> tuple[int, int]:
    if width <= 0 or height <= 0:
        return (1024, 1024)
    target_ar = width / height
    max_w = min(max_reso, max(min_reso, (width // step) * step)) if no_upscale else max_reso
    max_h = min(max_reso, max(min_reso, (height // step) * step)) if no_upscale else max_reso
    area_cap = min(target_area, width * height) if no_upscale else target_area

    best: tuple[int, int] = (min_reso, min_reso)
    best_score: tuple[float, int] = (float("inf"), 1)
    for bw in range(min_reso, max_w + 1, step):
        for bh in range(min_reso, max_h + 1, step):
            area = bw * bh
            if area > area_cap:
                continue
            ar_err = abs((bw / bh) - target_ar)
            score = (round(ar_err, 6), -area)
            if score < best_score:
                best_score = score
                best = (bw, bh)
    return best


def inspect_images(raw_images: Sequence[RawImage], exclude_set: set[str]) -> list[ImageAudit]:
    audits: list[ImageAudit] = []
    for item in raw_images:
        excluded = is_excluded(item.rel_path, exclude_set)
        try:
            with Image.open(item.path) as opened:
                img = ImageOps.exif_transpose(opened)
                img.load()
                width, height = img.size
                mode = img.mode
                dhash = 0 if excluded else compute_dhash(img)
            short_side, long_side = min(width, height), max(width, height)
            bucket = assign_sdxl_bucket(width, height)
            audits.append(
                ImageAudit(
                    raw=item,
                    excluded=excluded,
                    corrupt=False,
                    error="",
                    width=width,
                    height=height,
                    mode=mode,
                    short_side=short_side,
                    long_side=long_side,
                    bucket=bucket,
                    dhash=dhash,
                )
            )
        except (OSError, ValueError) as exc:
            audits.append(
                ImageAudit(
                    raw=item,
                    excluded=excluded,
                    corrupt=True,
                    error=str(exc) or exc.__class__.__name__,
                    width=0,
                    height=0,
                    mode="",
                    short_side=0,
                    long_side=0,
                    bucket=(0, 0),
                    dhash=0,
                )
            )
    return audits


def cluster_duplicates(records: Sequence[ImageAudit], max_distance: int) -> list[list[tuple[ImageAudit, int]]]:
    eligible = [rec for rec in records if not rec.excluded and not rec.corrupt]
    n = len(eligible)
    if n < 2:
        return []
    parent = list(range(n))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    min_dist: dict[int, int] = {}
    for i in range(n):
        hi = eligible[i].dhash
        for j in range(i + 1, n):
            dist = hamming_distance(hi, eligible[j].dhash)
            if dist <= max_distance:
                ri, rj = find(i), find(j)
                if ri != rj:
                    parent[rj] = ri
                min_dist[i] = min(min_dist.get(i, dist), dist)
                min_dist[j] = min(min_dist.get(j, dist), dist)

    groups: dict[int, list[tuple[ImageAudit, int]]] = {}
    for idx, rec in enumerate(eligible):
        if idx in min_dist:
            groups.setdefault(find(idx), []).append((rec, min_dist[idx]))
    clusters = [members for members in groups.values() if len(members) >= 2]
    clusters.sort(key=lambda members: (-len(members), members[0][0].raw.rel_path))
    return clusters


def cleaned_general_tags(
    categories: Mapping[str, object],
    cfg: ProjectConfig,
    blacklist: set[str],
) -> list[str]:
    general = categories.get("general")
    if not isinstance(general, dict):
        return []
    scored = [
        (normalize_tag(str(tag)), float(score))
        for tag, score in cast(dict[str, object], general).items()
        if isinstance(score, int | float) and float(score) >= cfg.general_threshold
    ]
    scored.sort(key=lambda pair: (-pair[1], pair[0]))

    seen: set[str] = set()
    cleaned: list[str] = []
    if cfg.trigger_word.strip():
        tw = normalize_tag(cfg.trigger_word)
        seen.add(tw)
        cleaned.append(tw)

    for tag, _score in scored:
        if not tag or tag in blacklist or tag in seen:
            continue
        seen.add(tag)
        cleaned.append(tag)
    return cleaned


def _pct(part: int, total: int) -> float:
    return round((part / total * 100.0), 1) if total else 0.0


def build_audit_data(
    audits: Sequence[ImageAudit],
    raw_tags: Mapping[str, Mapping[str, object]],
    cfg: ProjectConfig,
    *,
    configs_dir: Path = CONFIGS_DIR,
    caption_overrides: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    blacklist = build_blacklist(cfg, configs_dir)
    lighting_vocab = load_word_list(configs_dir / "lighting_tags.txt")

    active = [a for a in audits if not a.excluded and not a.corrupt]
    excluded = [a for a in audits if a.excluded]
    corrupt = [a for a in audits if not a.excluded and a.corrupt]
    low_res = [a for a in active if a.short_side < cfg.min_short_side_warn]
    med_res = [a for a in active if cfg.min_short_side_warn <= a.short_side < 768]
    gold_res = [a for a in active if a.short_side >= 768]
    downscale = [a for a in active if a.long_side > cfg.max_long_side]
    clusters = cluster_duplicates(audits, cfg.dhash_max_distance)
    override_shas: set[str] = set(caption_overrides) if caption_overrides is not None else set()
    tagged = [a for a in active if a.raw.sha256 in raw_tags or a.raw.sha256 in override_shas]
    untagged = [a for a in active if a.raw.sha256 not in raw_tags and a.raw.sha256 not in override_shas]

    bucket_counts = Counter(rec.bucket for rec in active)
    buckets = [
        {"width": bw, "height": bh, "label": f"{bw}x{bh}", "count": cnt, "percent": _pct(cnt, len(active))}
        for (bw, bh), cnt in sorted(bucket_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    folder_counts = Counter(rec.raw.group_folder for rec in active)
    folders = [
        {
            "folder": folder,
            "count": cnt,
            "percent": _pct(cnt, len(active)),
            "warn": bool(folder != "_root" and _pct(cnt, len(active)) > cfg.char_quota_warn_pct),
        }
        for folder, cnt in sorted(folder_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    duplicate_clusters = [
        {
            "index": idx,
            "members": [
                {
                    "sha256": rec.raw.sha256,
                    "relPath": rec.raw.rel_path,
                    "width": rec.width,
                    "height": rec.height,
                    "minDistance": dist,
                }
                for rec, dist in members
            ],
        }
        for idx, members in enumerate(clusters, start=1)
    ]

    characters: list[dict[str, Any]] = []
    styles: list[dict[str, Any]] = []
    lighting: list[dict[str, Any]] = []
    tag_stats: list[dict[str, Any]] = []
    no_lighting: list[str] = []
    tag_outliers: list[dict[str, Any]] = []
    unique_tag_count = 0
    avg_tags_per_image = 0.0

    if tagged:
        char_counts: Counter[str] = Counter()
        style_counts: Counter[str] = Counter()
        lighting_counts: Counter[str] = Counter()
        tag_counts: Counter[str] = Counter()
        total_tag_instances = 0

        for rec in tagged:
            raw_entry = raw_tags.get(rec.raw.sha256)
            cats = raw_entry.get("categories") if isinstance(raw_entry, Mapping) else None
            categories = cast(dict[str, object], cats) if isinstance(cats, dict) else None
            if categories is not None:
                chars = categories.get("character")
                if isinstance(chars, dict):
                    for cname, score in cast(dict[str, object], chars).items():
                        if isinstance(score, int | float) and float(score) >= 0.40:
                            char_counts[normalize_tag(str(cname))] += 1
                style_map = categories.get("style")
                if isinstance(style_map, dict):
                    for sname, score in cast(dict[str, object], style_map).items():
                        if isinstance(score, int | float) and float(score) >= 0.25:
                            style_counts[normalize_tag(str(sname))] += 1
            override = caption_overrides.get(rec.raw.sha256) if caption_overrides is not None else None
            if override is not None:
                cleaned = list(dict.fromkeys(normalize_tag(part) for part in override.split(",") if part.strip()))
            elif categories is not None:
                cleaned = cleaned_general_tags(categories, cfg, blacklist)
            else:
                continue
            total_tag_instances += len(cleaned)
            for tag in cleaned:
                tag_counts[tag] += 1
            if len(cleaned) < 12 or len(cleaned) > 60:
                tag_outliers.append({"relPath": rec.raw.rel_path, "count": len(cleaned)})
            matched_lights = [t for t in cleaned if t in lighting_vocab]
            if matched_lights:
                for lt in matched_lights:
                    lighting_counts[lt] += 1
            else:
                no_lighting.append(rec.raw.rel_path)

        characters = [
            {
                "name": cname,
                "count": cnt,
                "percent": _pct(cnt, len(tagged)),
                "warn": bool(_pct(cnt, len(tagged)) > cfg.char_quota_warn_pct),
            }
            for cname, cnt in char_counts.most_common()
        ]
        styles = [
            {"name": sname, "count": cnt, "percent": _pct(cnt, len(tagged))}
            for sname, cnt in style_counts.most_common()
        ]
        lighting = [
            {"name": lt, "count": cnt, "percent": _pct(cnt, len(tagged))} for lt, cnt in lighting_counts.most_common()
        ]
        tag_stats = [
            {"name": tag, "count": cnt, "percent": _pct(cnt, len(tagged))}
            for tag, cnt in sorted(tag_counts.items(), key=lambda kv: (-kv[1], kv[0]))
        ]
        unique_tag_count = len(tag_counts)
        avg_tags_per_image = round(total_tag_instances / len(tagged), 1)

    return {
        "projectName": cfg.name,
        "summary": {
            "totalRaw": len(audits),
            "excludedCount": len(excluded),
            "corruptCount": len(corrupt),
            "activeCount": len(active),
            "goldResCount": len(gold_res),
            "mediumResCount": len(med_res),
            "lowResCount": len(low_res),
            "downscaleCount": len(downscale),
            "duplicateClusterCount": len(clusters),
            "untaggedCount": len(untagged),
            "taggedCount": len(tagged),
            "lightingCoveredCount": len(tagged) - len(no_lighting),
            "uniqueTagCount": unique_tag_count,
            "avgTagsPerImage": avg_tags_per_image,
            "charQuotaWarnPct": cfg.char_quota_warn_pct,
            "minShortSideWarn": cfg.min_short_side_warn,
            "maxLongSide": cfg.max_long_side,
            "dhashMaxDistance": cfg.dhash_max_distance,
        },
        "corruptFiles": [{"relPath": rec.raw.rel_path, "error": rec.error} for rec in corrupt],
        "lowResFiles": [{"relPath": rec.raw.rel_path, "width": rec.width, "height": rec.height} for rec in low_res],
        "buckets": buckets,
        "folders": folders,
        "duplicateClusters": duplicate_clusters,
        "characters": characters,
        "styles": styles,
        "lighting": lighting,
        "tagStats": tag_stats,
        "noLightingFiles": no_lighting,
        "tagOutliers": tag_outliers,
    }

"""Dataset standardization, caption cleaning, and non-upscaling image export."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from PIL import Image, ImageOps

from .audit import cleaned_general_tags, inspect_images, write_audit_bundle
from .masks import apply_watermark_alpha_mask, load_watermark_masks
from .project import (
    CONFIGS_DIR,
    IMAGE_SUFFIXES,
    ProjectPaths,
    atomic_write_json,
    atomic_write_text,
    build_blacklist,
    discover_raw_images,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
)

_SAFE_STEM_RE = re.compile(r"[^a-zA-Z0-9._-]+")
_STALE_SUFFIXES = IMAGE_SUFFIXES | {".txt", ".npz"}


@dataclass(frozen=True, slots=True)
class PrepareSummary:
    prepared_count: int
    skipped_excluded: int
    skipped_corrupt: int
    downscaled_count: int
    dataset_dir: Path
    audit_report_path: Path
    manifest_path: Path
    masked_count: int = 0
    audit_data: dict[str, Any] | None = None


def _safe_stem(rel_path: str) -> str:
    stem = _SAFE_STEM_RE.sub("_", Path(rel_path).stem).strip("._-")
    return stem[:48] if stem else "image"


def _to_rgb_clean(image: Image.Image) -> Image.Image:
    has_alpha = "A" in image.getbands() or (image.mode == "P" and "transparency" in image.info)
    if has_alpha:
        rgba = image.convert("RGBA")
        canvas = Image.new("RGB", rgba.size, (255, 255, 255))
        canvas.paste(rgba, mask=rgba.getchannel("A"))
        return canvas
    return image if image.mode == "RGB" else image.convert("RGB")


def _clear_stale_dataset_files(subset_dir: Path) -> None:
    subset_dir.mkdir(parents=True, exist_ok=True)
    for child in subset_dir.iterdir():
        if child.is_file() and (child.suffix.lower() in _STALE_SUFFIXES or child.name.startswith(".")):
            child.unlink()


def run_prepare(
    project_dir: Path,
    *,
    allow_untagged: bool = False,
    configs_dir: Path = CONFIGS_DIR,
    caption_overrides: Mapping[str, str] | None = None,
    write_audit: bool = True,
) -> PrepareSummary:
    paths = ProjectPaths(project_dir.resolve())
    cfg = load_project_config(project_dir)
    blacklist = build_blacklist(cfg, configs_dir)
    raw_images = discover_raw_images(project_dir)
    exclude_set = load_exclude_set(project_dir)
    audits = inspect_images(raw_images, exclude_set)
    raw_tags = load_raw_tags_cache(project_dir)
    override_shas: set[str] = set(caption_overrides) if caption_overrides is not None else set()

    active = [rec for rec in audits if not rec.excluded and not rec.corrupt]
    excluded_count = sum(1 for rec in audits if rec.excluded)
    corrupt_count = sum(1 for rec in audits if not rec.excluded and rec.corrupt)

    missing_tags = [
        rec.raw.rel_path for rec in active if rec.raw.sha256 not in raw_tags and rec.raw.sha256 not in override_shas
    ]
    if missing_tags and not allow_untagged:
        raise RuntimeError(
            f"{len(missing_tags)} active images have no raw tags yet (e.g. {missing_tags[0]}). "
            "Run `comfy-studio lora tag` first or pass `--allow-untagged`."
        )

    _clear_stale_dataset_files(paths.dataset_subset_dir)
    watermark_masks = load_watermark_masks(project_dir)
    has_alpha_masks = any(bool(watermark_masks.get(rec.raw.sha256)) for rec in active)
    manifest_entries: list[dict[str, object]] = []
    downscaled_count = 0
    masked_count = 0

    for idx, rec in enumerate(active, start=1):
        out_base = f"{idx:04d}_{_safe_stem(rec.raw.rel_path)}"
        out_img = paths.dataset_subset_dir / f"{out_base}.png"
        out_txt = paths.dataset_subset_dir / f"{out_base}.txt"
        rects = watermark_masks.get(rec.raw.sha256, [])

        with Image.open(rec.raw.path) as opened:
            transposed = ImageOps.exif_transpose(opened)
            rgb = _to_rgb_clean(transposed)
            w, h = rgb.size
            if max(w, h) > cfg.max_long_side:
                scale = cfg.max_long_side / max(w, h)
                new_size = (max(1, round(w * scale)), max(1, round(h * scale)))
                rgb = rgb.resize(new_size, Image.Resampling.LANCZOS)
                w, h = rgb.size
                downscaled_count += 1
            if has_alpha_masks:
                out_image = apply_watermark_alpha_mask(rgb, rects)
                out_image.save(out_img, format="PNG")
                if rects:
                    masked_count += 1
            else:
                rgb.save(out_img, format="PNG")

        if caption_overrides is not None and rec.raw.sha256 in caption_overrides:
            override_text = caption_overrides[rec.raw.sha256].strip()
            tags = [part.strip() for part in override_text.split(",") if part.strip()]
            atomic_write_text(out_txt, (override_text + "\n") if override_text else "")
        else:
            entry = raw_tags.get(rec.raw.sha256, {})
            cats = entry.get("categories")
            tags = cleaned_general_tags(cast(dict[str, object], cats) if isinstance(cats, dict) else {}, cfg, blacklist)
            atomic_write_text(out_txt, (", ".join(tags) + "\n") if tags else "")

        manifest_entries.append(
            {
                "dataset_stem": out_base,
                "source_rel_path": rec.raw.rel_path,
                "group_folder": rec.raw.group_folder,
                "sha256": rec.raw.sha256,
                "width": w,
                "height": h,
                "tag_count": len(tags),
                "mask_count": len(rects),
                "mask_rects": [rect.to_dict() for rect in rects],
            }
        )

    atomic_write_json(
        paths.dataset_manifest_file,
        {
            "project": cfg.name,
            "has_alpha_masks": has_alpha_masks,
            "masked_count": masked_count,
            "items": manifest_entries,
        },
        indent=2,
    )
    audit_data: dict[str, Any] | None = None
    if write_audit:
        report_path, audit_data = write_audit_bundle(
            project_dir,
            audits,
            raw_tags,
            cfg,
            configs_dir=configs_dir,
            caption_overrides=caption_overrides,
        )
    else:
        report_path = paths.audit_report_file
    return PrepareSummary(
        prepared_count=len(active),
        skipped_excluded=excluded_count,
        skipped_corrupt=corrupt_count,
        downscaled_count=downscaled_count,
        dataset_dir=paths.dataset_subset_dir,
        audit_report_path=report_path,
        manifest_path=paths.dataset_manifest_file,
        masked_count=masked_count,
        audit_data=audit_data,
    )

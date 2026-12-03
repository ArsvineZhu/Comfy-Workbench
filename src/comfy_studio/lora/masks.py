"""Normalized corner-watermark mask storage, validation, and RGBA alpha export."""

from __future__ import annotations

import json
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import cast

from PIL import Image, ImageDraw

from .project import ProjectPaths, atomic_write_json

MAX_MASKS_PER_IMAGE = 32
MIN_MASK_EXTENT = 0.001


@dataclass(frozen=True, slots=True)
class MaskRect:
    x: float
    y: float
    w: float
    h: float

    def to_dict(self) -> dict[str, float]:
        return {
            "x": round(self.x, 6),
            "y": round(self.y, 6),
            "w": round(self.w, 6),
            "h": round(self.h, 6),
        }


def _read_unit_float(value: object, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError(f"Mask rect field '{field}' must be a finite number")
    num = float(value)
    if not math.isfinite(num):
        raise ValueError(f"Mask rect field '{field}' must be finite")
    return num


def parse_mask_rects(raw: object) -> list[MaskRect]:
    """Validate and normalize a JSON list of `[0, 1]` watermark mask rectangles."""
    if not isinstance(raw, list):
        raise ValueError("maskRects must be a list")
    raw_list = cast(list[object], raw)
    if len(raw_list) > MAX_MASKS_PER_IMAGE:
        raise ValueError(f"At most {MAX_MASKS_PER_IMAGE} mask rectangles are supported per image")
    rects: list[MaskRect] = []
    for entry in raw_list:
        if not isinstance(entry, dict):
            raise ValueError("Each mask rectangle must be an object")
        table = cast(dict[object, object], entry)
        x = _read_unit_float(table.get("x"), "x")
        y = _read_unit_float(table.get("y"), "y")
        w = _read_unit_float(table.get("w"), "w")
        h = _read_unit_float(table.get("h"), "h")
        if x < 0.0 or y < 0.0 or x >= 1.0 or y >= 1.0 or w <= 0.0 or h <= 0.0 or w > 1.0 or h > 1.0:
            raise ValueError("Mask rectangle coordinates must lie in [0, 1] with positive width and height")
        w = min(w, 1.0 - x)
        h = min(h, 1.0 - y)
        if w < MIN_MASK_EXTENT or h < MIN_MASK_EXTENT:
            raise ValueError(f"Mask rectangle width and height must be at least {MIN_MASK_EXTENT}")
        rects.append(MaskRect(x=round(x, 6), y=round(y, 6), w=round(w, 6), h=round(h, 6)))
    return rects


def load_watermark_masks(project_dir: Path) -> dict[str, list[MaskRect]]:
    """Load per-SHA normalized watermark masks from `03_reports/watermark_masks.json`."""
    paths = ProjectPaths(project_dir.resolve())
    if not paths.watermark_masks_file.is_file():
        return {}
    try:
        loaded: object = json.loads(paths.watermark_masks_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(loaded, dict):
        return {}
    raw_masks = cast(dict[object, object], loaded).get("masks")
    if not isinstance(raw_masks, dict):
        return {}
    result: dict[str, list[MaskRect]] = {}
    for raw_sha, raw_rects in cast(dict[object, object], raw_masks).items():
        if not isinstance(raw_sha, str):
            continue
        try:
            rects = parse_mask_rects(raw_rects)
        except ValueError:
            continue
        if rects:
            result[raw_sha] = rects
    return result


def save_watermark_masks(project_dir: Path, masks: Mapping[str, Sequence[MaskRect]]) -> Path:
    """Persist non-empty watermark masks atomically to `03_reports/watermark_masks.json`."""
    paths = ProjectPaths(project_dir.resolve())
    serialized = {sha: [rect.to_dict() for rect in rects] for sha, rects in sorted(masks.items()) if rects}
    atomic_write_json(paths.watermark_masks_file, {"version": 1, "masks": serialized}, indent=2)
    return paths.watermark_masks_file


def set_image_watermark_masks(project_dir: Path, sha256: str, rects: Sequence[MaskRect]) -> list[MaskRect]:
    """Set or clear watermark mask rectangles for one image SHA-256 and persist to disk."""
    existing = load_watermark_masks(project_dir)
    if rects:
        existing[sha256] = list(rects)
    else:
        existing.pop(sha256, None)
    save_watermark_masks(project_dir, existing)
    return list(rects)


def prune_watermark_masks(project_dir: Path, keep_shas: set[str]) -> bool:
    """Remove watermark masks whose SHA-256 no longer exists in `01_raw`."""
    paths = ProjectPaths(project_dir.resolve())
    if not paths.watermark_masks_file.is_file():
        return False
    existing = load_watermark_masks(project_dir)
    kept = {sha: rects for sha, rects in existing.items() if sha in keep_shas}
    if len(kept) == len(existing):
        return False
    save_watermark_masks(project_dir, kept)
    return True


def apply_watermark_alpha_mask(rgb: Image.Image, rects: Sequence[MaskRect]) -> Image.Image:
    """Return an RGBA image where alpha=0 marks ignored watermark rectangles and alpha=255 marks kept pixels."""
    base_rgb = rgb if rgb.mode == "RGB" else rgb.convert("RGB")
    w, h = base_rgb.size
    alpha = Image.new("L", (w, h), 255)
    if rects and w > 0 and h > 0:
        draw = ImageDraw.Draw(alpha)
        for rect in rects:
            x0 = max(0, min(w - 1, math.floor(rect.x * w)))
            y0 = max(0, min(h - 1, math.floor(rect.y * h)))
            x1 = max(x0 + 1, min(w, math.ceil((rect.x + rect.w) * w)))
            y1 = max(y0 + 1, min(h, math.ceil((rect.y + rect.h) * h)))
            draw.rectangle((x0, y0, x1 - 1, y1 - 1), fill=0)
    rgba = base_rgb.copy()
    rgba.putalpha(alpha)
    return rgba


def subset_has_alpha_masks(project_dir: Path, subset_dir: Path | None = None) -> bool:
    """Return True when the prepared dataset subset uses RGBA alpha masks for `--masked_loss`."""
    paths = ProjectPaths(project_dir.resolve())
    if paths.dataset_manifest_file.is_file():
        try:
            manifest: object = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
            if isinstance(manifest, dict) and "has_alpha_masks" in cast(dict[object, object], manifest):
                return bool(cast(dict[object, object], manifest)["has_alpha_masks"])
        except (OSError, ValueError):
            pass
    target_dir = subset_dir.resolve() if subset_dir is not None else paths.dataset_subset_dir
    if not target_dir.is_dir():
        return False
    for candidate in sorted(target_dir.glob("*.png")):
        try:
            with Image.open(candidate) as opened:
                if opened.mode == "RGBA":
                    return True
        except (OSError, ValueError):
            continue
    return False

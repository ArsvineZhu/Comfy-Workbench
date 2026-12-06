"""Shared normalized image regions for watermark review and training masks."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import cast

MAX_MASKS_PER_IMAGE = 32
MIN_MASK_EXTENT = 0.001


@dataclass(frozen=True, slots=True)
class MaskRect:
    x: float
    y: float
    w: float
    h: float

    def to_dict(self) -> dict[str, float]:
        return {"x": round(self.x, 6), "y": round(self.y, 6), "w": round(self.w, 6), "h": round(self.h, 6)}


def intersection_over_union(a: MaskRect, b: MaskRect) -> float:
    left, top = max(a.x, b.x), max(a.y, b.y)
    right, bottom = min(a.x + a.w, b.x + b.w), min(a.y + a.h, b.y + b.h)
    intersection = max(0.0, right - left) * max(0.0, bottom - top)
    union = a.w * a.h + b.w * b.h - intersection
    return intersection / union if union > 0 else 0.0


def _read_unit_float(value: object, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError(f"Mask rect field '{field}' must be a finite number")
    num = float(value)
    if not math.isfinite(num):
        raise ValueError(f"Mask rect field '{field}' must be finite")
    return num


def parse_mask_rects(raw: object) -> list[MaskRect]:
    """Validate and normalize a JSON list of image rectangles."""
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
        w, h = min(w, 1.0 - x), min(h, 1.0 - y)
        if w < MIN_MASK_EXTENT or h < MIN_MASK_EXTENT:
            raise ValueError(f"Mask rectangle width and height must be at least {MIN_MASK_EXTENT}")
        rects.append(MaskRect(x=round(x, 6), y=round(y, 6), w=round(w, 6), h=round(h, 6)))
    return rects

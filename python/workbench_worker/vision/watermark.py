"""Local YOLO11 watermark detector with full-frame + 4 quadrant crops and IoU NMS."""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageOps

from .ort import OrtSession, create_session


@dataclass(frozen=True, slots=True)
class MaskRect:
    x: float
    y: float
    w: float
    h: float


def intersection_over_union(a: MaskRect, b: MaskRect) -> float:
    left, top = max(a.x, b.x), max(a.y, b.y)
    right, bottom = min(a.x + a.w, b.x + b.w), min(a.y + a.h, b.y + b.h)
    intersection = max(0.0, right - left) * max(0.0, bottom - top)
    union = a.w * a.h + b.w * b.h - intersection
    return intersection / union if union > 0 else 0.0


def _overlap(a: dict[str, float], b: dict[str, float]) -> float:
    return intersection_over_union(MaskRect(a["x"], a["y"], a["w"], a["h"]), MaskRect(b["x"], b["y"], b["w"], b["h"]))


def suppress_overlaps(
    boxes: list[dict[str, float]],
    *,
    max_regions: int,
    iou_threshold: float = 0.45,
) -> list[dict[str, float]]:
    if max_regions <= 0:
        raise ValueError("maxRegions must be a positive integer.")
    kept: list[dict[str, float]] = []
    for box in sorted(boxes, key=lambda item: item["confidence"], reverse=True):
        if all(_overlap(box, previous) < iou_threshold for previous in kept):
            kept.append(box)
            if len(kept) == max_regions:
                break
    return kept


def decode_predictions(
    predictions: NDArray[np.float32],
    *,
    width: int,
    height: int,
    canvas: int,
    confidence_min: float,
    max_regions: int,
    iou_threshold: float = 0.45,
) -> list[dict[str, float]]:
    if not math.isfinite(confidence_min) or not 0.0 <= confidence_min <= 1.0:
        raise ValueError("confidenceMin must be a finite number between 0 and 1.")
    if predictions.ndim != 3 or predictions.shape[0] != 1 or predictions.shape[1] != 5:
        raise ValueError(f"Unexpected watermark detector output: {predictions.shape}")
    scale = min(canvas / width, canvas / height)
    draw_w, draw_h = max(1, round(width * scale)), max(1, round(height * scale))
    left, top = (canvas - draw_w) // 2, (canvas - draw_h) // 2
    rows = predictions[0].T
    valid = np.isfinite(rows).all(axis=1) & (rows[:, 4] >= confidence_min) & (rows[:, 2] > 0) & (rows[:, 3] > 0)
    candidates: list[dict[str, float]] = []
    for cx, cy, w, h, score in rows[valid]:
        x0 = max(0.0, min(1.0, (float(cx) - float(w) / 2 - left) / draw_w))
        y0 = max(0.0, min(1.0, (float(cy) - float(h) / 2 - top) / draw_h))
        x1 = max(0.0, min(1.0, (float(cx) + float(w) / 2 - left) / draw_w))
        y1 = max(0.0, min(1.0, (float(cy) + float(h) / 2 - top) / draw_h))
        if x1 - x0 < 0.001 or y1 - y0 < 0.001:
            continue
        candidates.append(
            {
                "x": round(x0, 6),
                "y": round(y0, 6),
                "w": round(x1 - x0, 6),
                "h": round(y1 - y0, 6),
                "confidence": round(float(score), 4),
            }
        )
    return suppress_overlaps(candidates, max_regions=max_regions, iou_threshold=iou_threshold)


class WatermarkDetector:
    def __init__(
        self,
        model_path: Path,
        *,
        prefer_gpu: bool = True,
        allow_directml: bool = True,
        session: OrtSession | None = None,
    ) -> None:
        if session is None:
            self._session, self.providers = create_session(
                model_path,
                prefer_gpu=prefer_gpu,
                allow_directml=allow_directml,
                intra_op_num_threads=4,
                enable_mem_pattern=False,
            )
        else:
            self._session = session
            self.providers = session.get_providers()
        in_meta = self._session.get_inputs()[0]
        self._input = in_meta.name
        self._model_crop_side: int | None = None
        if len(in_meta.shape) == 4:
            h_dim, w_dim = in_meta.shape[2], in_meta.shape[3]
            if isinstance(h_dim, int) and isinstance(w_dim, int) and h_dim > 0 and h_dim == w_dim:
                self._model_crop_side = h_dim
        self._output = self._session.get_outputs()[0].name
        self._lock = Lock()

    def _detect_images(
        self,
        images: list[Image.Image],
        canvas: int,
        *,
        confidence_min: float,
        max_regions: int,
        iou_threshold: float,
    ) -> list[list[dict[str, float]]]:
        tensors: list[NDArray[np.float32]] = []
        for image in images:
            width, height = image.size
            scale = min(canvas / width, canvas / height)
            size = (max(1, round(width * scale)), max(1, round(height * scale)))
            prepared = Image.new("RGB", (canvas, canvas), (114, 114, 114))
            prepared.paste(
                image.resize(size, Image.Resampling.BILINEAR), ((canvas - size[0]) // 2, (canvas - size[1]) // 2)
            )
            tensors.append(np.asarray(prepared, dtype=np.float32).transpose(2, 0, 1) / np.float32(255))
        output = self._session.run([self._output], {self._input: np.stack(tensors)})[0]
        if output.shape[0] != len(images):
            raise ValueError(f"Unexpected watermark detector batch size: {output.shape}")
        return [
            decode_predictions(
                output[index : index + 1],
                width=image.width,
                height=image.height,
                canvas=canvas,
                confidence_min=confidence_min,
                max_regions=max_regions,
                iou_threshold=iou_threshold,
            )
            for index, image in enumerate(images)
        ]

    def detect(
        self,
        image: Image.Image,
        *,
        confidence_min: float,
        max_regions: int,
        full_side: int | None = None,
        crop_side: int | None = None,
        iou_threshold: float = 0.45,
    ) -> list[dict[str, float]]:
        resolved_crop = crop_side if crop_side is not None else self._model_crop_side
        if resolved_crop is None or resolved_crop <= 0:
            raise ValueError("Parameter 'cropSide' is required when watermark model input dimensions are dynamic.")
        resolved_full = full_side if full_side is not None else (resolved_crop * 3) // 2
        if resolved_full <= 0:
            raise ValueError("Parameter 'fullSide' must be positive.")

        transposed = ImageOps.exif_transpose(image)
        rgb = (transposed if transposed is not None else image).convert("RGB")
        width, height = rgb.size
        base_canvas = resolved_full if max(width, height) > resolved_full else resolved_crop
        with self._lock:
            results = self._detect_images(
                [rgb],
                base_canvas,
                confidence_min=confidence_min,
                max_regions=max_regions,
                iou_threshold=iou_threshold,
            )[0]
            if max(width, height) > resolved_full:
                crop_w, crop_h = max(1, round(width * 0.5)), max(1, round(height * 0.5))
                positions = [(x, y) for x in (0, width - crop_w) for y in (0, height - crop_h)]
                crops = [rgb.crop((x, y, x + crop_w, y + crop_h)) for x, y in positions]
                crop_batches = self._detect_images(
                    crops,
                    resolved_crop,
                    confidence_min=confidence_min,
                    max_regions=max_regions,
                    iou_threshold=iou_threshold,
                )
                for (x, y), boxes in zip(positions, crop_batches, strict=True):
                    for box in boxes:
                        results.append(
                            {
                                "x": (x + box["x"] * crop_w) / width,
                                "y": (y + box["y"] * crop_h) / height,
                                "w": box["w"] * crop_w / width,
                                "h": box["h"] * crop_h / height,
                                "confidence": box["confidence"],
                            }
                        )
        kept = suppress_overlaps(results, max_regions=max_regions, iou_threshold=iou_threshold)
        return [{key: round(value, 6) for key, value in box.items()} for box in kept]

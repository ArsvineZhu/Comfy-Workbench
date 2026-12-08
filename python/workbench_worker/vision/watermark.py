"""Local YOLO11 watermark detector with 960 + 4x640 quadrant crops and IoU 0.45 NMS."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from threading import Lock

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageOps

from .ort import OrtSession, create_session

MAX_MASKS_PER_IMAGE = 32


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


def suppress_overlaps(boxes: list[dict[str, float]]) -> list[dict[str, float]]:
    kept: list[dict[str, float]] = []
    for box in sorted(boxes, key=lambda item: item["confidence"], reverse=True):
        if all(_overlap(box, previous) < 0.45 for previous in kept):
            kept.append(box)
            if len(kept) == MAX_MASKS_PER_IMAGE:
                break
    return kept


def decode_predictions(
    predictions: NDArray[np.float32], *, width: int, height: int, canvas: int, threshold: float
) -> list[dict[str, float]]:
    if predictions.ndim != 3 or predictions.shape[0] != 1 or predictions.shape[1] != 5:
        raise ValueError(f"Unexpected watermark detector output: {predictions.shape}")
    scale = min(canvas / width, canvas / height)
    draw_w, draw_h = max(1, round(width * scale)), max(1, round(height * scale))
    left, top = (canvas - draw_w) // 2, (canvas - draw_h) // 2
    rows = predictions[0].T
    valid = np.isfinite(rows).all(axis=1) & (rows[:, 4] >= threshold) & (rows[:, 2] > 0) & (rows[:, 3] > 0)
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
    return suppress_overlaps(candidates)


class WatermarkDetector:
    def __init__(
        self,
        model_path: Path,
        *,
        prefer_gpu: bool = True,
        allow_directml: bool = False,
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
        self._input = self._session.get_inputs()[0].name
        self._output = self._session.get_outputs()[0].name
        self._lock = Lock()

    def _detect_images(self, images: list[Image.Image], canvas: int, threshold: float) -> list[list[dict[str, float]]]:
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
                output[index : index + 1], width=image.width, height=image.height, canvas=canvas, threshold=threshold
            )
            for index, image in enumerate(images)
        ]

    def detect(self, image: Image.Image, *, threshold: float = 0.25) -> list[dict[str, float]]:
        image = ImageOps.exif_transpose(image).convert("RGB")
        width, height = image.size
        with self._lock:
            results = self._detect_images([image], 960 if max(width, height) > 960 else 640, threshold)[0]
            if max(width, height) > 960:
                crop_w, crop_h = max(1, round(width * 0.5)), max(1, round(height * 0.5))
                positions = [(x, y) for x in (0, width - crop_w) for y in (0, height - crop_h)]
                crops = [image.crop((x, y, x + crop_w, y + crop_h)) for x, y in positions]
                for (x, y), boxes in zip(positions, self._detect_images(crops, 640, threshold), strict=True):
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
        return [{key: round(value, 6) for key, value in box.items()} for box in suppress_overlaps(results)]

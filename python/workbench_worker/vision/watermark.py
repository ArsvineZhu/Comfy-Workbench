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
    inter = max(0.0, min(a.x + a.w, b.x + b.w) - max(a.x, b.x)) * max(0.0, min(a.y + a.h, b.y + b.h) - max(a.y, b.y))
    return inter / u if (u := a.w * a.h + b.w * b.h - inter) > 0 else 0.0


def _overlap(a: dict[str, float], b: dict[str, float]) -> float:
    return intersection_over_union(MaskRect(a["x"], a["y"], a["w"], a["h"]), MaskRect(b["x"], b["y"], b["w"], b["h"]))


def suppress_overlaps(
    boxes: list[dict[str, float]], *, max_regions: int, iou_threshold: float = 0.45
) -> list[dict[str, float]]:
    if max_regions <= 0:
        raise ValueError("maxRegions must be a positive integer.")
    kept: list[dict[str, float]] = []
    for box in sorted(boxes, key=lambda it: it["confidence"], reverse=True):
        if all(_overlap(box, pv) < iou_threshold for pv in kept):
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
    sc = min(canvas / width, canvas / height)
    dw, dh = max(1, round(width * sc)), max(1, round(height * sc))
    left, top, rows = (canvas - dw) // 2, (canvas - dh) // 2, predictions[0].T
    valid = np.isfinite(rows).all(axis=1) & (rows[:, 4] >= confidence_min) & (rows[:, 2] > 0) & (rows[:, 3] > 0)
    cands: list[dict[str, float]] = []
    for cx, cy, w, h, score in rows[valid]:
        x0, y0 = (
            max(0.0, min(1.0, (float(cx) - float(w) / 2 - left) / dw)),
            max(0.0, min(1.0, (float(cy) - float(h) / 2 - top) / dh)),
        )
        x1, y1 = (
            max(0.0, min(1.0, (float(cx) + float(w) / 2 - left) / dw)),
            max(0.0, min(1.0, (float(cy) + float(h) / 2 - top) / dh)),
        )
        if x1 - x0 >= 0.001 and y1 - y0 >= 0.001:
            cands.append(
                {
                    "x": round(x0, 6),
                    "y": round(y0, 6),
                    "w": round(x1 - x0, 6),
                    "h": round(y1 - y0, 6),
                    "confidence": round(float(score), 4),
                }
            )
    return suppress_overlaps(cands, max_regions=max_regions, iou_threshold=iou_threshold)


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
            self._session, self.providers = session, session.get_providers()
        in_meta, self._output, self._lock = self._session.get_inputs()[0], self._session.get_outputs()[0].name, Lock()
        self._input = in_meta.name
        self._model_crop_side = (
            in_meta.shape[2]
            if (
                len(in_meta.shape) == 4
                and isinstance(in_meta.shape[2], int)
                and in_meta.shape[2] > 0
                and in_meta.shape[2] == in_meta.shape[3]
            )
            else None
        )

    def _detect_images(
        self, images: list[Image.Image], canvas: int, *, confidence_min: float, max_regions: int, iou_threshold: float
    ) -> list[list[dict[str, float]]]:
        tensors: list[NDArray[np.float32]] = []
        for img in images:
            sc = min(canvas / img.width, canvas / img.height)
            sz = (max(1, round(img.width * sc)), max(1, round(img.height * sc)))
            prep = Image.new("RGB", (canvas, canvas), (114, 114, 114))
            prep.paste(img.resize(sz, Image.Resampling.BILINEAR), ((canvas - sz[0]) // 2, (canvas - sz[1]) // 2))
            tensors.append(np.asarray(prep, dtype=np.float32).transpose(2, 0, 1) / np.float32(255))
        out = self._session.run([self._output], {self._input: np.stack(tensors)})[0]
        if out.shape[0] != len(images):
            raise ValueError(f"Unexpected watermark detector batch size: {out.shape}")
        return [
            decode_predictions(
                out[i : i + 1],
                width=im.width,
                height=im.height,
                canvas=canvas,
                confidence_min=confidence_min,
                max_regions=max_regions,
                iou_threshold=iou_threshold,
            )
            for i, im in enumerate(images)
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
        rc = crop_side if crop_side is not None else self._model_crop_side
        if rc is None or rc <= 0:
            raise ValueError("Parameter 'cropSide' is required when watermark model input dimensions are dynamic.")
        if (rf := full_side if full_side is not None else (rc * 3) // 2) <= 0:
            raise ValueError("Parameter 'fullSide' must be positive.")
        rgb = (tr if (tr := ImageOps.exif_transpose(image)) is not None else image).convert("RGB")
        w, h = rgb.size
        with self._lock:
            res = self._detect_images(
                [rgb],
                rf if max(w, h) > rf else rc,
                confidence_min=confidence_min,
                max_regions=max_regions,
                iou_threshold=iou_threshold,
            )[0]
            if max(w, h) > rf:
                cw, ch = max(1, round(w * 0.5)), max(1, round(h * 0.5))
                pos = [(x, y) for x in (0, w - cw) for y in (0, h - ch)]
                batches = self._detect_images(
                    [rgb.crop((x, y, x + cw, y + ch)) for x, y in pos],
                    rc,
                    confidence_min=confidence_min,
                    max_regions=max_regions,
                    iou_threshold=iou_threshold,
                )
                for (x, y), boxes in zip(pos, batches, strict=True):
                    res.extend(
                        {
                            "x": (x + b["x"] * cw) / w,
                            "y": (y + b["y"] * ch) / h,
                            "w": b["w"] * cw / w,
                            "h": b["h"] * ch / h,
                            "confidence": b["confidence"],
                        }
                        for b in boxes
                    )
        return [
            {k: round(v, 6) for k, v in b.items()}
            for b in suppress_overlaps(res, max_regions=max_regions, iou_threshold=iou_threshold)
        ]

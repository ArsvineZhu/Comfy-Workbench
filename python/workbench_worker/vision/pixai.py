"""PixAI v1.0 FP16 ONNX tagger with float-plane bilinear letterbox preprocessing."""

from __future__ import annotations

import json
import math
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import cast

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageOps

from .ort import OrtSession, TensorMeta, create_session


@dataclass(frozen=True, slots=True)
class _Category:
    name: str
    start: int
    stop: int
    best_threshold: float


def _threshold(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(float(value)):
        raise ValueError("Tag thresholds must be finite numbers between 0 and 1.")
    out = float(value)
    if not 0.0 <= out <= 1.0:
        raise ValueError("Tag thresholds must be finite numbers between 0 and 1.")
    return out


class TagCatalog:
    def __init__(self, tags: tuple[str, ...], categories: tuple[_Category, ...]) -> None:
        self._tags = tags
        self._categories = categories
        self.num_classes = len(tags)

    @classmethod
    def load(cls, config_path: Path, *, num_classes: int | None = None) -> TagCatalog:
        if num_classes is not None and num_classes <= 0:
            raise ValueError("PixAI numClasses must be a positive integer.")
        data: object = json.loads(config_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Expected a PixAI tag configuration object.")
        config = cast("dict[str, object]", data)
        tags = config.get("tags")
        splits = config.get("tags_split")
        thresholds = config.get("category_best_threshold")
        if not isinstance(tags, list) or not tags:
            raise ValueError("Expected non-empty PixAI tag list.")
        labels = cast("list[object]", tags)
        expected_classes = num_classes if num_classes is not None else len(labels)
        if len(labels) != expected_classes:
            raise ValueError(f"Expected {expected_classes} PixAI tags, found {len(labels)}.")
        if any(not isinstance(label, str) for label in labels):
            raise ValueError("PixAI tags must be strings.")
        if not isinstance(splits, list) or not isinstance(thresholds, dict):
            raise ValueError("Expected PixAI category splits and thresholds.")
        groups = cast("list[object]", splits)
        category_thresholds = cast("dict[str, object]", thresholds)
        categories: list[_Category] = []
        offset = 0
        seen: set[str] = set()
        for group in groups:
            if not isinstance(group, list) or len(cast("list[object]", group)) != 2:
                raise ValueError("Each PixAI category split must contain a name and a count.")
            name, count = cast("list[object]", group)
            if not isinstance(name, str) or name in seen or type(count) is not int or count <= 0:
                raise ValueError("Expected unique PixAI category names and positive tag counts.")
            stop = offset + count
            categories.append(_Category(name, offset, stop, _threshold(category_thresholds.get(name))))
            seen.add(name)
            offset = stop
        if offset != expected_classes or seen != category_thresholds.keys():
            raise ValueError("PixAI category splits and thresholds must match the tag list.")
        return cls(tuple(cast("list[str]", labels)), tuple(categories))

    def select(
        self,
        probabilities: Sequence[float] | NDArray[np.float32] | NDArray[np.float64],
        *,
        raw_threshold: float,
        general_threshold: float,
    ) -> dict[str, dict[str, float]]:
        raw_cut = _threshold(raw_threshold)
        general_cut = _threshold(general_threshold)
        scores = np.asarray(probabilities)
        if scores.shape != (self.num_classes,):
            raise ValueError(f"Expected {self.num_classes} PixAI tag scores.")
        if not np.isfinite(scores).all() or (scores < 0).any() or (scores > 1).any():
            raise ValueError("PixAI tag scores must be finite numbers between 0 and 1.")
        result: dict[str, dict[str, float]] = {}
        for group in self._categories:
            cutoff = general_cut if group.name == "general" else raw_cut
            values = scores[group.start : group.stop]
            indices = np.flatnonzero(values >= cutoff)
            if indices.size:
                ordered = indices[np.argsort(-values[indices], kind="stable")]
                tags: dict[str, float] = {}
                for index in ordered:
                    tags.setdefault(self._tags[group.start + int(index)], round(float(values[index]), 4))
                result[group.name] = tags
        return result


def preprocess_pixai_image(image: Image.Image, *, input_side: int) -> NDArray[np.float32]:
    transposed = ImageOps.exif_transpose(image)
    rgba = (transposed if transposed is not None else image).convert("RGBA")
    rgb = Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba).convert("RGB")
    if min(rgb.width, rgb.height, input_side) <= 0:
        raise ValueError("PixAI image and tensor dimensions must be positive.")
    scale = min(input_side / rgb.width, input_side / rgb.height)
    width = min(input_side, max(1, math.floor(rgb.width * scale)))
    height = min(input_side, max(1, math.floor(rgb.height * scale)))
    left, top = (input_side - width) // 2, (input_side - height) // 2

    if (width, height) == rgb.size:
        pixels = np.asarray(rgb, dtype=np.float32)
    else:
        # Float planes avoid rounding interpolated RGB values back to bytes.
        pixels = np.stack(
            [
                np.asarray(channel.convert("F").resize((width, height), Image.Resampling.BILINEAR), dtype=np.float32)
                for channel in rgb.split()
            ],
            axis=-1,
        )
    normalized = (pixels / 127.5 - 1.0).clip(-1.0, 1.0)
    tensor = np.full((1, 3, input_side, input_side), -1.0, dtype=np.float32)
    tensor[0, :, top : top + height, left : left + width] = normalized.transpose(2, 0, 1)
    return tensor


def _resolve_input_side(metadata: list[TensorMeta], requested_side: int | None) -> int:
    tensor = next((item for item in metadata if item.name == "input"), None)
    if tensor is None or tensor.elem_type != "float" or len(tensor.shape) != 4 or tensor.shape[1] != 3:
        raise ValueError("Unexpected PixAI model tensor 'input'. Expected float32 with shape (batch, 3, H, W).")
    batch, _, h_dim, w_dim = tensor.shape
    if not (isinstance(batch, str) or batch <= 0 or batch == 1):
        raise ValueError(f"Unsupported PixAI input batch dimension: {batch!r}")
    if requested_side is not None:
        if requested_side <= 0:
            raise ValueError("PixAI inputSide must be positive.")
        if isinstance(h_dim, int) and h_dim > 0 and (h_dim != requested_side or w_dim != requested_side):
            raise ValueError(f"PixAI inputSide {requested_side} does not match model shape ({h_dim}, {w_dim}).")
        return requested_side
    if isinstance(h_dim, int) and isinstance(w_dim, int) and h_dim > 0 and h_dim == w_dim:
        return h_dim
    raise ValueError("Parameter 'inputSide' is required when PixAI ONNX spatial dimensions are dynamic.")


def _validate_output_classes(metadata: list[TensorMeta], expected_classes: int) -> None:
    tensor = next((item for item in metadata if item.name == "prediction"), None)
    if tensor is not None and tensor.elem_type == "float" and len(tensor.shape) == 2:
        batch, classes_dim = tensor.shape
        batch_ok = isinstance(batch, str) or batch <= 0 or batch == 1
        classes_ok = isinstance(classes_dim, str) or classes_dim <= 0 or classes_dim == expected_classes
        if batch_ok and classes_ok:
            return
    raise ValueError(
        f"Unexpected PixAI model tensor 'prediction'. Expected float32 with shape (batch, ({expected_classes},))."
    )


class PixaiOnnxTagger:
    def __init__(
        self,
        model_path: Path,
        config_path: Path,
        *,
        input_side: int | None = None,
        num_classes: int | None = None,
        prefer_gpu: bool = True,
        allow_directml: bool = True,
        session: OrtSession | None = None,
    ) -> None:
        self._catalog = TagCatalog.load(config_path, num_classes=num_classes)
        if session is None:
            self._session, self.providers_used = create_session(
                model_path,
                prefer_gpu=prefer_gpu,
                allow_directml=allow_directml,
                enable_mem_pattern=False,
                sequential=True,
                graph_optimization="all",
            )
        else:
            self._session = session
            self.providers_used = session.get_providers()
        self.input_side = _resolve_input_side(self._session.get_inputs(), input_side)
        self.num_classes = self._catalog.num_classes
        _validate_output_classes(self._session.get_outputs(), self.num_classes)
        self._lock = Lock()

    def tag(
        self,
        image: Image.Image,
        *,
        raw_threshold: float,
        general_threshold: float,
    ) -> dict[str, dict[str, float]]:
        tensor = preprocess_pixai_image(image, input_side=self.input_side)
        with self._lock:
            (scores,) = self._session.run(["prediction"], {"input": tensor})
        if scores.shape != (1, self.num_classes):
            raise ValueError(f"Expected PixAI output shape (1, {self.num_classes}).")
        return self._catalog.select(
            scores[0],
            raw_threshold=raw_threshold,
            general_threshold=general_threshold,
        )

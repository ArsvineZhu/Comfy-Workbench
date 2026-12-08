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

_SIZE = 1008
_TAG_COUNT = 30_877


@dataclass(frozen=True, slots=True)
class _Category:
    name: str
    start: int
    stop: int
    threshold: float


def _threshold(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 1:
        raise ValueError("Tag thresholds must be finite numbers between 0 and 1.")
    return float(value)


class TagCatalog:
    def __init__(self, tags: tuple[str, ...], categories: tuple[_Category, ...]) -> None:
        self._tags = tags
        self._categories = categories

    @classmethod
    def load(cls, config_path: Path) -> TagCatalog:
        data: object = json.loads(config_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Expected a PixAI tag configuration object.")
        config = cast(dict[str, object], data)
        tags = config.get("tags")
        splits = config.get("tags_split")
        thresholds = config.get("category_best_threshold")
        if not isinstance(tags, list):
            raise ValueError(f"Expected {_TAG_COUNT} PixAI tags.")
        labels = cast(list[object], tags)
        if len(labels) != _TAG_COUNT:
            raise ValueError(f"Expected {_TAG_COUNT} PixAI tags.")
        if any(not isinstance(label, str) for label in labels):
            raise ValueError("PixAI tags must be strings.")
        if not isinstance(splits, list) or not isinstance(thresholds, dict):
            raise ValueError("Expected PixAI category splits and thresholds.")
        groups = cast(list[object], splits)
        category_thresholds = cast(dict[str, object], thresholds)
        categories: list[_Category] = []
        offset = 0
        seen: set[str] = set()
        for group in groups:
            if not isinstance(group, list) or len(cast(list[object], group)) != 2:
                raise ValueError("Each PixAI category split must contain a name and a count.")
            name, count = cast(list[object], group)
            if not isinstance(name, str) or name in seen or type(count) is not int or count <= 0:
                raise ValueError("Expected unique PixAI category names and positive tag counts.")
            stop = offset + count
            categories.append(_Category(name, offset, stop, _threshold(category_thresholds.get(name))))
            seen.add(name)
            offset = stop
        if offset != _TAG_COUNT or seen != category_thresholds.keys():
            raise ValueError("PixAI category splits and thresholds must match the tag list.")
        return cls(tuple(cast(list[str], labels)), tuple(categories))

    def select(
        self,
        probabilities: Sequence[float] | NDArray[np.float32] | NDArray[np.float64],
        *,
        threshold_override: float | None = None,
    ) -> dict[str, dict[str, float]]:
        scores = np.asarray(probabilities)
        if scores.shape != (_TAG_COUNT,):
            raise ValueError(f"Expected {_TAG_COUNT} PixAI tag scores.")
        if not np.isfinite(scores).all() or (scores < 0).any() or (scores > 1).any():
            raise ValueError("PixAI tag scores must be finite numbers between 0 and 1.")
        override = _threshold(threshold_override) if threshold_override is not None else None
        result: dict[str, dict[str, float]] = {}
        for group in self._categories:
            threshold = group.threshold if override is None else override
            values = scores[group.start : group.stop]
            indices = np.flatnonzero(values >= threshold)
            if indices.size:
                ordered = indices[np.argsort(-values[indices], kind="stable")]
                tags: dict[str, float] = {}
                for index in ordered:
                    tags.setdefault(self._tags[group.start + int(index)], round(float(values[index]), 4))
                result[group.name] = tags
        return result


def preprocess_pixai_image(image: Image.Image, size: int = _SIZE) -> NDArray[np.float32]:
    rgba = ImageOps.exif_transpose(image).convert("RGBA")
    rgb = Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba).convert("RGB")
    if min(rgb.width, rgb.height, size) <= 0:
        raise ValueError("PixAI image and tensor dimensions must be positive.")
    scale = min(size / rgb.width, size / rgb.height)
    width = min(size, max(1, math.floor(rgb.width * scale)))
    height = min(size, max(1, math.floor(rgb.height * scale)))
    left, top = (size - width) // 2, (size - height) // 2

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
    tensor = np.full((1, 3, size, size), -1.0, dtype=np.float32)
    tensor[0, :, top : top + height, left : left + width] = normalized.transpose(2, 0, 1)
    return tensor


def _validate_tensor(metadata: list[TensorMeta], name: str, dimensions: tuple[int, ...]) -> None:
    tensor = next((item for item in metadata if item.name == name), None)
    if tensor is not None and tensor.elem_type == "float" and tensor.shape[1:] == dimensions:
        batch = tensor.shape[0]
        if isinstance(batch, str) or batch <= 0 or batch == 1:
            return
    raise ValueError(f"Unexpected PixAI model tensor {name!r}. Expected float32 with shape (batch, {dimensions}).")


class PixaiOnnxTagger:
    def __init__(
        self,
        model_path: Path,
        config_path: Path,
        *,
        prefer_gpu: bool = True,
        allow_directml: bool = False,
        session: OrtSession | None = None,
    ) -> None:
        self._catalog = TagCatalog.load(config_path)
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
        _validate_tensor(self._session.get_inputs(), "input", (3, _SIZE, _SIZE))
        _validate_tensor(self._session.get_outputs(), "prediction", (_TAG_COUNT,))
        self._lock = Lock()

    def _tag(self, image: Image.Image, threshold: float | None) -> dict[str, dict[str, float]]:
        tensor = preprocess_pixai_image(image)
        with self._lock:
            (scores,) = self._session.run(["prediction"], {"input": tensor})
        if scores.shape != (1, _TAG_COUNT):
            raise ValueError(f"Expected PixAI output shape (1, {_TAG_COUNT}).")
        return self._catalog.select(scores[0], threshold_override=threshold)

    def tag_raw(self, image: Image.Image, raw_threshold: float = 0.10) -> dict[str, dict[str, float]]:
        return self._tag(image, raw_threshold)

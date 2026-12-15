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
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not math.isfinite(out := float(value))
        or not 0.0 <= out <= 1.0
    ):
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
        if not isinstance(data := json.loads(config_path.read_text(encoding="utf-8")), dict):
            raise ValueError("Expected a PixAI tag configuration object.")
        cfg = cast("dict[str, object]", data)
        tags = cfg.get("tags")
        splits = cfg.get("tags_split")
        thresholds = cfg.get("category_best_threshold")
        if not isinstance(tags, list) or not tags:
            raise ValueError("Expected non-empty PixAI tag list.")
        labels = cast("list[object]", tags)
        exp = num_classes if num_classes is not None else len(labels)
        if len(labels) != exp:
            raise ValueError(f"Expected {exp} PixAI tags, found {len(labels)}.")
        if any(not isinstance(lb, str) for lb in labels):
            raise ValueError("PixAI tags must be strings.")
        if not isinstance(splits, list) or not isinstance(thresholds, dict):
            raise ValueError("Expected PixAI category splits and thresholds.")
        cat_th = cast("dict[str, object]", thresholds)
        cats = list[_Category]()
        off = 0
        seen = set[str]()
        for grp in cast("list[object]", splits):
            if not isinstance(grp, list) or len(pair := cast("list[object]", grp)) != 2:
                raise ValueError("Each PixAI category split must contain a name and a count.")
            name = pair[0]
            cnt = pair[1]
            if not isinstance(name, str) or name in seen or type(cnt) is not int or cnt <= 0:
                raise ValueError("Expected unique PixAI category names and positive tag counts.")
            cats.append(_Category(name, off, off + cnt, _threshold(cat_th.get(name))))
            seen.add(name)
            off += cnt
        if off != exp or seen != cat_th.keys():
            raise ValueError("PixAI category splits and thresholds must match the tag list.")
        return cls(tuple(cast("list[str]", labels)), tuple(cats))

    def select(
        self,
        probabilities: Sequence[float] | NDArray[np.float32] | NDArray[np.float64],
        *,
        raw_threshold: float,
        general_threshold: float,
    ) -> dict[str, dict[str, float]]:
        raw_c = _threshold(raw_threshold)
        gen_c = _threshold(general_threshold)
        scores = np.asarray(probabilities)
        if scores.shape != (self.num_classes,):
            raise ValueError(f"Expected {self.num_classes} PixAI tag scores.")
        if not np.isfinite(scores).all() or (scores < 0).any() or (scores > 1).any():
            raise ValueError("PixAI tag scores must be finite numbers between 0 and 1.")
        result: dict[str, dict[str, float]] = {}
        for grp in self._categories:
            vals = scores[grp.start : grp.stop]
            cutoff = min(raw_c, gen_c) if grp.name == "general" else raw_c
            if (idx := np.flatnonzero(vals >= cutoff)).size:
                tags: dict[str, float] = {}
                for i in idx[np.argsort(-vals[idx], kind="stable")]:
                    tags.setdefault(self._tags[grp.start + int(i)], round(float(vals[i]), 4))
                result[grp.name] = tags
        return result


def preprocess_pixai_image(image: Image.Image, *, input_side: int) -> NDArray[np.float32]:
    rgba = (ImageOps.exif_transpose(image) or image).convert("RGBA")
    rgb = Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba).convert("RGB")
    if min(rgb.width, rgb.height, input_side) <= 0:
        raise ValueError("PixAI image and tensor dimensions must be positive.")
    sc = min(input_side / rgb.width, input_side / rgb.height)
    w = min(input_side, max(1, math.floor(rgb.width * sc)))
    h = min(input_side, max(1, math.floor(rgb.height * sc)))
    left = (input_side - w) // 2
    top = (input_side - h) // 2
    if (w, h) == rgb.size:
        px = np.asarray(rgb, dtype=np.float32)
    else:
        px = np.stack(
            [np.asarray(ch.convert("F").resize((w, h), Image.Resampling.BILINEAR), np.float32) for ch in rgb.split()],
            axis=-1,
        )
    tensor = np.full((1, 3, input_side, input_side), -1.0, dtype=np.float32)
    tensor[0, :, top : top + h, left : left + w] = (px / 127.5 - 1.0).clip(-1.0, 1.0).transpose(2, 0, 1)
    return tensor


def _resolve_input_side(metadata: list[TensorMeta], requested_side: int | None) -> int:
    t = next((it for it in metadata if it.name == "input"), None)
    if t is None or t.elem_type != "float" or len(t.shape) != 4 or t.shape[1] != 3:
        raise ValueError("Unexpected PixAI model tensor 'input'. Expected float32 with shape (batch, 3, H, W).")
    batch, _, hd, wd = t.shape
    if not (isinstance(batch, str) or batch <= 0 or batch == 1):
        raise ValueError(f"Unsupported PixAI input batch dimension: {batch!r}")
    if requested_side is not None:
        if requested_side <= 0:
            raise ValueError("PixAI inputSide must be positive.")
        if isinstance(hd, int) and hd > 0 and (hd != requested_side or wd != requested_side):
            raise ValueError(f"PixAI inputSide {requested_side} does not match model shape ({hd}, {wd}).")
        return requested_side
    if isinstance(hd, int) and isinstance(wd, int) and hd > 0 and hd == wd:
        return hd
    raise ValueError("Parameter 'inputSide' is required when PixAI ONNX spatial dimensions are dynamic.")


def _validate_output_classes(metadata: list[TensorMeta], expected_classes: int) -> None:
    t = next((it for it in metadata if it.name == "prediction"), None)
    if t is not None and t.elem_type == "float" and len(t.shape) == 2:
        b, c = t.shape
        if (isinstance(b, str) or b <= 0 or b == 1) and (isinstance(c, str) or c <= 0 or c == expected_classes):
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
        self._lock = Lock()
        _validate_output_classes(self._session.get_outputs(), self.num_classes)

    def tag(self, image: Image.Image, *, raw_threshold: float, general_threshold: float) -> dict[str, dict[str, float]]:
        tensor = preprocess_pixai_image(image, input_side=self.input_side)
        with self._lock:
            (scores,) = self._session.run(["prediction"], {"input": tensor})
        if scores.shape != (1, self.num_classes):
            raise ValueError(f"Expected PixAI output shape (1, {self.num_classes}).")
        return self._catalog.select(scores[0], raw_threshold=raw_threshold, general_threshold=general_threshold)

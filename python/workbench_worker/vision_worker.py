from __future__ import annotations

import contextlib
import importlib
import threading
from collections.abc import Callable
from pathlib import Path
from typing import IO

from PIL import Image

from .rpc import (
    INVALID_PARAMS,
    JsonDict,
    JsonRpcServer,
    RequestContext,
    WorkerRpcError,
    optional_bool,
    optional_float_none,
    optional_int_none,
    optional_str,
    require_float,
    require_int,
    require_str,
)
from .vision.oklab import analyze_image
from .vision.pixai import PixaiOnnxTagger
from .vision.u2net import SubjectMask, U2NetExtractor
from .vision.watermark import WatermarkDetector

TaggerFactory = Callable[[Path, Path, int | None, int | None, bool, bool], PixaiOnnxTagger]
U2NetFactory = Callable[[Path], U2NetExtractor]
WatermarkFactory = Callable[[Path, bool, bool], WatermarkDetector]


def _default_tagger(mp: Path, cp: Path, side: int | None, nc: int | None, gpu: bool, dml: bool) -> PixaiOnnxTagger:
    return PixaiOnnxTagger(mp, cp, input_side=side, num_classes=nc, prefer_gpu=gpu, allow_directml=dml)


def _default_watermark(mp: Path, gpu: bool, dml: bool) -> WatermarkDetector:
    return WatermarkDetector(mp, prefer_gpu=gpu, allow_directml=dml)


class VisionSessionPool:
    def __init__(
        self,
        *,
        tagger_factory: TaggerFactory | None = None,
        u2net_factory: U2NetFactory | None = None,
        watermark_factory: WatermarkFactory | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._tagger_factory: TaggerFactory = tagger_factory or _default_tagger
        self._u2net_factory: U2NetFactory = u2net_factory or U2NetExtractor
        self._watermark_factory: WatermarkFactory = watermark_factory or _default_watermark
        self._tagger: PixaiOnnxTagger | None = None
        self._tagger_key: tuple[Path, Path, int | None, int | None, bool, bool] | None = None
        self._u2net: U2NetExtractor | None = None
        self._u2net_key: Path | None = None
        self._watermark: WatermarkDetector | None = None
        self._watermark_key: tuple[Path, bool, bool] | None = None

    def get_tagger(
        self,
        model_path: Path,
        config_path: Path,
        *,
        input_side: int | None,
        num_classes: int | None,
        prefer_gpu: bool,
        allow_directml: bool,
    ) -> PixaiOnnxTagger:
        key = (model_path.resolve(), config_path.resolve(), input_side, num_classes, prefer_gpu, allow_directml)
        with self._lock:
            if self._tagger is None or self._tagger_key != key:
                self._tagger = self._tagger_factory(key[0], key[1], input_side, num_classes, prefer_gpu, allow_directml)
                self._tagger_key = key
            return self._tagger

    def get_u2net(self, model_path: Path) -> U2NetExtractor:
        key = model_path.resolve()
        with self._lock:
            if self._u2net is None or self._u2net_key != key:
                self._u2net, self._u2net_key = self._u2net_factory(key), key
            return self._u2net

    def get_watermark(self, model_path: Path, *, prefer_gpu: bool, allow_directml: bool) -> WatermarkDetector:
        key = (model_path.resolve(), prefer_gpu, allow_directml)
        with self._lock:
            if self._watermark is None or self._watermark_key != key:
                self._watermark, self._watermark_key = self._watermark_factory(key[0], prefer_gpu, allow_directml), key
            return self._watermark

    def unload(self, model_kind: str = "all") -> list[str]:
        if model_kind not in {"all", "pixai", "u2net", "watermark"}:
            msg = f"Unsupported modelKind '{model_kind}'. Expected 'all', 'pixai', 'u2net', or 'watermark'."
            raise WorkerRpcError(msg, error_code="INVALID_INPUT", code=INVALID_PARAMS)
        unloaded: list[str] = []
        with self._lock:
            if model_kind in {"all", "pixai"} and self._tagger is not None:
                self._tagger = self._tagger_key = None
                unloaded.append("pixai")
            if model_kind in {"all", "u2net"} and self._u2net is not None:
                self._u2net = self._u2net_key = None
                unloaded.append("u2net")
            if model_kind in {"all", "watermark"} and self._watermark is not None:
                self._watermark = self._watermark_key = None
                unloaded.append("watermark")
        return unloaded


def _existing_file(raw: str, label: str) -> Path:
    if not (path := Path(raw)).is_file():
        raise WorkerRpcError(f"{label} not found: {path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return path


def build_vision_server(
    *, pool: VisionSessionPool | None = None, stdin: IO[bytes] | None = None, stdout: IO[bytes] | None = None
) -> JsonRpcServer:
    sessions = pool if pool is not None else VisionSessionPool()

    def _shutdown() -> None:
        _ = sessions.unload("all")

    server = JsonRpcServer(stdin=stdin, stdout=stdout, on_shutdown=_shutdown)

    def handle_tag(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        model_path = _existing_file(require_str(params, "modelPath"), "PixAI model")
        config_path = _existing_file(require_str(params, "configPath"), "PixAI config")
        raw_t = require_float(params, "rawThreshold", min_value=0.0, max_value=1.0)
        gen_t = require_float(params, "generalThreshold", min_value=0.0, max_value=1.0)
        side, nc = (
            optional_int_none(params, "inputSide", min_value=1),
            optional_int_none(params, "numClasses", min_value=1),
        )
        gpu, dml = optional_bool(params, "preferGpu", True), optional_bool(params, "allowDirectml", True)
        ctx.check_cancelled()
        tagger = sessions.get_tagger(
            model_path, config_path, input_side=side, num_classes=nc, prefer_gpu=gpu, allow_directml=dml
        )
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            return {
                "categories": tagger.tag(image, raw_threshold=raw_t, general_threshold=gen_t),
                "providersUsed": list(tagger.providers_used),
            }

    def handle_subject_mask(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        model_path = _existing_file(require_str(params, "modelPath"), "U2Net model")
        out_path, side = (
            Path(require_str(params, "outputMaskPath")),
            optional_int_none(params, "inputSide", min_value=1),
        )
        ctx.check_cancelled()
        extractor = sessions.get_u2net(model_path)
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            mask = extractor.extract(image, input_side=side)
        ctx.check_cancelled()
        mask.write_png_atomic(out_path)
        return {"outputMaskPath": str(out_path), "width": mask.width, "height": mask.height}

    def handle_detect_watermarks(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        model_path = _existing_file(require_str(params, "modelPath"), "Watermark model")
        conf_min = require_float(params, "confidenceMin", min_value=0.0, max_value=1.0)
        max_reg = require_int(params, "maxRegions", min_value=1)
        full_s, crop_s = (
            optional_int_none(params, "fullSide", min_value=1),
            optional_int_none(params, "cropSide", min_value=1),
        )
        nms = optional_float_none(params, "nmsIou", min_value=0.0, max_value=1.0)
        if nms is None:
            nms = optional_float_none(params, "iouThreshold", min_value=0.0, max_value=1.0)
        gpu, dml = optional_bool(params, "preferGpu", True), optional_bool(params, "allowDirectml", True)
        ctx.check_cancelled()
        detector = sessions.get_watermark(model_path, prefer_gpu=gpu, allow_directml=dml)
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            boxes = detector.detect(
                image,
                confidence_min=conf_min,
                max_regions=max_reg,
                full_side=full_s,
                crop_side=crop_s,
                iou_threshold=0.45 if nms is None else nms,
            )
        return {"boxes": boxes, "providersUsed": list(detector.providers)}

    def handle_oklab(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        mask_raw = optional_str(params, "maskPath")
        threshold = require_float(params, "threshold", min_value=0.0, max_value=1.0)
        color_count = require_int(params, "colorCount", min_value=1, max_value=32)
        mask = (
            SubjectMask.from_png_bytes(_existing_file(mask_raw, "Subject mask").read_bytes())
            if mask_raw is not None
            else None
        )
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            a = analyze_image(image, mask=mask, threshold=threshold, color_count=color_count)
        swatches = [
            {"hex": e.color.hex, "r": e.color.r, "g": e.color.g, "b": e.color.b, "fraction": e.fraction}
            for e in a.palette
        ]
        return {
            "isSubject": a.is_subject,
            "coverage": a.coverage,
            "width": a.width,
            "height": a.height,
            "averageHex": a.average.hex,
            "selectedAverageHex": a.selected_average.hex,
            "swatches": swatches,
        }

    server.register("vision.tag", handle_tag)
    server.register("vision.subject_mask", handle_subject_mask)
    server.register("vision.detect_watermarks", handle_detect_watermarks)
    server.register("vision.oklab", handle_oklab)
    server.register(
        "vision.unload", lambda params, _ctx: {"unloaded": sessions.unload(optional_str(params, "modelKind") or "all")}
    )
    return server


def main() -> int:
    with contextlib.suppress(ImportError, OSError):
        importlib.import_module("onnxruntime")
    return build_vision_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

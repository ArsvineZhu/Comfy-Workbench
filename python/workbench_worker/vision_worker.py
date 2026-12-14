"""Warm resident NDJSON JSON-RPC 2.0 vision worker (PixAI, U2Net, YOLO11 watermark, Oklab)."""

from __future__ import annotations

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


def _default_tagger(
    model_path: Path,
    config_path: Path,
    input_side: int | None,
    num_classes: int | None,
    prefer_gpu: bool,
    allow_dml: bool,
) -> PixaiOnnxTagger:
    return PixaiOnnxTagger(
        model_path,
        config_path,
        input_side=input_side,
        num_classes=num_classes,
        prefer_gpu=prefer_gpu,
        allow_directml=allow_dml,
    )


def _default_u2net(model_path: Path) -> U2NetExtractor:
    return U2NetExtractor(model_path)


def _default_watermark(model_path: Path, prefer_gpu: bool, allow_dml: bool) -> WatermarkDetector:
    return WatermarkDetector(model_path, prefer_gpu=prefer_gpu, allow_directml=allow_dml)


class VisionSessionPool:
    """Thread-safe warm cache for ONNX Runtime vision sessions with explicit unload support."""

    def __init__(
        self,
        *,
        tagger_factory: TaggerFactory | None = None,
        u2net_factory: U2NetFactory | None = None,
        watermark_factory: WatermarkFactory | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._tagger_factory: TaggerFactory = tagger_factory or _default_tagger
        self._u2net_factory: U2NetFactory = u2net_factory or _default_u2net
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
                self._u2net = self._u2net_factory(key)
                self._u2net_key = key
            return self._u2net

    def get_watermark(self, model_path: Path, *, prefer_gpu: bool, allow_directml: bool) -> WatermarkDetector:
        key = (model_path.resolve(), prefer_gpu, allow_directml)
        with self._lock:
            if self._watermark is None or self._watermark_key != key:
                self._watermark = self._watermark_factory(key[0], prefer_gpu, allow_directml)
                self._watermark_key = key
            return self._watermark

    def unload(self, model_kind: str = "all") -> list[str]:
        if model_kind not in {"all", "pixai", "u2net", "watermark"}:
            raise WorkerRpcError(
                f"Unsupported modelKind '{model_kind}'. Expected 'all', 'pixai', 'u2net', or 'watermark'.",
                error_code="INVALID_INPUT",
                code=INVALID_PARAMS,
            )
        unloaded: list[str] = []
        with self._lock:
            if model_kind in {"all", "pixai"} and self._tagger is not None:
                self._tagger = None
                self._tagger_key = None
                unloaded.append("pixai")
            if model_kind in {"all", "u2net"} and self._u2net is not None:
                self._u2net = None
                self._u2net_key = None
                unloaded.append("u2net")
            if model_kind in {"all", "watermark"} and self._watermark is not None:
                self._watermark = None
                self._watermark_key = None
                unloaded.append("watermark")
        return unloaded


def _existing_file(raw: str, label: str) -> Path:
    path = Path(raw)
    if not path.is_file():
        raise WorkerRpcError(f"{label} not found: {path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return path


def build_vision_server(
    *,
    pool: VisionSessionPool | None = None,
    stdin: IO[bytes] | None = None,
    stdout: IO[bytes] | None = None,
) -> JsonRpcServer:
    sessions = pool if pool is not None else VisionSessionPool()

    def _shutdown() -> None:
        sessions.unload("all")

    server = JsonRpcServer(stdin=stdin, stdout=stdout, on_shutdown=_shutdown)

    def handle_tag(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        model_path = _existing_file(require_str(params, "modelPath"), "PixAI model")
        config_path = _existing_file(require_str(params, "configPath"), "PixAI config")
        raw_threshold = require_float(params, "rawThreshold", min_value=0.0, max_value=1.0)
        general_threshold = require_float(params, "generalThreshold", min_value=0.0, max_value=1.0)
        input_side = optional_int_none(params, "inputSide", min_value=1)
        num_classes = optional_int_none(params, "numClasses", min_value=1)
        prefer_gpu = optional_bool(params, "preferGpu", True)
        allow_directml = optional_bool(params, "allowDirectml", True)
        ctx.check_cancelled()
        tagger = sessions.get_tagger(
            model_path,
            config_path,
            input_side=input_side,
            num_classes=num_classes,
            prefer_gpu=prefer_gpu,
            allow_directml=allow_directml,
        )
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            categories = tagger.tag(image, raw_threshold=raw_threshold, general_threshold=general_threshold)
        return {"categories": categories, "providersUsed": list(tagger.providers_used)}

    def handle_subject_mask(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        model_path = _existing_file(require_str(params, "modelPath"), "U2Net model")
        output_mask_path = Path(require_str(params, "outputMaskPath"))
        input_side = optional_int_none(params, "inputSide", min_value=1)
        ctx.check_cancelled()
        extractor = sessions.get_u2net(model_path)
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            mask = extractor.extract(image, input_side=input_side)
        ctx.check_cancelled()
        mask.write_png_atomic(output_mask_path)
        return {"outputMaskPath": str(output_mask_path), "width": mask.width, "height": mask.height}

    def handle_detect_watermarks(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        model_path = _existing_file(require_str(params, "modelPath"), "Watermark model")
        confidence_min = require_float(params, "confidenceMin", min_value=0.0, max_value=1.0)
        max_regions = require_int(params, "maxRegions", min_value=1)
        full_side = optional_int_none(params, "fullSide", min_value=1)
        crop_side = optional_int_none(params, "cropSide", min_value=1)
        nms_iou = optional_float_none(params, "nmsIou", min_value=0.0, max_value=1.0)
        if nms_iou is None:
            nms_iou = optional_float_none(params, "iouThreshold", min_value=0.0, max_value=1.0)
        iou_threshold = 0.45 if nms_iou is None else nms_iou
        prefer_gpu = optional_bool(params, "preferGpu", True)
        allow_directml = optional_bool(params, "allowDirectml", True)
        ctx.check_cancelled()
        detector = sessions.get_watermark(model_path, prefer_gpu=prefer_gpu, allow_directml=allow_directml)
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            boxes = detector.detect(
                image,
                confidence_min=confidence_min,
                max_regions=max_regions,
                full_side=full_side,
                crop_side=crop_side,
                iou_threshold=iou_threshold,
            )
        return {"boxes": boxes, "providersUsed": list(detector.providers)}

    def handle_oklab(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        mask_raw = optional_str(params, "maskPath")
        threshold = require_float(params, "threshold", min_value=0.0, max_value=1.0)
        color_count = require_int(params, "colorCount", min_value=1, max_value=32)
        mask: SubjectMask | None = None
        if mask_raw is not None:
            mask_file = _existing_file(mask_raw, "Subject mask")
            mask = SubjectMask.from_png_bytes(mask_file.read_bytes())
        ctx.check_cancelled()
        with Image.open(image_path) as image:
            analysis = analyze_image(image, mask=mask, threshold=threshold, color_count=color_count)
        return {
            "isSubject": analysis.is_subject,
            "coverage": analysis.coverage,
            "width": analysis.width,
            "height": analysis.height,
            "averageHex": analysis.average.hex,
            "selectedAverageHex": analysis.selected_average.hex,
            "swatches": [
                {
                    "hex": entry.color.hex,
                    "r": entry.color.r,
                    "g": entry.color.g,
                    "b": entry.color.b,
                    "fraction": entry.fraction,
                }
                for entry in analysis.palette
            ],
        }

    def handle_unload(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        model_kind = optional_str(params, "modelKind") or "all"
        return {"unloaded": sessions.unload(model_kind)}

    server.register("vision.tag", handle_tag)
    server.register("vision.subject_mask", handle_subject_mask)
    server.register("vision.detect_watermarks", handle_detect_watermarks)
    server.register("vision.oklab", handle_oklab)
    server.register("vision.unload", handle_unload)
    return server


def _preload_native_libs() -> None:
    """Import ONNX Runtime on the main thread before RPC worker threads run."""
    import contextlib
    import importlib

    with contextlib.suppress(ImportError, OSError):
        importlib.import_module("onnxruntime")


def main() -> int:
    _preload_native_libs()
    return build_vision_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

from __future__ import annotations

import contextlib
import importlib
import threading
from collections.abc import Callable, Generator
from pathlib import Path
from typing import IO, cast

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


class _ModelSlot:
    def __init__(self) -> None:
        self._cond = threading.Condition(threading.Lock())
        self._instance: object = None
        self._key: object = None
        self._active = 0
        self._loading = False

    def _acquire_instance(self, key: object, loader: Callable[[], object], *, add_ref: bool) -> object:
        while True:
            with self._cond:
                while self._loading:
                    self._cond.wait()
                if self._instance is not None and self._key == key:
                    if add_ref:
                        self._active += 1
                    return self._instance
                if self._active > 0:
                    self._cond.wait()
                    continue
                self._loading = True
            try:
                loaded = loader()
            except BaseException:
                with self._cond:
                    self._loading = False
                    self._cond.notify_all()
                raise
            with self._cond:
                self._instance = loaded
                self._key = key
                self._loading = False
                if add_ref:
                    self._active += 1
                self._cond.notify_all()
                return loaded

    @contextlib.contextmanager
    def lease(self, key: object, loader: Callable[[], object]) -> Generator[object, None, None]:
        inst = self._acquire_instance(key, loader, add_ref=True)
        try:
            yield inst
        finally:
            with self._cond:
                self._active = max(0, self._active - 1)
                if self._active == 0:
                    self._cond.notify_all()

    def get(self, key: object, loader: Callable[[], object]) -> object:
        return self._acquire_instance(key, loader, add_ref=False)

    def unload(self) -> bool:
        with self._cond:
            while self._loading or self._active > 0:
                self._cond.wait()
            if self._instance is None:
                return False
            self._instance = None
            self._key = None
            self._cond.notify_all()
            return True


class VisionSessionPool:
    def __init__(
        self,
        *,
        tagger_factory: TaggerFactory | None = None,
        u2net_factory: U2NetFactory | None = None,
        watermark_factory: WatermarkFactory | None = None,
    ) -> None:
        self._tagger_factory: TaggerFactory = tagger_factory or _default_tagger
        self._u2net_factory: U2NetFactory = u2net_factory or U2NetExtractor
        self._watermark_factory: WatermarkFactory = watermark_factory or _default_watermark
        self._tagger_slot = _ModelSlot()
        self._u2net_slot = _ModelSlot()
        self._watermark_slot = _ModelSlot()

    @contextlib.contextmanager
    def use_tagger(
        self,
        model_path: Path,
        config_path: Path,
        *,
        input_side: int | None,
        num_classes: int | None,
        prefer_gpu: bool,
        allow_directml: bool,
    ) -> Generator[PixaiOnnxTagger, None, None]:
        key = (model_path.resolve(), config_path.resolve(), input_side, num_classes, prefer_gpu, allow_directml)
        with self._tagger_slot.lease(
            key, lambda: self._tagger_factory(key[0], key[1], input_side, num_classes, prefer_gpu, allow_directml)
        ) as inst:
            yield cast("PixaiOnnxTagger", inst)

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
        return cast(
            "PixaiOnnxTagger",
            self._tagger_slot.get(
                key, lambda: self._tagger_factory(key[0], key[1], input_side, num_classes, prefer_gpu, allow_directml)
            ),
        )

    @contextlib.contextmanager
    def use_u2net(self, model_path: Path) -> Generator[U2NetExtractor, None, None]:
        key = model_path.resolve()
        with self._u2net_slot.lease(key, lambda: self._u2net_factory(key)) as inst:
            yield cast("U2NetExtractor", inst)

    def get_u2net(self, model_path: Path) -> U2NetExtractor:
        key = model_path.resolve()
        return cast("U2NetExtractor", self._u2net_slot.get(key, lambda: self._u2net_factory(key)))

    @contextlib.contextmanager
    def use_watermark(
        self, model_path: Path, *, prefer_gpu: bool, allow_directml: bool
    ) -> Generator[WatermarkDetector, None, None]:
        key = (model_path.resolve(), prefer_gpu, allow_directml)
        with self._watermark_slot.lease(
            key, lambda: self._watermark_factory(key[0], prefer_gpu, allow_directml)
        ) as inst:
            yield cast("WatermarkDetector", inst)

    def get_watermark(self, model_path: Path, *, prefer_gpu: bool, allow_directml: bool) -> WatermarkDetector:
        key = (model_path.resolve(), prefer_gpu, allow_directml)
        return cast(
            "WatermarkDetector",
            self._watermark_slot.get(key, lambda: self._watermark_factory(key[0], prefer_gpu, allow_directml)),
        )

    def unload(self, model_kind: str = "all") -> list[str]:
        if model_kind not in {"all", "pixai", "u2net", "watermark"}:
            msg = f"Unsupported modelKind '{model_kind}'. Expected 'all', 'pixai', 'u2net', or 'watermark'."
            raise WorkerRpcError(msg, error_code="INVALID_INPUT", code=INVALID_PARAMS)
        unloaded: list[str] = []
        if model_kind in {"all", "pixai"} and self._tagger_slot.unload():
            unloaded.append("pixai")
        if model_kind in {"all", "u2net"} and self._u2net_slot.unload():
            unloaded.append("u2net")
        if model_kind in {"all", "watermark"} and self._watermark_slot.unload():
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
        side = optional_int_none(params, "inputSide", min_value=1)
        nc = optional_int_none(params, "numClasses", min_value=1)
        gpu = optional_bool(params, "preferGpu", True)
        dml = optional_bool(params, "allowDirectml", True)
        ctx.check_cancelled()
        with sessions.use_tagger(
            model_path, config_path, input_side=side, num_classes=nc, prefer_gpu=gpu, allow_directml=dml
        ) as tagger:
            ctx.check_cancelled()
            with Image.open(image_path) as image:
                return {
                    "categories": tagger.tag(image, raw_threshold=raw_t, general_threshold=gen_t),
                    "providersUsed": list(tagger.providers_used),
                }

    def handle_subject_mask(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        model_path = _existing_file(require_str(params, "modelPath"), "U2Net model")
        out_path = Path(require_str(params, "outputMaskPath"))
        side = optional_int_none(params, "inputSide", min_value=1)
        ctx.check_cancelled()
        with sessions.use_u2net(model_path) as extractor:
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
        full_s = optional_int_none(params, "fullSide", min_value=1)
        crop_s = optional_int_none(params, "cropSide", min_value=1)
        nms = optional_float_none(params, "nmsIou", min_value=0.0, max_value=1.0)
        if nms is None:
            nms = optional_float_none(params, "iouThreshold", min_value=0.0, max_value=1.0)
        gpu = optional_bool(params, "preferGpu", True)
        dml = optional_bool(params, "allowDirectml", True)
        ctx.check_cancelled()
        with sessions.use_watermark(model_path, prefer_gpu=gpu, allow_directml=dml) as detector:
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
            providers_used = list(detector.providers)
        return {"boxes": boxes, "providersUsed": providers_used}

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

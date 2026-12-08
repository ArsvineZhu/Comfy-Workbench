"""Simulated Vision JSON-RPC worker supporting tagging, masks, watermarks, Oklab, and crash injection."""

from __future__ import annotations

import os
import sys
from io import BytesIO
from pathlib import Path
from typing import IO

from PIL import Image, ImageDraw

from . import sim_state
from .rpc import (
    INVALID_PARAMS,
    JsonDict,
    JsonRpcServer,
    RequestContext,
    WorkerRpcError,
    optional_float,
    optional_int,
    optional_str,
    require_str,
)
from .vision.oklab import analyze_image
from .vision.u2net import SubjectMask


def _existing_file(raw: str, label: str) -> Path:
    path = Path(raw)
    if not path.is_file():
        raise WorkerRpcError(f"{label} not found: {path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return path


def _maybe_inject_crash() -> None:
    state = sim_state.load_state()
    should_crash = sim_state.consume_bool_flag("crashVisionOnce") or bool(state.get("crashVisionAlways", False))
    if should_crash:
        msg = sim_state.as_str(state.get("crashVisionStderr"), "simulated onnxruntime fatal crash")
        sys.stderr.write(f"{msg}\n")
        sys.stderr.flush()
        os._exit(2)


def _is_nsfw(image_path: Path) -> bool:
    state = sim_state.load_state()
    if state.get("visionForceNsfw"):
        return True
    try:
        with Image.open(image_path) as img:
            return str(img.info.get("e2e_nsfw", "")).strip() == "1"
    except OSError:
        return False


def build_vision_server(
    *,
    stdin: IO[bytes] | None = None,
    stdout: IO[bytes] | None = None,
) -> JsonRpcServer:
    server = JsonRpcServer(stdin=stdin, stdout=stdout)

    def handle_tag(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        _ = _existing_file(require_str(params, "modelPath"), "PixAI model")
        _ = _existing_file(require_str(params, "configPath"), "PixAI config")
        ctx.check_cancelled()
        _maybe_inject_crash()
        categories = (
            {
                "rating": {"explicit": 0.96},
                "general": {"nsfw": 0.94, "1girl": 0.92, "blue_hair": 0.85},
                "character": {"test_char": 0.89},
            }
            if _is_nsfw(image_path)
            else {
                "rating": {"general": 0.96},
                "general": {"1girl": 0.95, "solo": 0.91, "blue_hair": 0.84},
                "character": {"test_char": 0.88},
            }
        )
        return {"categories": categories, "providersUsed": ["CPUExecutionProvider"]}

    def handle_subject_mask(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        _ = _existing_file(require_str(params, "modelPath"), "U2Net model")
        output_mask_path = Path(require_str(params, "outputMaskPath"))
        ctx.check_cancelled()
        with Image.open(image_path) as img:
            width, height = img.size
        mask_img = Image.new("L", (width, height), 0)
        draw = ImageDraw.Draw(mask_img)
        draw.rectangle(
            [width // 4, height // 4, max(width // 4 + 1, (3 * width) // 4), max(height // 4 + 1, (3 * height) // 4)],
            fill=255,
        )
        buf = BytesIO()
        mask_img.save(buf, format="PNG")
        SubjectMask.from_png_bytes(buf.getvalue()).write_png_atomic(output_mask_path)
        return {"outputMaskPath": str(output_mask_path), "width": width, "height": height}

    def handle_detect_watermarks(params: JsonDict, ctx: RequestContext) -> JsonDict:
        _ = _existing_file(require_str(params, "imagePath"), "Image")
        _ = _existing_file(require_str(params, "modelPath"), "Watermark model")
        threshold = optional_float(params, "threshold", 0.25)
        ctx.check_cancelled()
        boxes = [{"x": 0.05, "y": 0.80, "w": 0.25, "h": 0.15, "confidence": 0.92}] if threshold <= 0.95 else []
        return {"boxes": boxes, "providersUsed": ["CPUExecutionProvider"]}

    def handle_oklab(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        mask_raw = optional_str(params, "maskPath")
        threshold = optional_float(params, "threshold", 0.5)
        color_count = optional_int(params, "colorCount", 5)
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
        if model_kind not in {"all", "pixai", "u2net", "watermark"}:
            raise WorkerRpcError(
                f"Unsupported modelKind '{model_kind}'. Expected 'all', 'pixai', 'u2net', or 'watermark'.",
                error_code="INVALID_INPUT",
                code=INVALID_PARAMS,
            )
        return {"unloaded": ["pixai", "u2net", "watermark"] if model_kind == "all" else [model_kind]}

    server.register("vision.tag", handle_tag)
    server.register("vision.subject_mask", handle_subject_mask)
    server.register("vision.detect_watermarks", handle_detect_watermarks)
    server.register("vision.oklab", handle_oklab)
    server.register("vision.unload", handle_unload)
    return server


def main() -> int:
    return build_vision_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

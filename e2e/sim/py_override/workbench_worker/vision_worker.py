"""Simulated Vision JSON-RPC worker supporting tagging, masks, watermarks, Oklab, and crash injection."""

from __future__ import annotations

import os
import sys
from io import BytesIO
from pathlib import Path
from typing import IO

from PIL import Image, ImageDraw, UnidentifiedImageError

from workbench_worker.rpc import (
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
from workbench_worker.vision.oklab import analyze_image
from workbench_worker.vision.u2net import SubjectMask

from . import sim_state

_WATERMARK_CANDIDATES: list[dict[str, float]] = [
    {"x": 0.05, "y": 0.80, "w": 0.25, "h": 0.15, "confidence": 0.92},
    {"x": 0.72, "y": 0.84, "w": 0.22, "h": 0.12, "confidence": 0.68},
    {"x": 0.04, "y": 0.04, "w": 0.18, "h": 0.10, "confidence": 0.41},
]


def _existing_file(raw: str, label: str) -> Path:
    path = Path(raw)
    if not path.is_file():
        raise WorkerRpcError(f"{label} not found: {path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return path


def _open_decoded_image(image_path: Path) -> tuple[Image.Image, dict[str, str]]:
    try:
        img = Image.open(image_path)
        img.load()
    except (OSError, UnidentifiedImageError, ValueError) as exc:
        raise WorkerRpcError(
            f"Failed to decode image {image_path}: {exc}",
            error_code="INVALID_INPUT",
            code=INVALID_PARAMS,
        ) from exc
    meta = {str(k): str(v) for k, v in img.info.items()}
    return img, meta


def _maybe_inject_crash(method: str) -> None:
    state = sim_state.load_state()
    inject_target = sim_state.as_str(state.get("injectCrashMethod"), "").strip()
    crash_always = bool(state.get("crashVisionAlways", False))
    crash_once = bool(state.get("crashVisionOnce", False))

    should_crash = False
    if inject_target:
        matches = inject_target in {"all", method, f"vision.{method}"}
        if matches:
            if crash_always:
                should_crash = True
            elif crash_once:
                should_crash = sim_state.consume_bool_flag("crashVisionOnce")
            else:
                # One-shot method-targeted crash when injectCrashMethod is set directly.
                def _clear(s: dict[str, object]) -> None:
                    if sim_state.as_str(s.get("injectCrashMethod"), "").strip() == inject_target:
                        s["injectCrashMethod"] = None

                sim_state.mutate_state(_clear)
                should_crash = True
    elif method == "tag":
        should_crash = sim_state.consume_bool_flag("crashVisionOnce") or crash_always

    if should_crash:
        msg = sim_state.as_str(state.get("crashVisionStderr"), "simulated onnxruntime fatal crash")
        sys.stderr.write(f"{msg}\n")
        sys.stderr.flush()
        os._exit(2)


def _parse_extra_tags(raw: str | None) -> dict[str, float]:
    if not raw:
        return {}
    parsed: dict[str, float] = {}
    for entry in raw.split(","):
        item = entry.strip()
        if not item:
            continue
        if ":" in item:
            name, raw_score = item.rsplit(":", 1)
            try:
                score = max(0.01, min(0.99, float(raw_score.strip())))
            except ValueError:
                score = 0.82
            clean_name = name.strip()
            if clean_name:
                parsed[clean_name] = score
        else:
            parsed[item] = 0.82
    return parsed


def _filter_tags(tags: dict[str, float], threshold: float) -> dict[str, float]:
    return {name: score for name, score in tags.items() if score >= threshold}


def _build_categories(
    meta: dict[str, str],
    *,
    raw_threshold: float,
    general_threshold: float | None,
    character_threshold: float | None,
) -> dict[str, dict[str, float]]:
    state = sim_state.load_state()
    nsfw = bool(state.get("visionForceNsfw")) or meta.get("e2e_nsfw", "").strip() == "1"
    if nsfw:
        rating = {"explicit": 0.96}
        general = {
            "nsfw": 0.94,
            "1girl": 0.92,
            "blue_hair": 0.85,
            "lingerie": 0.68,
            "blush": 0.45,
            "indoors": 0.26,
        }
        character = {"test_char": 0.89, "alt_char": 0.38}
    else:
        rating = {"general": 0.96}
        general = {
            "1girl": 0.95,
            "solo": 0.91,
            "blue_hair": 0.84,
            "school_uniform": 0.72,
            "looking_at_viewer": 0.61,
            "smile": 0.48,
            "outdoors": 0.34,
            "depth_of_field": 0.21,
        }
        character = {"test_char": 0.88, "alt_char": 0.42}

    general.update(_parse_extra_tags(meta.get("e2e_tags")))
    character.update(_parse_extra_tags(meta.get("e2e_character_tags")))

    gen_cut = max(raw_threshold, general_threshold) if general_threshold is not None else raw_threshold
    char_cut = max(raw_threshold, character_threshold) if character_threshold is not None else raw_threshold
    return {
        "rating": _filter_tags(rating, raw_threshold),
        "general": _filter_tags(general, gen_cut),
        "character": _filter_tags(character, char_cut),
    }


def _watermark_boxes_for_image(meta: dict[str, str], threshold: float) -> list[dict[str, float]]:
    state = sim_state.load_state()
    mode = meta.get("e2e_watermarks", "").strip().lower()
    if not mode:
        mode = sim_state.as_str(state.get("visionWatermarkMode"), "default").strip().lower() or "default"

    if mode in {"0", "clean", "none"}:
        candidates: list[dict[str, float]] = []
    elif mode in {"multi", "many"}:
        candidates = list(_WATERMARK_CANDIDATES)
    elif mode.isdigit():
        count = max(0, min(len(_WATERMARK_CANDIDATES), int(mode)))
        candidates = list(_WATERMARK_CANDIDATES[:count])
    else:
        candidates = [_WATERMARK_CANDIDATES[0]]

    return [box for box in candidates if box["confidence"] >= threshold]


def _optional_threshold(params: JsonDict, key: str) -> float | None:
    if params.get(key) is None:
        return None
    return optional_float(params, key, 0.0)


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
        raw_threshold = optional_float(params, "rawThreshold", 0.10)
        general_threshold = _optional_threshold(params, "generalThreshold")
        character_threshold = _optional_threshold(params, "characterThreshold")
        ctx.check_cancelled()
        _maybe_inject_crash("tag")
        img, meta = _open_decoded_image(image_path)
        img.close()
        categories = _build_categories(
            meta,
            raw_threshold=raw_threshold,
            general_threshold=general_threshold,
            character_threshold=character_threshold,
        )
        return {"categories": categories, "providersUsed": ["CPUExecutionProvider"]}

    def handle_subject_mask(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        _ = _existing_file(require_str(params, "modelPath"), "U2Net model")
        output_mask_path = Path(require_str(params, "outputMaskPath"))
        ctx.check_cancelled()
        _maybe_inject_crash("subject_mask")
        img, _ = _open_decoded_image(image_path)
        try:
            width, height = img.size
        finally:
            img.close()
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
        image_path = _existing_file(require_str(params, "imagePath"), "Image")
        _ = _existing_file(require_str(params, "modelPath"), "Watermark model")
        threshold = optional_float(params, "threshold", 0.25)
        ctx.check_cancelled()
        _maybe_inject_crash("detect_watermarks")
        img, meta = _open_decoded_image(image_path)
        img.close()
        boxes = _watermark_boxes_for_image(meta, threshold)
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
        _maybe_inject_crash("oklab")
        image, _ = _open_decoded_image(image_path)
        try:
            analysis = analyze_image(image, mask=mask, threshold=threshold, color_count=color_count)
        finally:
            image.close()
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

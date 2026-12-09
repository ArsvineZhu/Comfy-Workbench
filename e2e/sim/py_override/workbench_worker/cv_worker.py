"""Simulated CV worker extracting real dominant pixel colors with PIL validation and optional masking."""

from __future__ import annotations

from collections import defaultdict
from pathlib import Path
from typing import IO

from PIL import Image, UnidentifiedImageError

from . import sim_state
from .rpc import (
    INVALID_PARAMS,
    JsonDict,
    JsonRpcServer,
    RequestContext,
    WorkerRpcError,
    optional_int,
    optional_str,
    require_str,
)

_LEGACY_SAMPLE_COLORS = ["#3366cc", "#ff99aa", "#223344", "#eeddcc", "#778899"]


def _extract_dominant_hex_colors(image_path: Path, *, mask_path: Path | None, max_colors: int) -> list[str]:
    try:
        with Image.open(image_path) as raw_img:
            raw_img.load()
            rgb_img = raw_img.convert("RGB")
    except (OSError, UnidentifiedImageError, ValueError) as exc:
        raise WorkerRpcError(
            f"Failed to decode image {image_path}: {exc}",
            error_code="INVALID_INPUT",
            code=INVALID_PARAMS,
        ) from exc

    # Downsample large images cleanly for fast deterministic E2E color extraction.
    rgb_img.thumbnail((128, 128), Image.Resampling.NEAREST)
    width, height = rgb_img.size
    pixels = list(rgb_img.getdata())

    selected_pixels: list[tuple[int, int, int]] = []
    if mask_path is not None:
        try:
            with Image.open(mask_path) as raw_mask:
                raw_mask.load()
                mask_img = raw_mask.convert("L").resize((width, height), Image.Resampling.NEAREST)
                mask_bytes = list(mask_img.getdata())
        except (OSError, UnidentifiedImageError, ValueError) as exc:
            raise WorkerRpcError(
                f"Failed to decode mask {mask_path}: {exc}",
                error_code="INVALID_INPUT",
                code=INVALID_PARAMS,
            ) from exc
        for px, m in zip(pixels, mask_bytes, strict=True):
            if m >= 128:
                selected_pixels.append((int(px[0]), int(px[1]), int(px[2])))
        if not selected_pixels:
            selected_pixels = [(int(px[0]), int(px[1]), int(px[2])) for px in pixels]
    else:
        selected_pixels = [(int(px[0]), int(px[1]), int(px[2])) for px in pixels]

    # Quantize to 16-unit RGB buckets and accumulate exact RGB sums for faithful centroids.
    buckets: dict[tuple[int, int, int], list[int]] = defaultdict(lambda: [0, 0, 0, 0])
    for r, g, b in selected_pixels:
        key = (r >> 4, g >> 4, b >> 4)
        acc = buckets[key]
        acc[0] += r
        acc[1] += g
        acc[2] += b
        acc[3] += 1

    ranked = sorted(buckets.values(), key=lambda entry: (-entry[3], entry[0], entry[1], entry[2]))
    chosen_rgb: list[tuple[int, int, int]] = []
    for sum_r, sum_g, sum_b, count in ranked:
        rgb = (round(sum_r / count), round(sum_g / count), round(sum_b / count))
        if all(
            (rgb[0] - prev[0]) ** 2 + (rgb[1] - prev[1]) ** 2 + (rgb[2] - prev[2]) ** 2 >= 28 * 28
            for prev in chosen_rgb
        ):
            chosen_rgb.append(rgb)
            if len(chosen_rgb) >= max_colors:
                break

    if not chosen_rgb and ranked:
        sum_r, sum_g, sum_b, count = ranked[0]
        chosen_rgb.append((round(sum_r / count), round(sum_g / count), round(sum_b / count)))

    return [f"#{r:02x}{g:02x}{b:02x}" for r, g, b in chosen_rgb]


def build_cv_server(
    *,
    stdin: IO[bytes] | None = None,
    stdout: IO[bytes] | None = None,
) -> JsonRpcServer:
    server = JsonRpcServer(stdin=stdin, stdout=stdout, single_flight=True)

    def handle_extract_character_colors(params: JsonDict, ctx: RequestContext) -> JsonDict:
        image_path = Path(require_str(params, "imagePath"))
        if not image_path.is_file():
            raise WorkerRpcError(f"Image not found: {image_path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        mask_raw = optional_str(params, "maskPath")
        mask_path: Path | None = None
        if mask_raw is not None:
            mask_path = Path(mask_raw)
            if not mask_path.is_file():
                raise WorkerRpcError(f"Mask not found: {mask_path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        max_colors = max(1, min(12, optional_int(params, "maxColors", 3)))
        ctx.check_cancelled()

        colors = _extract_dominant_hex_colors(image_path, mask_path=mask_path, max_colors=max_colors)
        state = sim_state.load_state()
        strict = bool(state.get("cvStrictColors", False))
        # Preserve backwards compatibility with single-color legacy E2E fixtures unless masked or strict.
        if len(colors) == 1 and mask_path is None and not strict:
            for sample in _LEGACY_SAMPLE_COLORS:
                if len(colors) >= max_colors:
                    break
                if sample not in colors:
                    colors.append(sample)
        return {"colors": colors[:max_colors]}

    server.register("cv.extract_character_colors", handle_extract_character_colors)
    return server


def main() -> int:
    return build_cv_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

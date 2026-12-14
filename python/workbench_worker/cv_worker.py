"""Isolated single-flight CV worker for OpenCV/SciPy character color extraction."""

from __future__ import annotations

import os

# Enforce single-threaded native BLAS/OpenMP pools BEFORE importing OpenCV/NumPy/SciPy.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")

from pathlib import Path
from typing import IO

from .rpc import (
    INVALID_PARAMS,
    JsonDict,
    JsonRpcServer,
    RequestContext,
    WorkerRpcError,
    require_float,
    require_int,
    require_str,
)


def _preload_native_libs() -> None:
    """Import OpenCV/SciPy/scikit-image on the main thread before worker threads block on stdio."""
    import importlib

    import cv2

    for mod_name in ("scipy.cluster.hierarchy", "scipy.ndimage", "skimage.color"):
        importlib.import_module(mod_name)
    from .vision import character_colors

    _ = character_colors
    cv2.setNumThreads(1)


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
        max_colors = require_int(params, "maxColors", min_value=1, max_value=12)
        family_threshold = require_float(params, "familyThreshold", min_value=0.01)
        jnd = require_float(params, "jnd", min_value=0.01)
        ctx.check_cancelled()
        _preload_native_libs()
        from .vision.character_colors import extract_character_colors

        colors = extract_character_colors(
            image_path,
            max_colors=max_colors,
            family_threshold=family_threshold,
            jnd=jnd,
        )
        return {"colors": colors}

    server.register("cv.extract_character_colors", handle_extract_character_colors)
    return server


def main() -> int:
    _preload_native_libs()
    return build_cv_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

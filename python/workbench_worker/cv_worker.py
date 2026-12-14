from __future__ import annotations

import importlib
import os
from pathlib import Path
from typing import IO

from . import rpc as r

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")


def _preload_native_libs() -> None:
    import cv2

    for mod_name in ("scipy.cluster.hierarchy", "scipy.ndimage", "skimage.color"):
        importlib.import_module(mod_name)
    from .vision import character_colors as _cc

    _ = _cc
    cv2.setNumThreads(1)


def build_cv_server(*, stdin: IO[bytes] | None = None, stdout: IO[bytes] | None = None) -> r.JsonRpcServer:
    server = r.JsonRpcServer(stdin=stdin, stdout=stdout, single_flight=True)

    def handle(p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        if not (img := Path(r.require_str(p, "imagePath"))).is_file():
            raise r.WorkerRpcError(f"Image not found: {img}", error_code="INVALID_INPUT", code=r.INVALID_PARAMS)
        mc, ft = (
            r.require_int(p, "maxColors", min_value=1, max_value=12),
            r.require_float(p, "familyThreshold", min_value=0.01),
        )
        jnd = r.require_float(p, "jnd", min_value=0.01)
        ctx.check_cancelled()
        _preload_native_libs()
        from .vision.character_colors import extract_character_colors

        return {"colors": extract_character_colors(img, max_colors=mc, family_threshold=ft, jnd=jnd)}

    server.register("cv.extract_character_colors", handle)
    return server


def main() -> int:
    _preload_native_libs()
    return build_cv_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

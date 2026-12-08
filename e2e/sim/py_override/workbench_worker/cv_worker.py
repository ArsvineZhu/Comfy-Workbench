"""Simulated CV worker returning deterministic character palette colors."""

from __future__ import annotations

from pathlib import Path
from typing import IO

from .rpc import (
    INVALID_PARAMS,
    JsonDict,
    JsonRpcServer,
    RequestContext,
    WorkerRpcError,
    optional_int,
    require_str,
)

_SAMPLE_COLORS = ["#3366cc", "#ff99aa", "#223344", "#eeddcc", "#778899"]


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
        max_colors = max(1, min(len(_SAMPLE_COLORS), optional_int(params, "maxColors", 3)))
        ctx.check_cancelled()
        return {"colors": _SAMPLE_COLORS[:max_colors]}

    server.register("cv.extract_character_colors", handle_extract_character_colors)
    return server


def main() -> int:
    return build_cv_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

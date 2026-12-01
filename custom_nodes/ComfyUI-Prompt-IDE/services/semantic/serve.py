"""Preflight and run the original DanbooruSearchOnline ASGI application."""

from __future__ import annotations

import argparse
import asyncio
import os
import socket
import sys
import time
from collections.abc import Sequence
from pathlib import Path
from typing import override

from assets import AssetError, emit_event, validate_dataset, validate_model


async def serve(root: Path, port: int) -> None:
    with socket.socket() as listener:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind(("127.0.0.1", port))
        except OSError as error:
            raise AssetError("PROVIDER_UNAVAILABLE", f"本机端口 {port} 不可用，请换一个端口后重试。") from error
        await serve_bound(root, port, listener)


async def serve_bound(root: Path, port: int, listener: socket.socket) -> None:
    started = time.perf_counter()
    data = root / "data"
    model = root / "models" / "bge-m3"
    validate_dataset(data)
    validate_model(model)
    source = root / "upstream"
    os.chdir(source)
    sys.path.insert(0, str(source))
    import torch
    import uvicorn
    from api_fastapi import app
    from core.engine import DanbooruTagger
    from core.models import SearchRequest

    if torch.version.cuda is not None or getattr(torch.version, "hip", None) is not None or torch.cuda.is_available():
        raise AssetError("MODEL_UNAVAILABLE", "中文语义服务需要 CPU 版 PyTorch。")
    origin = data / "origin_database"
    engine = await DanbooruTagger.get_instance(
        model_path=str(model),
        csv_file=str(origin / "tags_enhanced.csv"),
        cache_dir=str(data / "tags_embedding"),
        cooc_file=str(origin / "cooccurrence_clean.parquet"),
        group_file=str(origin / "tag_groups.json"),
        tag_artist_file=str(origin / "tag_artist_cooc.parquet"),
        tag_alias_file=str(origin / "tag_aliases.parquet"),
        tag_alias_meta_file=str(origin / "tag_aliases_metadata.json"),
    )
    if str(engine.device) != "cpu" or str(engine.model.device) != "cpu":
        raise AssetError("MODEL_UNAVAILABLE", "中文语义引擎未运行在 CPU 上。")
    _ = await engine.search_async(SearchRequest(query="海边日落", limit=5))
    emit_event(device="cpu", torchVersion=torch.__version__, warmSeconds=round(time.perf_counter() - started, 2))

    class PromptIDEServer(uvicorn.Server):
        @override
        async def startup(self, sockets: Sequence[socket.socket] | None = None) -> None:
            await super().startup(sockets)
            if self.started:
                emit_event(listening=True)

    server = PromptIDEServer(uvicorn.Config(app, host="127.0.0.1", port=port, workers=1, access_log=False))
    await server.serve(sockets=[listener])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    _ = parser.add_argument("--root", required=True, type=Path)
    _ = parser.add_argument("--port", required=True, type=int)
    args = parser.parse_args()
    try:
        asyncio.run(serve(Path(str(args.root)).resolve(), int(args.port)))
    except AssetError as error:
        emit_event(error=str(error), code=error.code)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()

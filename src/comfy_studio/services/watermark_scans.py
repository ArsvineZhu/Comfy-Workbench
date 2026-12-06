"""Background watermark checks for a LoRA project's images."""

from __future__ import annotations

import threading
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from PIL import UnidentifiedImageError

from comfy_studio.db import utc_now_iso

from . import lora_workspace

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext


def start_project_scan(ctx: StudioContext, name: str, root: Path) -> dict[str, Any]:
    def scan(log: Callable[[str], None], stop: threading.Event) -> dict[str, Any]:
        log("正在准备水印检测模型，首次使用会下载约 11 MB。")  # noqa: RUF001
        lora_workspace.sync_raw_dir(ctx, name, root)
        items = ctx.asset_store.list_lora_items(name)
        found = skipped = processed = 0
        for index, item in enumerate(items, 1):
            if stop.is_set():
                break
            processed += 1
            log(f"正在检查图片 {index}/{len(items)}")
            try:
                candidates = ctx.detect_watermarks(item.sha256)
            except (FileNotFoundError, UnidentifiedImageError) as error:
                skipped += 1
                log(f"跳过无法读取的图片：{error}")  # noqa: RUF001
                continue
            ctx.asset_store.set_watermark_candidates(item.sha256, candidates, utc_now_iso())
            found += bool(candidates)
        log(f"已检查 {processed}/{len(items)} 张：{found} 张发现候选水印，{skipped} 张未能读取。")  # noqa: RUF001
        return {"project": name, "total": len(items), "processed": processed, "found": found, "skipped": skipped}

    return {"job": ctx.jobs.start("lora-watermark-scan", f"检查 {name} 的水印", scan)}

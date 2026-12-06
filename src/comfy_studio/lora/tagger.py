from __future__ import annotations

import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path

from PIL import Image, ImageOps

from comfy_studio.assets.models import AssetRecord, AssetTagEntry
from comfy_studio.assets.store import AssetStore
from comfy_studio.vision.model_store import StudioModelStore
from comfy_studio.vision.pixai_onnx import PixaiOnnxTagger

from .project import (
    ProjectPaths,
    RawImage,
    atomic_write_json,
    discover_raw_images,
    is_excluded,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
)

type TagFn = Callable[[Image.Image], dict[str, dict[str, float]]]


@dataclass(frozen=True, slots=True)
class TaggingSummary:
    total_active: int
    cached_hits: int
    newly_tagged: int
    failed: int
    elapsed_seconds: float
    raw_tags_path: Path


def run_lora_tagging(
    project_dir: Path,
    *,
    model_store: StudioModelStore | None = None,
    asset_store: AssetStore | None = None,
    force: bool = False,
    prefer_gpu: bool = True,
    checkpoint_interval: int = 20,
    tag_fn: TagFn | None = None,
    precomputed: Mapping[str, dict[str, dict[str, float]]] | None = None,
) -> TaggingSummary:
    if checkpoint_interval <= 0:
        raise ValueError("Checkpoint interval must be positive.")
    started = time.perf_counter()
    paths = ProjectPaths(project_dir.resolve())
    cfg = load_project_config(project_dir)
    excluded = load_exclude_set(project_dir)
    images = [item for item in discover_raw_images(project_dir) if not is_excluded(item.rel_path, excluded)]
    cache = {} if force else load_raw_tags_cache(project_dir)
    stored_tags = (
        asset_store.get_asset_tags_many(
            item.sha256 for item in images if not isinstance(cache.get(item.sha256, {}).get("categories"), dict)
        )
        if asset_store is not None and not force
        else {}
    )
    pending: list[RawImage] = []
    cached_hits = 0

    for item in images:
        existing = cache.get(item.sha256)
        if existing is not None and isinstance(existing.get("categories"), dict):
            existing.update(rel_path=item.rel_path, group_folder=item.group_folder)
            cached_hits += 1
            continue
        entries = stored_tags.get(item.sha256)
        if entries:
            categories: dict[str, dict[str, float]] = {}
            for entry in entries:
                categories.setdefault(entry.category, {})[entry.tag] = entry.score
            cache[item.sha256] = {
                "rel_path": item.rel_path,
                "group_folder": item.group_folder,
                "categories": categories,
            }
            cached_hits += 1
        else:
            pending.append(item)

    newly_tagged = 0
    failed = 0
    if pending:
        need_local_tagger = tag_fn is None and any(
            not (precomputed is not None and item.sha256 in precomputed) for item in pending
        )
        if need_local_tagger:
            models = model_store if model_store is not None else StudioModelStore()
            tagger = PixaiOnnxTagger(
                models.resolve_path("pixai_onnx"), models.resolve_path("pixai_config"), prefer_gpu=prefer_gpu
            )
            tag_fn = partial(tagger.tag_raw, raw_threshold=cfg.raw_threshold)
        for index, item in enumerate(pending, start=1):
            existing = cache.get(item.sha256)
            if not force and existing is not None and isinstance(existing.get("categories"), dict):
                existing.update(rel_path=item.rel_path, group_folder=item.group_folder)
                cached_hits += 1
            else:
                try:
                    with Image.open(item.path) as opened:
                        mime_type = Image.MIME.get(opened.format or "", "application/octet-stream")
                        with ImageOps.exif_transpose(opened) as image:
                            if precomputed is not None and item.sha256 in precomputed:
                                categories = precomputed[item.sha256]
                            elif tag_fn is not None:
                                categories = tag_fn(image)
                            else:
                                raise RuntimeError("Tag function unavailable.")
                            if asset_store is not None:
                                previous = asset_store.get_asset(item.sha256)
                                now = datetime.now(UTC).isoformat()
                                stored_source = (
                                    previous.source_path
                                    if previous is not None and previous.source_path
                                    else str(item.path)
                                )
                                asset_store.upsert_asset(
                                    AssetRecord(
                                        item.sha256,
                                        stored_source,
                                        image.width,
                                        image.height,
                                        mime_type,
                                        item.size_bytes,
                                        previous.created_at if previous is not None else now,
                                        now,
                                    )
                                )
                                asset_store.replace_asset_tags(
                                    item.sha256,
                                    (
                                        AssetTagEntry(item.sha256, category, tag, score)
                                        for category, tags in categories.items()
                                        for tag, score in tags.items()
                                    ),
                                )
                    cache[item.sha256] = {
                        "rel_path": item.rel_path,
                        "group_folder": item.group_folder,
                        "categories": categories,
                    }
                    newly_tagged += 1
                except (OSError, ValueError, RuntimeError) as exc:
                    failed += 1
                    print(f"[comfy-studio] Failed tagging {item.rel_path}: {exc}")

            if index % checkpoint_interval == 0:
                _save_raw_tags(paths.raw_tags_file, cfg.raw_threshold, cache)

    _save_raw_tags(paths.raw_tags_file, cfg.raw_threshold, cache)
    return TaggingSummary(
        total_active=len(images),
        cached_hits=cached_hits,
        newly_tagged=newly_tagged,
        failed=failed,
        elapsed_seconds=round(time.perf_counter() - started, 2),
        raw_tags_path=paths.raw_tags_file,
    )


def _save_raw_tags(path: Path, raw_threshold: float, images: dict[str, dict[str, object]]) -> None:
    atomic_write_json(
        path,
        {"model_id": "pixai-labs/pixai-tagger-v1.0", "raw_threshold": raw_threshold, "images": images},
        indent=2,
    )

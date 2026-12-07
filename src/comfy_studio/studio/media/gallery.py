"""Studio image gallery across local ComfyUI folders, active instance history, and archived assets."""

from __future__ import annotations

import hashlib
import io
import mimetypes
import os
import shutil
import stat
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator, Mapping
from functools import lru_cache
from pathlib import Path
from threading import Event, Lock
from typing import cast

from PIL import Image, ImageOps

from comfy_studio.paths import atomic_output, atomic_write_bytes, safe_rel_path
from comfy_studio.studio.comfy_bridge import ComfyEventBridge
from comfy_studio.studio.types import JsonObject, StudioApiError

from .gallery_entries import IMAGE_EXTENSIONS, collect_remote_history_items, iter_remote_output_images, media_urls
from .metadata import extract_metadata_fields, read_current_image_info, read_image_info_bytes, read_image_info_file


def _safe_rel(raw_path: str) -> str:
    try:
        norm, _ = safe_rel_path(raw_path)
    except ValueError as exc:
        raise StudioApiError("INVALID_QUERY", "图片路径包含非法字符。", details={"path": raw_path}) from exc
    return norm


def resolve_local_image(comfy_root: Path | None, scope: str, rel_path: str) -> Path | None:
    if scope not in {"output", "input"}:
        raise StudioApiError("INVALID_QUERY", "目录范围必须是 output 或 input。", details={"scope": scope})
    clean = _safe_rel(rel_path)
    if comfy_root is None:
        return None
    root = (comfy_root / scope).resolve()
    try:
        _, target = safe_rel_path(clean, root=root)
    except ValueError as exc:
        raise StudioApiError("INVALID_QUERY", "图片路径超出允许范围或格式不支持。", details={"path": rel_path}) from exc
    if target is None or target.suffix.lower() not in IMAGE_EXTENSIONS:
        raise StudioApiError("INVALID_QUERY", "图片路径超出允许范围或格式不支持。", details={"path": rel_path})
    return target if target.is_file() else None


def _local_item(
    scope: str,
    root: Path,
    path: Path,
    st: os.stat_result,
    image_info: tuple[tuple[int, int] | None, JsonObject] | None,
) -> JsonObject:
    rel = path.relative_to(root).as_posix()
    sub = path.parent.relative_to(root).as_posix()
    sub = "" if sub == "." else sub
    mod_ms = st.st_mtime_ns // 1_000_000
    size, info = image_info or (None, {})
    thumb_url, image_url = media_urls(scope, rel, version=mod_ms)
    item: JsonObject = {
        "id": f"{scope}:{rel}",
        "scope": scope,
        "filename": path.name,
        "subfolder": sub,
        "relativePath": rel,
        "sizeBytes": st.st_size,
        "modifiedAt": mod_ms,
        "thumbUrl": thumb_url,
        "imageUrl": image_url,
        "hasMetadata": bool(info and any(k in info for k in ("prompt", "workflow", "parameters", "prompt_ide"))),
        "source": "local",
    }
    if size is not None:
        item["width"] = size[0]
        item["height"] = size[1]
    return item


def _iter_local_images(root: Path) -> Iterator[tuple[str, os.stat_result]]:
    directories = [""]
    while directories:
        directory = directories.pop()
        try:
            with os.scandir(root / directory) as entries:
                for entry in entries:
                    rel = f"{directory}/{entry.name}" if directory else entry.name
                    try:
                        if entry.is_dir(follow_symlinks=False) and not entry.is_junction():
                            directories.append(rel)
                        elif os.path.splitext(entry.name)[1].lower() in IMAGE_EXTENSIONS:
                            st = entry.stat()
                            if stat.S_ISREG(st.st_mode):
                                yield rel, st
                    except OSError:
                        continue
        except OSError:
            continue


_INDEX_LOCK = Lock()
_DIRECTORY_INDEX: OrderedDict[Path, tuple[float, list[tuple[str, os.stat_result]]]] = OrderedDict()


def invalidate_local_gallery(root: Path) -> None:
    with _INDEX_LOCK:
        _DIRECTORY_INDEX.pop(root.resolve(), None)


def _local_index(root: Path, refresh: bool) -> list[tuple[str, os.stat_result]]:
    with _INDEX_LOCK:
        cached = _DIRECTORY_INDEX.get(root)
        if refresh or cached is None or time.monotonic() - cached[0] >= 3:
            cached = (time.monotonic(), list(_iter_local_images(root)))
            _DIRECTORY_INDEX[root] = cached
        _DIRECTORY_INDEX.move_to_end(root)
        if len(_DIRECTORY_INDEX) > 8:
            _DIRECTORY_INDEX.popitem(last=False)
        return cached[1]


@lru_cache(maxsize=1024)
def _local_image_sha(path: Path, _modified: int, _changed: int) -> str | None:
    try:
        with path.open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()
    except OSError:
        return None


def list_gallery_images(
    scope: str,
    *,
    query: str = "",
    offset: int = 0,
    limit: int = 60,
    comfy_root: Path | None = None,
    bridge: ComfyEventBridge | None = None,
    archived_items: list[tuple[int, str, JsonObject]] | None = None,
    active_instance: Mapping[str, object] | None = None,
    lightweight: bool = False,
    refresh: bool = False,
) -> JsonObject:
    if scope not in {"output", "input"}:
        raise StudioApiError("INVALID_QUERY", "目录范围必须是 output 或 input。", details={"scope": scope})
    if offset < 0 or limit < 1 or limit > 200:
        raise StudioApiError("INVALID_QUERY", "分页参数超出有效范围。")
    q = query.strip().lower()
    # Store lightweight metadata before pagination; only sliced page items open image headers.
    candidates: list[tuple[int, str, os.stat_result | None, JsonObject | None]] = []
    local_dir: Path | None = None
    local_count = 0
    local_positions: dict[str, tuple[int, os.stat_result]] = {}
    if comfy_root is not None:
        root = (comfy_root / scope).resolve()
        if root.is_dir():
            local_dir = root
            for rel, st in _local_index(root, refresh):
                if q and q not in rel.lower():
                    continue
                local_count += 1
                local_positions[rel] = (len(candidates), st)
                candidates.append((st.st_mtime_ns, rel, st, None))

    archived_count = 0
    archived_refs: set[tuple[str, str]] = set()
    duplicates: set[int] = set()
    if scope == "output" and archived_items:
        for ts_ns, rel, item in archived_items:
            hay = f"{rel} {item.get('promptText', '')}".lower()
            if q and q not in hay:
                continue
            archived_count += 1
            entry = dict(item)
            entry.pop("promptText", None)
            if isinstance(submission := entry.pop("submissionId", None), str):
                archived_refs.add((submission, rel))
            entry["source"] = "archived"
            local = local_positions.get(rel)
            if local_dir is not None and local and entry.get("sizeBytes") == local[1].st_size:
                index, st = local
                if _local_image_sha(local_dir / rel, st.st_mtime_ns, st.st_ctime_ns) == entry.get("localSha256"):
                    duplicates.add(index)
            candidates.append((ts_ns, rel, None, entry))

    remote_count = 0
    is_online = bool((active_instance or {}).get("online")) if active_instance is not None else True
    if scope == "output" and bridge is not None and (is_online or lightweight):
        for ts_ns, rel, item in collect_remote_history_items(
            bridge,
            q,
            lightweight=lightweight,
            base_url=str((active_instance or {}).get("url") or "") or None,
            refresh=refresh,
        ):
            if isinstance(submission := item.pop("submissionId", None), str) and (submission, rel) in archived_refs:
                continue
            remote_count += 1
            candidates.append((ts_ns, rel, None, item))

    if duplicates:
        candidates = [entry for index, entry in enumerate(candidates) if index not in duplicates]
    candidates.sort(key=lambda entry: (entry[0], entry[1]), reverse=True)
    total = len(candidates)
    page = candidates[offset : offset + limit]
    items: list[JsonObject] = []
    for _ts, rel, st, prebuilt in page:
        if prebuilt is not None:
            items.append(prebuilt)
        elif local_dir is not None and st is not None:
            path = local_dir / rel
            info = None if lightweight else read_image_info_file(path, st)
            items.append(_local_item(scope, local_dir, path, st, info))
    next_offset = offset + len(items) if offset + len(items) < total else None
    source_info: JsonObject = {
        "localDir": str(local_dir) if local_dir is not None else None,
        "localCount": local_count,
        "archivedCount": archived_count,
        "remoteCount": remote_count,
        "activeInstance": (
            {
                "name": str(active_instance.get("name") or ""),
                "kind": str(active_instance.get("kind") or "local"),
                "online": bool(active_instance.get("online")),
            }
            if active_instance is not None
            else None
        ),
    }
    return {
        "items": items,
        "total": total,
        "offset": offset,
        "limit": limit,
        "nextOffset": next_offset,
        "sourceInfo": source_info,
    }


def read_scoped_bytes(
    scope: str,
    rel_path: str,
    *,
    comfy_root: Path | None = None,
    bridge: ComfyEventBridge | None = None,
    base_url: str | None = None,
    remote_timeout: float = 20.0,
) -> tuple[bytes, str]:
    local_file = resolve_local_image(comfy_root, scope, rel_path)
    if local_file is not None:
        mime, _ = mimetypes.guess_type(local_file.name)
        return local_file.read_bytes(), mime or "image/png"
    return _read_remote_image(scope, rel_path, bridge, base_url=base_url, timeout=remote_timeout)


def _read_remote_image(
    scope: str,
    rel_path: str,
    bridge: ComfyEventBridge | None,
    *,
    base_url: str | None = None,
    timeout: float = 20.0,
) -> tuple[bytes, str]:
    clean = _safe_rel(rel_path)
    if bridge is not None:
        sub, _, filename = clean.rpartition("/")
        return bridge.fetch_view(filename, sub, scope, base_url=base_url, timeout=timeout)
    raise StudioApiError("NOT_FOUND", "找不到指定的图片文件。", status=404, details={"path": rel_path})


def _write_webp_thumbnail(source: Path | bytes, *, width: int, cache_dir: Path, thumb_path: Path) -> Path:
    cache_dir.mkdir(parents=True, exist_ok=True)
    try:
        opened_ctx = Image.open(source) if isinstance(source, Path) else Image.open(io.BytesIO(source))
        with opened_ctx as opened:
            img = ImageOps.exif_transpose(opened)
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGBA" if "A" in img.getbands() else "RGB")
            img.thumbnail((width, width), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            img.save(buf, format="WEBP", quality=82, method=4)
        atomic_write_bytes(thumb_path, buf.getvalue())
        return thumb_path
    except Exception as exc:
        raise StudioApiError("STORAGE_FAILED", f"生成缩略图失败: {exc}", status=500, retryable=True) from exc


def get_or_create_thumbnail(
    scope: str,
    rel_path: str,
    *,
    max_width: int = 320,
    cache_dir: Path,
    comfy_root: Path | None = None,
    bridge: ComfyEventBridge | None = None,
    base_url: str | None = None,
    version: str = "",
) -> Path:
    width = max(64, min(512, max_width))
    local_file = resolve_local_image(comfy_root, scope, rel_path)
    if local_file is not None:
        st = local_file.stat()
        stamp_key = f"local:{scope}:{rel_path}:{st.st_size}:{st.st_mtime_ns}:{width}"
        thumb_path = cache_dir / f"{hashlib.sha256(stamp_key.encode()).hexdigest()}.webp"
        if thumb_path.is_file():
            return thumb_path
        return _write_webp_thumbnail(local_file, width=width, cache_dir=cache_dir, thumb_path=thumb_path)

    clean = _safe_rel(rel_path)
    if bridge is None:
        raise StudioApiError("NOT_FOUND", "找不到指定的图片文件。", status=404, details={"path": clean})
    base_url = base_url or bridge.active_url()
    stamp_key = f"remote:{base_url}:{scope}:{clean}:{version}:{width}"
    thumb_path = cache_dir / f"{hashlib.sha256(stamp_key.encode()).hexdigest()}.webp"
    if thumb_path.is_file():
        return thumb_path
    subfolder, _, filename = clean.rpartition("/")
    raw, _ = bridge.fetch_view(filename, subfolder, scope, base_url=base_url, preview=True)
    return _write_webp_thumbnail(raw, width=width, cache_dir=cache_dir, thumb_path=thumb_path)


def get_or_create_asset_thumbnail(
    sha256: str,
    source_path: Path,
    *,
    max_width: int = 320,
    cache_dir: Path,
) -> Path:
    width = max(64, min(512, max_width))
    stamp_key = f"asset:{sha256}:{width}"
    thumb_path = cache_dir / f"{hashlib.sha256(stamp_key.encode()).hexdigest()}.webp"
    if thumb_path.is_file():
        return thumb_path
    return _write_webp_thumbnail(source_path, width=width, cache_dir=cache_dir, thumb_path=thumb_path)


def sync_remote_outputs(
    *,
    bridge: ComfyEventBridge,
    comfy_root: Path | None,
    archive: Callable[[str, JsonObject, Event], str],
    image_path: Callable[[str], Path],
    instance_url: str,
    max_items: int = 40,
) -> JsonObject:
    """Download recent online ComfyUI output images to local output folder and asset store."""
    hist = bridge.fetch_history(max_items=max_items, base_url=instance_url)
    out_root = (comfy_root / "output").resolve() if comfy_root is not None else None
    synced = 0
    skipped = 0
    entries = iter_remote_output_images(hist)
    stop = Event()
    for _idx, fname, sub, rel, _version in entries:
        dest: Path | None = None
        if out_root is not None:
            try:
                _, cand = safe_rel_path(rel, root=out_root)
            except ValueError:
                continue
            if cand is None:
                continue
            dest = cand
            if dest.is_file():
                skipped += 1
                continue
        try:
            sha = archive(instance_url, {"filename": fname, "subfolder": sub, "type": "output"}, stop)
        except StudioApiError:
            continue
        if dest is not None:
            with image_path(sha).open("rb") as source, atomic_output(dest) as output:
                shutil.copyfileobj(source, output, 256 * 1024)
        synced += 1
    if out_root is not None and synced:
        invalidate_local_gallery(out_root)
    return {"syncedCount": synced, "skippedCount": skipped, "totalRemote": len(entries)}


def read_image_metadata(
    scope: str,
    rel_path: str,
    *,
    comfy_root: Path | None = None,
    bridge: ComfyEventBridge | None = None,
    base_url: str | None = None,
) -> JsonObject:
    local_file = resolve_local_image(None if base_url else comfy_root, scope, rel_path)
    if local_file is not None and comfy_root is not None:
        st = local_file.stat()
        size, info = read_current_image_info(local_file)
        item = _local_item(scope, (comfy_root / scope).resolve(), local_file, st, (size, info))
        return extract_metadata_fields(item, info)
    clean = _safe_rel(rel_path)
    sub, _, filename = clean.rpartition("/")
    raw, _ = _read_remote_image(scope, clean, bridge, base_url=base_url)
    size, info = read_image_info_bytes(raw, suffix=Path(filename).suffix)
    thumb_url, image_url = media_urls(scope, clean, instance=base_url or "")
    item: JsonObject = {
        "id": f"{scope}:{clean}",
        "scope": scope,
        "filename": filename,
        "subfolder": sub,
        "relativePath": clean,
        "sizeBytes": len(raw),
        "modifiedAt": 0,
        "thumbUrl": thumb_url,
        "imageUrl": image_url,
        "hasMetadata": bool(info),
    }
    if size is not None:
        item["width"] = size[0]
        item["height"] = size[1]
    return extract_metadata_fields(item, info)


def _staged_payload(
    rel: str,
    fname: str,
    sub: str,
    *,
    sha256: str | None = None,
    asset_thumb_url: str | None = None,
    asset_image_url: str | None = None,
) -> JsonObject:
    thumb_url, image_url = media_urls("input", rel)
    payload: JsonObject = {
        "filename": fname,
        "subfolder": sub,
        "relativePath": rel,
        "widgetValue": rel,
        "imageUrl": image_url,
        "thumbUrl": thumb_url,
    }
    if sha256:
        payload["sha256"] = sha256
        if asset_thumb_url is not None:
            payload["assetThumbUrl"] = asset_thumb_url
        if asset_image_url is not None:
            payload["assetImageUrl"] = asset_image_url
    return payload


def _active_upload_url(bridge: ComfyEventBridge | None, base_url: str | None) -> str | None:
    if bridge is not None and base_url is None:
        active = cast(JsonObject, bridge.resolve_instances()["active"])
        if active.get("online") or active.get("kind") == "colab":
            return str(active.get("url") or "") or None
    return base_url


def _upload_to_instance(
    bridge: ComfyEventBridge, base_url: str, filename: str, data: bytes | Path, *, overwrite: bool
) -> tuple[str, str]:
    mime = mimetypes.guess_type(filename)[0] or "image/png"
    uploaded = bridge.upload_image(filename, data, mime, base_url=base_url, overwrite=overwrite)
    return str(uploaded.get("name") or filename), str(uploaded.get("subfolder") or "studio")


def stage_asset_to_input(
    sha256: str,
    *,
    image_path_fn: Callable[[str], Path],
    bridge: ComfyEventBridge | None = None,
    comfy_root: Path | None = None,
    base_url: str | None = None,
    thumb_url_fn: Callable[[str], str] | None = None,
    image_url_fn: Callable[[str], str] | None = None,
) -> JsonObject:
    asset_path = image_path_fn(sha256)
    target_name = f"asset-{sha256[:16]}{asset_path.suffix}"
    relative_path = f"studio/{target_name}"
    base_url = _active_upload_url(bridge, base_url)
    if bridge is not None and base_url:
        if bridge.has_input(base_url, relative_path):
            staged = _staged_payload(relative_path, target_name, "studio")
        else:
            name, sub = _upload_to_instance(bridge, base_url, target_name, asset_path, overwrite=True)
            staged = _staged_payload(f"{sub}/{name}", name, sub)
    else:
        if comfy_root is None:
            raise StudioApiError("COMFYUI_OFFLINE", "ComfyUI 未连接且未配置本地目录。", status=503)
        input_dir = (comfy_root / "input").resolve()
        target = (input_dir / relative_path).resolve()
        if not target.is_relative_to(input_dir):
            raise StudioApiError("INVALID_QUERY", "参考图目标超出允许的输入目录。")
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            staged_stat = target.stat()
            reused = (
                stat.S_ISREG(staged_stat.st_mode)
                and staged_stat.st_size == asset_path.stat().st_size
                and _local_image_sha(target, staged_stat.st_mtime_ns, staged_stat.st_ctime_ns) == sha256
            )
        except OSError:
            reused = False
        if not reused:
            with asset_path.open("rb") as source, atomic_output(target) as output:
                shutil.copyfileobj(source, output, 256 * 1024)
            invalidate_local_gallery(input_dir)
        staged = _staged_payload(relative_path, target_name, "studio")
    staged["sha256"] = sha256
    if thumb_url_fn is not None:
        staged["assetThumbUrl"] = thumb_url_fn(sha256)
    if image_url_fn is not None:
        staged["assetImageUrl"] = image_url_fn(sha256)
    return staged


def delete_local_gallery_image(scope: str, rel_path: str, *, comfy_root: Path | None = None) -> bool:
    target = resolve_local_image(comfy_root, scope, rel_path)
    if target is None:
        raise StudioApiError("NOT_FOUND", "仅支持删除本地磁盘上的图片文件。", status=404)
    target.unlink()
    if comfy_root is not None:
        invalidate_local_gallery(comfy_root / scope)
    return True

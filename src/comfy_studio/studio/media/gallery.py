"""Studio image gallery across local ComfyUI folders, active instance history, and archived assets."""

from __future__ import annotations

import hashlib
import io
import mimetypes
import os
import re
import stat
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, cast
from urllib.parse import quote
from uuid import uuid4

from PIL import Image, ImageOps

from comfy_studio.paths import atomic_write_bytes, safe_rel_path
from comfy_studio.studio.comfy_bridge import ComfyEventBridge
from comfy_studio.studio.comfy_protocol import extract_image_outputs
from comfy_studio.studio.types import JsonObject, StudioApiError, is_json_dict, is_object_list

from .metadata import extract_metadata_fields, read_image_info_bytes, read_image_info_file

_IMAGE_EXTS = frozenset({".png", ".webp", ".jpg", ".jpeg"})


def _safe_rel(raw_path: str) -> str:
    try:
        norm, _ = safe_rel_path(raw_path)
    except ValueError as exc:
        raise StudioApiError("INVALID_QUERY", "图片路径包含非法字符。", details={"path": raw_path}) from exc
    return norm


def _safe_filename(name: str) -> str:
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(name).name).strip("._")
    if not stem:
        stem = f"upload-{uuid4().hex[:8]}"
    path = Path(stem)
    suffix = path.suffix.lower()
    if suffix not in _IMAGE_EXTS:
        raise StudioApiError("INVALID_QUERY", "仅支持 PNG / WebP / JPEG 图片格式。", details={"filename": name})
    return f"{path.stem}{suffix}"


def _resolve_local_file(comfy_root: Path | None, scope: str, rel_path: str) -> Path | None:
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
    if target is None or target.suffix.lower() not in _IMAGE_EXTS:
        raise StudioApiError("INVALID_QUERY", "图片路径超出允许范围或格式不支持。", details={"path": rel_path})
    return target if target.is_file() else None


def _media_urls(scope: str, rel: str, *, version: int | None = None) -> tuple[str, str]:
    q_path = quote(rel)
    v_qs = f"&v={version}" if version and version > 0 else ""
    return (
        f"/api/studio/media/thumb?scope={scope}&path={q_path}&w=320{v_qs}",
        f"/api/studio/media/view?scope={scope}&path={q_path}",
    )


def _local_item(
    scope: str, root: Path, path: Path, st: os.stat_result | None = None, *, lightweight: bool = False
) -> JsonObject:
    stat_res = st or path.stat()
    rel = path.relative_to(root).as_posix()
    sub = path.parent.relative_to(root).as_posix()
    sub = "" if sub == "." else sub
    mod_ms = stat_res.st_mtime_ns // 1_000_000
    size, info = (None, {}) if lightweight else read_image_info_file(path)
    thumb_url, image_url = _media_urls(scope, rel, version=mod_ms)
    item: JsonObject = {
        "id": f"{scope}:{rel}",
        "scope": scope,
        "filename": path.name,
        "subfolder": sub,
        "relativePath": rel,
        "sizeBytes": stat_res.st_size,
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


def _iter_remote_output_images(hist: Mapping[str, object]) -> list[tuple[int, str, str, str]]:
    found: list[tuple[int, str, str, str]] = []
    seen: set[str] = set()
    for idx, entry in enumerate(reversed(list(hist.values()))):
        if not is_json_dict(entry):
            continue
        modified_ms = 1_700_000_000_000 - idx
        status = entry.get("status")
        messages = status.get("messages") if is_json_dict(status) else None
        if is_object_list(messages):
            for event in reversed(messages):
                if is_object_list(event) and len(event) == 2 and is_json_dict(event[1]):
                    timestamp = event[1].get("timestamp")
                    if isinstance(timestamp, int):
                        modified_ms = timestamp
                        break
        for out in extract_image_outputs(entry):
            if str(out.get("type") or "output") != "output":
                continue
            fname = str(out["filename"])
            sub = str(out.get("subfolder") or "").strip("/")
            rel = f"{sub}/{fname}" if sub else fname
            if rel in seen or Path(rel).suffix.lower() not in _IMAGE_EXTS:
                continue
            seen.add(rel)
            found.append((modified_ms, fname, sub, rel))
    return found


def _collect_remote_history_items(
    bridge: ComfyEventBridge, existing_rels: set[str], q: str, *, max_runs: int, lightweight: bool
) -> list[tuple[int, str, JsonObject]]:
    try:
        hist = bridge.fetch_history(max_items=max_runs, timeout=3.0 if lightweight else 10.0)
    except StudioApiError:
        if lightweight:
            raise
        return []
    found: list[tuple[int, str, JsonObject]] = []
    for modified_ms, fname, sub, rel in _iter_remote_output_images(hist):
        if rel in existing_rels or (q and q not in rel.lower()):
            continue
        thumb_url, image_url = _media_urls("output", rel)
        item: JsonObject = {
            "id": f"output:{rel}",
            "scope": "output",
            "filename": fname,
            "subfolder": sub,
            "relativePath": rel,
            "sizeBytes": 0,
            "modifiedAt": modified_ms,
            "thumbUrl": thumb_url,
            "imageUrl": image_url,
            "hasMetadata": True,
            "source": "remote",
        }
        found.append((modified_ms * 1_000_000, rel, item))
    return found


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
) -> JsonObject:
    if scope not in {"output", "input"}:
        raise StudioApiError("INVALID_QUERY", "目录范围必须是 output 或 input。", details={"scope": scope})
    if offset < 0 or limit < 1 or limit > 200:
        raise StudioApiError("INVALID_QUERY", "分页参数超出有效范围。")
    q = query.strip().lower()
    # Store lightweight metadata before pagination; only sliced page items open image headers.
    candidates: list[tuple[int, str, Path | None, Path | None, os.stat_result | None, JsonObject | None]] = []
    seen_rels: set[str] = set()
    seen_names: set[str] = set()
    local_dir: Path | None = None
    local_count = 0
    if comfy_root is not None:
        root = (comfy_root / scope).resolve()
        if root.is_dir():
            local_dir = root
            for path in root.rglob("*"):
                if path.suffix.lower() not in _IMAGE_EXTS:
                    continue
                rel = path.relative_to(root).as_posix()
                if q and q not in rel.lower():
                    continue
                try:
                    st = path.stat()
                except OSError:
                    continue
                if not stat.S_ISREG(st.st_mode):
                    continue
                seen_rels.add(rel)
                seen_names.add(path.name.lower())
                local_count += 1
                candidates.append((st.st_mtime_ns, rel, root, path, st, None))

    archived_count = 0
    if scope == "output" and archived_items:
        for ts_ns, rel, item in archived_items:
            fname = str(item.get("filename") or Path(rel).name).lower()
            if rel in seen_rels or fname in seen_names:
                continue
            hay = f"{rel} {item.get('promptText', '')}".lower()
            if q and q not in hay:
                continue
            seen_rels.add(rel)
            seen_names.add(fname)
            archived_count += 1
            entry = dict(item)
            entry.pop("promptText", None)
            entry["source"] = "archived"
            candidates.append((ts_ns, rel, None, None, None, entry))

    remote_count = 0
    is_online = bool((active_instance or {}).get("online")) if active_instance is not None else True
    if scope == "output" and bridge is not None and (is_online or lightweight):
        for ts_ns, rel, item in _collect_remote_history_items(
            bridge,
            seen_rels,
            q,
            max_runs=min(limit, 60) if lightweight else 60,
            lightweight=lightweight,
        ):
            remote_count += 1
            candidates.append((ts_ns, rel, None, None, None, item))

    candidates.sort(key=lambda entry: (entry[0], entry[1]), reverse=True)
    total = len(candidates)
    page = candidates[offset : offset + limit]
    items: list[JsonObject] = []
    for _ts, _rel, root, path, st, prebuilt in page:
        if prebuilt is not None:
            items.append(prebuilt)
        elif root is not None and path is not None:
            items.append(_local_item(scope, root, path, st, lightweight=lightweight))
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
) -> tuple[bytes, str, JsonObject]:
    local_file = _resolve_local_file(comfy_root, scope, rel_path)
    clean = _safe_rel(rel_path)
    p = Path(clean)
    sub = "" if p.parent.as_posix() == "." else p.parent.as_posix()
    if local_file is not None and comfy_root is not None:
        root = (comfy_root / scope).resolve()
        item = _local_item(scope, root, local_file)
        mime, _ = mimetypes.guess_type(local_file.name)
        return local_file.read_bytes(), mime or "image/png", item
    if bridge is not None:
        raw, mime = bridge.fetch_view(p.name, sub, scope, base_url=base_url, timeout=remote_timeout)
        thumb_url, image_url = _media_urls(scope, clean)
        size, info = read_image_info_bytes(raw, suffix=p.suffix)
        item: JsonObject = {
            "id": f"{scope}:{clean}",
            "scope": scope,
            "filename": p.name,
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
        return raw, mime, item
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
) -> Path:
    width = max(64, min(512, max_width))
    local_file = _resolve_local_file(comfy_root, scope, rel_path)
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
    base_url = bridge.active_url()
    stamp_key = f"remote:{base_url}:{scope}:{clean}:{width}"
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
    import_bytes: Callable[[bytes], dict[str, Any]],
    max_items: int = 40,
) -> JsonObject:
    """Download recent online ComfyUI output images to local output folder and asset store."""
    hist = bridge.fetch_history(max_items=max_items)
    out_root = (comfy_root / "output").resolve() if comfy_root is not None else None
    synced = 0
    skipped = 0
    entries = _iter_remote_output_images(hist)
    for _idx, fname, sub, rel in entries:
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
            raw, _ = bridge.fetch_view(fname, sub, "output")
        except StudioApiError:
            continue
        if dest is not None:
            atomic_write_bytes(dest, raw)
        import_bytes(raw)
        synced += 1
    return {"syncedCount": synced, "skippedCount": skipped, "totalRemote": len(entries)}


def read_image_metadata(
    scope: str,
    rel_path: str,
    *,
    comfy_root: Path | None = None,
    bridge: ComfyEventBridge | None = None,
) -> JsonObject:
    raw, _, item = read_scoped_bytes(scope, rel_path, comfy_root=comfy_root, bridge=bridge)
    _, info = read_image_info_bytes(raw, suffix=Path(rel_path).suffix)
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
    thumb_url, image_url = _media_urls("input", rel)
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


def upload_input_bytes(
    filename: str,
    data: bytes,
    *,
    bridge: ComfyEventBridge | None = None,
    comfy_root: Path | None = None,
    base_url: str | None = None,
    overwrite: bool = False,
    import_bytes: Callable[[bytes], dict[str, Any]] | None = None,
) -> JsonObject:
    if not data:
        raise StudioApiError("INVALID_QUERY", "上传的图片内容为空。")
    if bridge is not None and base_url is None:
        active = cast(JsonObject, bridge.resolve_instances()["active"])
        if active.get("online") or active.get("kind") == "colab":
            base_url = str(active.get("url") or "") or None
    safe_name = _safe_filename(filename)
    mime = mimetypes.guess_type(safe_name)[0] or "image/png"
    sha256: str | None = None
    asset_thumb_url: str | None = None
    asset_image_url: str | None = None
    if import_bytes is not None:
        asset = import_bytes(data)
        raw_sha = asset.get("sha256")
        if isinstance(raw_sha, str) and raw_sha:
            sha256 = raw_sha
            safe_name = f"asset-{sha256[:16]}{Path(safe_name).suffix}"
            overwrite = True
        raw_thumb = asset.get("thumbUrl")
        if isinstance(raw_thumb, str) and raw_thumb:
            asset_thumb_url = raw_thumb
        raw_img = asset.get("imageUrl")
        if isinstance(raw_img, str) and raw_img:
            asset_image_url = raw_img

    if bridge is not None and base_url:
        uploaded = bridge.upload_image(safe_name, data, mime, base_url=base_url, overwrite=overwrite)
        fname = str(uploaded.get("name") or safe_name)
        sub = str(uploaded.get("subfolder") or "studio")
        rel = f"{sub}/{fname}"
        return _staged_payload(
            rel, fname, sub, sha256=sha256, asset_thumb_url=asset_thumb_url, asset_image_url=asset_image_url
        )
    if comfy_root is None:
        raise StudioApiError("COMFYUI_OFFLINE", "ComfyUI 未连接且未配置本地目录。", status=503)
    target_dir = (comfy_root / "input" / "studio").resolve()
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = (target_dir / safe_name).resolve()
    if dest.exists() and not overwrite:
        dest = target_dir / f"{dest.stem}-{uuid4().hex[:6]}{dest.suffix}"
    atomic_write_bytes(dest, data)
    rel = dest.relative_to((comfy_root / "input").resolve()).as_posix()
    return _staged_payload(
        rel, dest.name, "studio", sha256=sha256, asset_thumb_url=asset_thumb_url, asset_image_url=asset_image_url
    )


def stage_image_to_input(
    scope: str,
    rel_path: str,
    *,
    comfy_root: Path | None = None,
    bridge: ComfyEventBridge | None = None,
    import_bytes: Callable[[bytes], dict[str, Any]] | None = None,
) -> JsonObject:
    raw, _, item = read_scoped_bytes(scope, rel_path, comfy_root=comfy_root, bridge=bridge)
    return upload_input_bytes(
        str(item["filename"]), raw, bridge=bridge, comfy_root=comfy_root, import_bytes=import_bytes
    )


def stage_asset_to_input(
    sha256: str,
    *,
    filename: str | None = None,
    image_path_fn: Callable[[str], Path],
    bridge: ComfyEventBridge | None = None,
    comfy_root: Path | None = None,
    base_url: str | None = None,
    thumb_url_fn: Callable[[str], str] | None = None,
    image_url_fn: Callable[[str], str] | None = None,
) -> JsonObject:
    asset_path = image_path_fn(sha256)
    candidate_ext = Path(filename).suffix.lower() if filename else ""
    if candidate_ext not in _IMAGE_EXTS:
        candidate_ext = asset_path.suffix.lower()
    if candidate_ext not in _IMAGE_EXTS:
        candidate_ext = ".png"
    target_name = f"asset-{sha256[:16]}{candidate_ext}"
    relative_path = f"studio/{target_name}"
    if bridge is not None and base_url and bridge.has_input(base_url, relative_path):
        staged = _staged_payload(relative_path, target_name, "studio")
    else:
        staged = upload_input_bytes(
            target_name,
            asset_path.read_bytes(),
            bridge=bridge,
            comfy_root=comfy_root,
            base_url=base_url,
            overwrite=True,
        )
    staged["sha256"] = sha256
    if thumb_url_fn is not None:
        staged["assetThumbUrl"] = thumb_url_fn(sha256)
    if image_url_fn is not None:
        staged["assetImageUrl"] = image_url_fn(sha256)
    return staged


def delete_local_gallery_image(scope: str, rel_path: str, *, comfy_root: Path | None = None) -> bool:
    target = _resolve_local_file(comfy_root, scope, rel_path)
    if target is None:
        raise StudioApiError("NOT_FOUND", "仅支持删除本地磁盘上的图片文件。", status=404)
    target.unlink()
    return True

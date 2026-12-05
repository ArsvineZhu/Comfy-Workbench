"""Checkpoint and LoRA model catalog merging active ComfyUI /object_info with local metadata/previews."""

from __future__ import annotations

import contextlib
import json
import re
import struct
from collections import Counter
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from threading import RLock
from typing import cast
from urllib.parse import quote

from comfy_studio.paths import atomic_write_json, safe_rel_path
from comfy_studio.studio.types import JsonObject, StudioApiError, is_json_dict, is_object_list

_MODEL_EXTS = frozenset({".safetensors", ".ckpt", ".pt"})
_PREVIEW_SUFFIXES = (
    ".preview.png",
    ".preview.webp",
    ".preview.jpg",
    ".preview.jpeg",
    ".png",
    ".webp",
    ".jpg",
    ".jpeg",
)
_MAX_SAFETENSORS_HEADER = 16 * 1024 * 1024
_CACHE_LOCK = RLock()
_META_CACHE: dict[tuple[str, str, int, int], JsonObject] = {}
_LOADED_CACHE_FILES: set[str] = set()


def _model_roots(kind: str, comfy_root: Path | None) -> list[Path]:
    if kind not in {"lora", "checkpoint"}:
        raise StudioApiError("INVALID_QUERY", "不支持的模型类型。", details={"kind": kind})
    if comfy_root is None:
        return []
    sub = "loras" if kind == "lora" else "checkpoints"
    candidate = (comfy_root / "models" / sub).resolve()
    return [candidate] if candidate.is_dir() else []


def _read_safetensors_metadata(path: Path) -> dict[str, str]:
    try:
        with path.open("rb") as handle:
            len_bytes = handle.read(8)
            if len(len_bytes) < 8:
                return {}
            header_len = int(struct.unpack("<Q", len_bytes)[0])
            if header_len <= 0 or header_len > _MAX_SAFETENSORS_HEADER:
                return {}
            header_raw = handle.read(header_len)
            if len(header_raw) < header_len:
                return {}
        parsed: object = json.loads(header_raw.decode("utf-8"))
    except (OSError, ValueError, UnicodeError, struct.error):
        return {}
    if not is_json_dict(parsed):
        return {}
    raw_meta = parsed.get("__metadata__")
    if not is_json_dict(raw_meta):
        return {}
    return {k: str(v) for k, v in raw_meta.items() if isinstance(v, str | int | float | bool)}


def _extract_top_tags(raw_freq: str | None, limit: int = 32) -> list[JsonObject]:
    if not raw_freq:
        return []
    try:
        parsed: object = json.loads(raw_freq)
    except ValueError:
        return []
    if not is_json_dict(parsed):
        return []
    counts: Counter[str] = Counter()
    for bucket_val in parsed.values():
        if not is_json_dict(bucket_val):
            continue
        for tag, raw_count in bucket_val.items():
            clean = tag.strip().replace("_", " ")
            if clean and isinstance(raw_count, int | float) and not isinstance(raw_count, bool):
                counts[clean] += int(raw_count)
    return [{"tag": tag, "count": count} for tag, count in counts.most_common(limit)]


def _read_sidecar_info(model_path: Path) -> tuple[list[str], str | None]:
    triggers: list[str] = []
    seen: set[str] = set()
    base_model: str | None = None
    candidates = [
        model_path.with_suffix(".civitai.info"),
        Path(f"{model_path}.civitai.info"),
        model_path.with_suffix(".json"),
    ]
    for info_path in candidates:
        if not info_path.is_file():
            continue
        try:
            raw: object = json.loads(info_path.read_text(encoding="utf-8"))
        except (OSError, ValueError, UnicodeError):
            continue
        if not is_json_dict(raw):
            continue
        raw_base = raw.get("baseModel") or raw.get("ss_base_model_version")
        if base_model is None and isinstance(raw_base, str) and raw_base.strip():
            base_model = raw_base.strip()
        raw_words = raw.get("trainedWords")
        if is_object_list(raw_words):
            for entry in raw_words:
                if not isinstance(entry, str):
                    continue
                for part in re.split(r"[,\n]+", entry):
                    clean = part.strip()
                    if clean and clean not in seen:
                        seen.add(clean)
                        triggers.append(clean)
    return triggers, base_model


def find_sidecar_preview(model_path: Path) -> Path | None:
    stem = model_path.with_suffix("")
    for suffix in _PREVIEW_SUFFIXES:
        candidate = Path(f"{stem}{suffix}")
        if candidate.is_file():
            return candidate
    return None


def _ensure_disk_cache_loaded(cache_file: Path | None, scope_key: str) -> None:
    if cache_file is None or not cache_file.is_file():
        return
    with _CACHE_LOCK:
        if scope_key in _LOADED_CACHE_FILES:
            return
        _LOADED_CACHE_FILES.add(scope_key)
    try:
        raw: object = json.loads(cache_file.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError):
        return
    if not is_json_dict(raw):
        return
    entries = raw.get("entries")
    if not is_json_dict(entries):
        return
    loaded: dict[tuple[str, str, int, int], JsonObject] = {}
    for entry in entries.values():
        if not is_json_dict(entry):
            continue
        p = entry.get("resolvedPath")
        mt = entry.get("mtimeNs")
        sz = entry.get("sizeBytes")
        rec = entry.get("record")
        if isinstance(p, str) and type(mt) is int and type(sz) is int and is_json_dict(rec):
            loaded[(scope_key, p, mt, sz)] = dict(rec)
    if loaded:
        with _CACHE_LOCK:
            for k, v in loaded.items():
                _META_CACHE.setdefault(k, v)


def _save_disk_cache(cache_file: Path | None, scope_key: str) -> None:
    if cache_file is None:
        return
    with _CACHE_LOCK:
        scoped = [(k, v) for k, v in _META_CACHE.items() if k[0] == scope_key][-1024:]
        payload_entries: dict[str, JsonObject] = {
            f"{resolved_p}|{mt}|{sz}": {
                "resolvedPath": resolved_p,
                "mtimeNs": mt,
                "sizeBytes": sz,
                "record": rec,
            }
            for (_scope, resolved_p, mt, sz), rec in scoped
        }
    with contextlib.suppress(OSError):
        atomic_write_json(cache_file, {"version": 1, "entries": payload_entries})


def _inspect_model_file(kind: str, path: Path, rel: str, scope_key: str) -> tuple[JsonObject, bool]:
    st = path.stat()
    resolved_str = str(path.resolve())
    key = (scope_key, resolved_str, st.st_mtime_ns, st.st_size)
    with _CACHE_LOCK:
        cached = _META_CACHE.get(key)
    preview = find_sidecar_preview(path)
    if cached is not None:
        record = dict(cached)
        record["id"] = f"{kind}:{rel}"
        record["kind"] = kind
        record["relativePath"] = rel
        if preview is not None:
            record["previewUrl"] = f"/api/studio/media/model-preview?kind={kind}&path={quote(rel)}"
        else:
            record.pop("previewUrl", None)
        return record, False

    meta = _read_safetensors_metadata(path) if path.suffix.lower() == ".safetensors" else {}
    top_tags = _extract_top_tags(meta.get("ss_tag_frequency"))
    sidecar_triggers, sidecar_base = _read_sidecar_info(path)
    base_model = sidecar_base or meta.get("ss_base_model_version") or meta.get("modelspec.architecture")
    title = meta.get("modelspec.title") or meta.get("ss_output_name") or path.stem
    triggers = list(sidecar_triggers)
    if not triggers and top_tags:
        first = top_tags[0].get("tag")
        if isinstance(first, str):
            triggers = [first]

    record: JsonObject = {
        "id": f"{kind}:{rel}",
        "kind": kind,
        "name": str(title),
        "relativePath": rel,
        "triggerWords": triggers,
        "topTags": top_tags,
        "sizeBytes": st.st_size,
        "modifiedAt": st.st_mtime_ns // 1_000_000,
    }
    if isinstance(base_model, str) and base_model:
        record["baseModel"] = base_model
    if preview is not None:
        record["previewUrl"] = f"/api/studio/media/model-preview?kind={kind}&path={quote(rel)}"

    with _CACHE_LOCK:
        _META_CACHE[key] = dict(record)
    return record, True


def _add_source(record: JsonObject, source: str) -> None:
    raw = record.get("sources")
    sources = [str(x) for x in cast(list[object], raw)] if isinstance(raw, list) else []
    if source not in sources:
        sources.append(source)
    record["sources"] = sources


def resolve_model_file(
    kind: str,
    rel_path: str,
    *,
    comfy_root: Path | None = None,
    lora_projects_dir: Path | None = None,
) -> Path:
    try:
        clean, _ = safe_rel_path(rel_path)
    except ValueError as exc:
        raise StudioApiError("INVALID_QUERY", "模型路径无效。", details={"path": rel_path}) from exc
    if kind == "lora" and lora_projects_dir is not None and clean.startswith("projects/"):
        parts = Path(clean).parts
        if len(parts) == 3:
            proj_root = lora_projects_dir.resolve()
            candidate = (proj_root / parts[1] / "04_output" / "checkpoints" / parts[2]).resolve()
            if candidate.is_relative_to(proj_root) and candidate.is_file() and candidate.suffix.lower() in _MODEL_EXTS:
                return candidate
    for root in _model_roots(kind, comfy_root):
        try:
            _, candidate = safe_rel_path(clean, root=root)
        except ValueError:
            candidate = None
        if candidate is not None and candidate.is_file() and candidate.suffix.lower() in _MODEL_EXTS:
            return candidate
        by_name = next(
            (p for p in root.rglob(Path(clean).name) if p.is_file() and p.suffix.lower() in _MODEL_EXTS),
            None,
        )
        if by_name is not None:
            return by_name
    raise StudioApiError("NOT_FOUND", "找不到指定的模型文件。", status=404, details={"path": rel_path})


def _extract_remote_names(kind: str, object_info: Mapping[str, object] | None) -> list[str]:
    if not object_info:
        return []
    node_name, field_name = ("LoraLoader", "lora_name") if kind == "lora" else ("CheckpointLoaderSimple", "ckpt_name")
    node_spec = object_info.get(node_name)
    if not is_json_dict(node_spec):
        return []
    inp = node_spec.get("input")
    req = inp.get("required") if is_json_dict(inp) else None
    spec = req.get(field_name) if is_json_dict(req) else None
    if is_object_list(spec) and spec and is_object_list(spec[0]):
        return [str(x).replace("\\", "/") for x in spec[0] if isinstance(x, str)]
    return []


def extract_remote_catalog_snapshot(
    object_info: Mapping[str, object],
    active_instance: Mapping[str, object] | None = None,
) -> JsonObject:
    """Capture online ComfyUI model names for offline visibility when the instance later sleeps."""
    return {
        "instanceName": str((active_instance or {}).get("name") or ""),
        "kind": str((active_instance or {}).get("kind") or "local"),
        "updatedAt": datetime.now(UTC).isoformat(),
        "lora": _extract_remote_names("lora", object_info),
        "checkpoint": _extract_remote_names("checkpoint", object_info),
    }


def merge_deployed_remote_model(
    existing_cache: Mapping[str, object] | None,
    *,
    session: str,
    filename: str,
    kind: str = "lora",
) -> JsonObject:
    """Insert a newly deployed LoRA/Checkpoint filename into the persisted remote catalog cache."""
    base: JsonObject = dict(existing_cache) if isinstance(existing_cache, Mapping) else {}
    raw_loras = base.get("lora")
    raw_ckpts = base.get("checkpoint")
    loras = [str(x) for x in cast(list[object], raw_loras) if isinstance(x, str)] if isinstance(raw_loras, list) else []
    ckpts = [str(x) for x in cast(list[object], raw_ckpts) if isinstance(x, str)] if isinstance(raw_ckpts, list) else []
    target = ckpts if kind == "checkpoint" else loras
    clean = filename.replace("\\", "/").strip()
    if clean and clean not in target:
        target.append(clean)
    return {
        "instanceName": session or str(base.get("instanceName") or "colab"),
        "kind": "colab",
        "updatedAt": datetime.now(UTC).isoformat(),
        "lora": loras,
        "checkpoint": ckpts,
    }


def _scan_lora_outputs(
    lora_projects_dir: Path | None, *, scope_key: str, dirty_ref: list[bool]
) -> dict[str, JsonObject]:
    by_name: dict[str, JsonObject] = {}
    if lora_projects_dir is None or not lora_projects_dir.is_dir():
        return by_name
    for proj_dir in sorted(lora_projects_dir.iterdir()):
        if not proj_dir.is_dir():
            continue
        ckpt_dir = proj_dir / "04_output" / "checkpoints"
        if not ckpt_dir.is_dir():
            continue
        for ckpt in sorted(ckpt_dir.glob("*.safetensors")):
            if not ckpt.is_file():
                continue
            rel = f"projects/{proj_dir.name}/{ckpt.name}"
            item, inspected = _inspect_model_file("lora", ckpt, rel, scope_key)
            if inspected:
                dirty_ref[0] = True
            item["projectName"] = proj_dir.name
            by_name.setdefault(ckpt.name.lower(), item)
    return by_name


def _stub_remote_item(kind: str, rel: str, base: JsonObject | None = None) -> JsonObject:
    if base is not None:
        merged = dict(base)
        merged["id"] = f"{kind}:{rel}"
        merged["relativePath"] = rel
        return merged
    return {
        "id": f"{kind}:{rel}",
        "kind": kind,
        "name": Path(rel).stem,
        "relativePath": rel,
        "triggerWords": [],
        "topTags": [],
        "sizeBytes": 0,
        "modifiedAt": 0,
    }


def list_models(
    kind: str,
    *,
    query: str = "",
    comfy_root: Path | None = None,
    object_info: Mapping[str, object] | None = None,
    cache_file: Path | None = None,
    active_instance: Mapping[str, object] | None = None,
    remote_cache: Mapping[str, object] | None = None,
    lora_projects_dir: Path | None = None,
) -> JsonObject:
    if kind not in {"lora", "checkpoint"}:
        raise StudioApiError("INVALID_QUERY", "不支持的模型类型。", details={"kind": kind})
    scope_key = str(cache_file.resolve()) if cache_file is not None else ""
    _ensure_disk_cache_loaded(cache_file, scope_key)
    dirty_ref = [False]
    q = query.strip().lower()
    seen: dict[str, JsonObject] = {}
    local_by_name: dict[str, JsonObject] = {}
    local_roots = _model_roots(kind, comfy_root)

    for root in local_roots:
        for path in sorted(root.rglob("*")):
            if not path.is_file() or path.suffix.lower() not in _MODEL_EXTS:
                continue
            rel = path.relative_to(root).as_posix()
            item, inspected = _inspect_model_file(kind, path, rel, scope_key)
            if inspected:
                dirty_ref[0] = True
            item["availableLocally"] = True
            item["availableOnActive"] = False
            _add_source(item, "local")
            local_by_name.setdefault(path.name.lower(), item)
            if rel not in seen:
                seen[rel] = item
    local_count = len(seen)

    output_by_name = _scan_lora_outputs(
        lora_projects_dir if kind == "lora" else None, scope_key=scope_key, dirty_ref=dirty_ref
    )
    for name_key in output_by_name:
        if name_key in local_by_name:
            _add_source(local_by_name[name_key], "lora_output")

    if dirty_ref[0]:
        _save_disk_cache(cache_file, scope_key)

    remote_names = _extract_remote_names(kind, object_info)
    active_kind = str((active_instance or {}).get("kind") or "local")
    remote_source = "local" if active_kind == "local" else "remote"
    for remote_rel in remote_names:
        name_key = Path(remote_rel).name.lower()
        existing = seen.get(remote_rel) or local_by_name.get(name_key)
        if existing is not None and remote_rel in seen:
            existing["availableOnActive"] = True
            _add_source(existing, remote_source)
            continue
        rich = local_by_name.get(name_key) or output_by_name.get(name_key)
        merged = _stub_remote_item(kind, remote_rel, rich)
        merged["availableLocally"] = name_key in local_by_name or name_key in output_by_name
        merged["availableOnActive"] = True
        if name_key in local_by_name:
            _add_source(merged, "local")
        if name_key in output_by_name:
            _add_source(merged, "lora_output")
        _add_source(merged, remote_source)
        seen[remote_rel] = merged

    cached_names_raw = remote_cache.get(kind) if remote_cache is not None else None
    cached_names = (
        [str(x).replace("\\", "/") for x in cast(list[object], cached_names_raw) if isinstance(x, str)]
        if isinstance(cached_names_raw, list)
        else []
    )
    is_active_online = bool((active_instance or {}).get("online")) and object_info is not None
    if not is_active_online:
        for cached_rel in cached_names:
            name_key = Path(cached_rel).name.lower()
            existing = seen.get(cached_rel) or local_by_name.get(name_key)
            if existing is not None:
                _add_source(existing, "remote_cached")
                continue
            rich = output_by_name.get(name_key)
            merged = _stub_remote_item(kind, cached_rel, rich)
            merged["availableLocally"] = name_key in output_by_name
            merged["availableOnActive"] = False
            if name_key in output_by_name:
                _add_source(merged, "lora_output")
            _add_source(merged, "remote_cached")
            seen[cached_rel] = merged

    seen_names_lower = {Path(str(it.get("relativePath") or "")).name.lower() for it in seen.values()}
    for name_key, out_item in output_by_name.items():
        if name_key in seen_names_lower:
            continue
        item_copy = dict(out_item)
        item_copy["availableLocally"] = True
        item_copy["availableOnActive"] = False
        _add_source(item_copy, "lora_output")
        seen[str(item_copy["relativePath"])] = item_copy

    items: list[JsonObject] = []
    for item in seen.values():
        haystack = f"{item.get('relativePath', '')} {item.get('name', '')}".lower()
        if not q or q in haystack:
            items.append(item)
    items.sort(key=lambda x: str(x.get("relativePath", "")).lower())

    source_info: JsonObject = {
        "localDir": str(local_roots[0]) if local_roots else None,
        "localCount": local_count,
        "loraOutputCount": len(output_by_name),
        "activeInstance": (
            {
                "name": str(active_instance.get("name") or ""),
                "kind": active_kind,
                "online": bool(active_instance.get("online")),
                "count": len(remote_names),
            }
            if active_instance is not None
            else None
        ),
        "remoteCache": (
            {
                "instanceName": str(remote_cache.get("instanceName") or ""),
                "updatedAt": str(remote_cache.get("updatedAt") or ""),
                "count": len(cached_names),
            }
            if remote_cache is not None
            else None
        ),
    }
    return {"items": items, "total": len(items), "sourceInfo": source_info}

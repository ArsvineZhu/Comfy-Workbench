"""LoRA raw-directory synchronization, batch import, exclusion, and structured audit caching."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any, cast

from PIL import Image

from comfy_kit.types import as_opt_table
from comfy_studio.assets.models import AssetRecord, LoraProjectItem
from comfy_studio.assets.store import AssetStore
from comfy_studio.lora import colab_ops
from comfy_studio.lora.audit import cleaned_general_tags, inspect_images, run_audit, write_audit_report
from comfy_studio.lora.audit_data import build_audit_data
from comfy_studio.lora.masks import load_watermark_masks
from comfy_studio.lora.project import (
    IMAGE_SUFFIXES,
    ProjectPaths,
    atomic_write_json,
    atomic_write_text,
    build_blacklist,
    discover_raw_images,
    is_excluded,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
    persist_project_target_steps,
)

from .prompt_store import now
from .routes_core import StudioContext, validate_sha

_SAFE_FILE_RE = re.compile(r"[^a-zA-Z0-9._-]+")


def slug(value: str) -> str:
    reserved = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
    if (
        not re.fullmatch(r"[a-zA-Z0-9._-]+", value)
        or value in {".", ".."}
        or value.endswith(".")
        or value.split(".")[0].upper() in reserved
    ):
        raise ValueError("Invalid project or group name")
    return value


def sync_raw_dir(ctx: StudioContext, project_name: str, root: Path) -> int:
    """Ensure SQLite assets and lora_project_items reflect all images on disk in 01_raw/."""
    paths = ProjectPaths(root.resolve())
    raw_root = paths.raw_dir.resolve()
    raw_images = discover_raw_images(root)
    exclude_set = load_exclude_set(root)
    disk_by_sha = {item.sha256: item for item in raw_images}

    with ctx.lock, AssetStore(ctx.db_path) as store:
        existing_items = {item.sha256: item for item in store.list_lora_items(project_name)}
        timestamp = now()
        for item in raw_images:
            existing_asset = store.get_asset(item.sha256)
            path_missing = (
                existing_asset is not None and not ctx.resolve_stored_path(existing_asset.source_path).is_file()
            )
            if existing_asset is None or path_missing:
                try:
                    with Image.open(item.path) as opened:
                        opened.load()
                        w, h = opened.size
                        fmt = (opened.format or "").upper()
                except (OSError, ValueError):
                    w, h, fmt = 0, 0, ""
                mime = Image.MIME.get(fmt, "application/octet-stream")
                store.upsert_asset(
                    AssetRecord(
                        item.sha256,
                        ctx.to_stored_path(item.path),
                        w,
                        h,
                        mime,
                        item.size_bytes,
                        existing_asset.created_at if existing_asset is not None else timestamp,
                        timestamp,
                    )
                )
            excluded = is_excluded(item.rel_path, exclude_set)
            prev = existing_items.get(item.sha256)
            if prev is None or prev.group_folder != item.group_folder or prev.excluded != excluded:
                store.upsert_lora_item(
                    LoraProjectItem(
                        project_name,
                        item.sha256,
                        item.group_folder,
                        prev.caption_override if prev else None,
                        excluded,
                        timestamp,
                    )
                )

        stale_shas = [sha for sha in existing_items if sha not in disk_by_sha]
        for sha in stale_shas:
            store.delete_lora_item(project_name, sha)
            asset = store.get_asset(sha)
            if asset is None or store.is_asset_referenced(sha):
                continue
            resolved = ctx.resolve_stored_path(asset.source_path).resolve()
            if not resolved.is_file() and resolved.is_relative_to(raw_root):
                store.delete_asset(sha)

    if set(existing_items) != set(disk_by_sha) or _cached_audit_count_stale(paths, len(raw_images)):
        audit_data_file(paths).unlink(missing_ok=True)
        paths.audit_report_file.unlink(missing_ok=True)

    return len(raw_images)


def _cached_audit_count_stale(paths: ProjectPaths, raw_count: int) -> bool:
    data_file = audit_data_file(paths)
    if not data_file.is_file():
        return False
    try:
        loaded: object = json.loads(data_file.read_text(encoding="utf-8"))
        summary = as_opt_table(cast(dict[object, object], loaded).get("summary")) if isinstance(loaded, dict) else None
        return summary is None or summary.get("totalRaw") != raw_count
    except (OSError, ValueError):
        return True


def audit_data_file(paths: ProjectPaths) -> Path:
    return paths.reports_dir / "audit_data.json"


def run_and_cache_audit(root: Path) -> tuple[str, dict[str, Any]]:
    cfg = load_project_config(root)
    paths = ProjectPaths(root.resolve())
    audits, report_path = run_audit(root)
    raw_tags = load_raw_tags_cache(root)
    data = build_audit_data(audits, raw_tags, cfg)
    atomic_write_json(audit_data_file(paths), data, indent=2)
    return report_path.read_text(encoding="utf-8"), data


def load_cached_audit(root: Path) -> tuple[str, dict[str, Any] | None]:
    paths = ProjectPaths(root.resolve())
    report = paths.audit_report_file.read_text(encoding="utf-8") if paths.audit_report_file.is_file() else ""
    data_file = audit_data_file(paths)
    if data_file.is_file():
        try:
            loaded: object = json.loads(data_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                return report, cast(dict[str, Any], loaded)
        except (OSError, ValueError):
            pass
    if report:
        cfg = load_project_config(root)
        audits = inspect_images(discover_raw_images(root), load_exclude_set(root))
        data = build_audit_data(audits, load_raw_tags_cache(root), cfg)
        atomic_write_json(data_file, data, indent=2)
        return report, data
    return report, None


def import_batch_files(ctx: StudioContext, project_name: str, root: Path, files: list[dict[str, Any]]) -> int:
    paths = ProjectPaths(root.resolve())
    paths.raw_dir.mkdir(parents=True, exist_ok=True)
    imported = 0
    for entry in files:
        raw_name = Path(str(entry.get("filename") or "image.png")).name
        suffix = Path(raw_name).suffix.lower()
        if suffix not in IMAGE_SUFFIXES:
            raise ValueError(f"Unsupported image format: {raw_name}")
        group = slug(str(entry.get("groupFolder") or "default"))
        target_dir = (paths.raw_dir / group).resolve()
        if target_dir.parent != paths.raw_dir.resolve():
            raise ValueError("Group folder escapes 01_raw")
        target_dir.mkdir(parents=True, exist_ok=True)
        encoded = str(entry.get("imageBase64", "")).split(",", 1)[-1]
        data = base64.b64decode(encoded, validate=True)
        with Image.open(io.BytesIO(data)) as img:
            img.load()
        stem = _SAFE_FILE_RE.sub("_", Path(raw_name).stem).strip("._-") or "image"
        sha = hashlib.sha256(data).hexdigest()
        target = (target_dir / f"{stem}{suffix}").resolve()
        if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() != sha:
            target = (target_dir / f"{stem}_{sha[:8]}{suffix}").resolve()
        if target.parent != target_dir:
            raise ValueError("Image filename escapes group directory")
        target.write_bytes(data)
        imported += 1
    sync_raw_dir(ctx, project_name, root)
    return imported


def toggle_exclude_rel_path(
    ctx: StudioContext, project_name: str, root: Path, rel_path: str, excluded: bool
) -> dict[str, Any]:
    paths = ProjectPaths(root.resolve())
    raw_norm = rel_path.strip().replace("\\", "/")
    if not raw_norm or raw_norm.startswith("/") or ".." in Path(raw_norm).parts:
        raise ValueError("Invalid relative path")
    norm = raw_norm.removeprefix("./")
    if not norm or ".." in Path(norm).parts:
        raise ValueError("Invalid relative path")
    lines = paths.exclude_file.read_text(encoding="utf-8").splitlines() if paths.exclude_file.is_file() else []
    filtered = [
        line
        for line in lines
        if line.split("#", 1)[0].strip().replace("\\", "/").removeprefix("./").casefold() != norm.casefold()
    ]
    if excluded:
        filtered.append(norm)
    atomic_write_text(paths.exclude_file, "\n".join(filtered).rstrip() + "\n")
    sync_raw_dir(ctx, project_name, root)
    cfg = load_project_config(root)
    audits = inspect_images(discover_raw_images(root), load_exclude_set(root))
    raw_tags = load_raw_tags_cache(root)
    report_path = write_audit_report(root, audits, raw_tags, cfg)
    data = build_audit_data(audits, raw_tags, cfg)
    atomic_write_json(audit_data_file(paths), data, indent=2)
    return {"auditReport": report_path.read_text(encoding="utf-8"), "auditData": data}


def parse_caption_tags(caption: str) -> list[str]:
    """Split a comma-separated caption string into trimmed non-empty tags."""
    return [part.strip() for part in caption.split(",") if part.strip()]


def build_project_item_views(ctx: StudioContext, name: str, root: Path) -> list[dict[str, Any]]:
    """Build serialized LoRA item dicts with cleaned effective tags and full tag counts."""
    cfg = load_project_config(root)
    blacklist = build_blacklist(cfg)
    rel_by_sha = {item.sha256: item.rel_path for item in discover_raw_images(root)}
    raw_tags = load_raw_tags_cache(root)
    watermark_masks = load_watermark_masks(root)
    with ctx.lock, AssetStore(ctx.db_path) as store:
        items = store.list_lora_items(name)
    output: list[dict[str, Any]] = []
    for item in items:
        if item.caption_override is not None:
            effective = parse_caption_tags(item.caption_override)
        else:
            entry = as_opt_table(raw_tags.get(item.sha256)) or {}
            categories = as_opt_table(entry.get("categories")) or {}
            effective = cleaned_general_tags(categories, cfg, blacklist)
        output.append(
            {
                "sha256": item.sha256,
                "relPath": rel_by_sha.get(item.sha256, ""),
                "groupFolder": item.group_folder,
                "captionOverride": item.caption_override,
                "excluded": item.excluded,
                "imageUrl": ctx.image_url(item.sha256),
                "tagsPreview": effective[:12],
                "tags": effective,
                "tagCount": len(effective),
                "maskRects": [rect.to_dict() for rect in watermark_masks.get(item.sha256, ())],
            }
        )
    return output


def sync_prepared_captions(ctx: StudioContext, name: str, root: Path) -> int:
    """Re-write already-prepared dataset .txt files to match current config and caption overrides."""
    paths = ProjectPaths(root.resolve())
    if not (paths.dataset_manifest_file.is_file() and paths.dataset_subset_dir.is_dir()):
        return 0
    manifest: object = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        return 0
    raw_items = cast(dict[str, object], manifest).get("items")
    if not isinstance(raw_items, list):
        return 0
    raw_tags = load_raw_tags_cache(root)
    cfg = load_project_config(root)
    blacklist = build_blacklist(cfg)
    with ctx.lock, AssetStore(ctx.db_path) as store:
        overrides = {
            item.sha256: item.caption_override
            for item in store.list_lora_items(name)
            if item.caption_override is not None
        }
    subset_root = paths.dataset_subset_dir.resolve()
    updated = 0
    for raw_entry in cast(list[object], raw_items):
        if not isinstance(raw_entry, dict):
            continue
        entry = cast(dict[str, object], raw_entry)
        sha = str(entry.get("sha256") or "")
        stem = slug(str(entry.get("dataset_stem") or ""))
        target = (paths.dataset_subset_dir / f"{stem}.txt").resolve()
        if target.parent != subset_root or not target.is_file():
            continue
        if sha in overrides:
            text_val = overrides[sha].strip()
            atomic_write_text(target, (text_val + "\n") if text_val else "")
            updated += 1
        elif sha in raw_tags:
            cats = as_opt_table(raw_tags[sha].get("categories")) or {}
            tags = cleaned_general_tags(cats, cfg, blacklist)
            atomic_write_text(target, (", ".join(tags) + "\n") if tags else "")
            updated += 1
    return updated


def update_item_caption(
    ctx: StudioContext,
    name: str,
    root: Path,
    sha_raw: str,
    caption_override: str | None,
) -> dict[str, Any]:
    """Update or clear a single LoRA image's captionOverride and sync prepared dataset .txt if present."""
    sha = validate_sha(sha_raw)
    override = None if caption_override is None else ", ".join(parse_caption_tags(caption_override))
    with ctx.lock:
        with AssetStore(ctx.db_path) as store:
            prev = next((item for item in store.list_lora_items(name) if item.sha256 == sha), None)
            if prev is None:
                raise FileNotFoundError("LoRA item not found")
            store.upsert_lora_item(LoraProjectItem(name, sha, prev.group_folder, override, prev.excluded, now()))
        with closing(sqlite3.connect(ctx.db_path)) as db, db:
            db.execute("UPDATE lora_projects SET updated_at=? WHERE name=?", (now(), name))
    sync_prepared_captions(ctx, name, root)
    return {"ok": True, "sha256": sha, "captionOverride": override}


def run_lora_colab_action(
    ctx: StudioContext, name: str, root: Path, action: str, body: dict[str, Any]
) -> dict[str, Any]:
    session = str(body.get("session") or "").strip()
    if not session:
        raise ValueError("Missing Colab session name")
    preset = str(body.get("preset") or "locon")
    if action == "push":

        def _push(log: Any, stop_event: Any) -> dict[str, Any]:
            log("正在同步 LoRA 工具链…")
            colab_ops.colab_sync(session=session)
            colab_ops.colab_init(session=session, project=name, preset=preset)
            out = colab_ops.colab_push_dataset(
                session=session,
                project=name,
                local_project_dir=root,
                cancel_event=stop_event,
            )
            return {"output": out}

        return {"job": ctx.jobs.start("lora-push", f"推送 {name} 数据集到 {session}", _push)}
    if action == "setup":
        return {
            "job": ctx.jobs.start(
                "lora-setup",
                f"初始化 {session} 训练环境",
                lambda _log, _stop: {"output": colab_ops.colab_setup(session=session)},
            )
        }
    if action == "train":
        steps = int(body["targetSteps"]) if body.get("targetSteps") is not None else None
        resume = bool(body.get("resume", False))
        proj_cfg = load_project_config(root)
        if steps is not None and steps != proj_cfg.target_steps:
            persist_project_target_steps(root, steps)
        return {
            "job": ctx.jobs.start(
                "lora-train",
                f"Colab 训练 {name} ({session})",
                lambda _log, stop_event: {
                    "output": colab_ops.colab_train(
                        session=session,
                        project=name,
                        preset=cast(str | None, body.get("preset")),
                        resume=resume,
                        target_steps=steps,
                        base_model=proj_cfg.base_model,
                        cancel_event=stop_event,
                        log_fn=None,
                    )
                },
            )
        }
    if action == "deploy":
        ckpt = cast(str | None, body.get("checkpointName"))
        return {
            "job": ctx.jobs.start(
                "lora-deploy",
                f"部署 {name} 权重到 ComfyUI",
                lambda _log, _stop: {
                    "output": colab_ops.colab_deploy_lora(session=session, project=name, checkpoint_name=ckpt)
                },
            )
        }
    raise NotImplementedError("Route not found")

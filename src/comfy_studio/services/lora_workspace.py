"""LoRA project CRUD, raw-directory sync, structured audit cache, and caption management."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from PIL import Image

from comfy_kit.types import as_opt_table
from comfy_studio.assets.models import AssetRecord, LoraProjectItem, LoraProjectRecord
from comfy_studio.db import utc_now_iso
from comfy_studio.image_regions import MaskRect, intersection_over_union
from comfy_studio.lora.audit import cleaned_general_tags, inspect_images, write_audit_bundle
from comfy_studio.lora.masks import load_watermark_masks
from comfy_studio.lora.project import (
    ProjectPaths,
    RawImage,
    atomic_write_json,
    atomic_write_text,
    build_blacklist,
    discover_raw_images,
    init_project,
    is_excluded,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
    update_project_toml_keys,
)
from comfy_studio.lora.quick_tags import serialize_quick_tag_groups
from comfy_studio.studio.media.models import merge_deployed_remote_model
from comfy_studio.studio.types import is_json_dict

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext

_SHA256_RE = re.compile(r"[0-9a-f]{64}")


def _validate_sha(value: str) -> str:
    if not _SHA256_RE.fullmatch(value):
        raise ValueError("Invalid SHA-256 asset ID")
    return value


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


def project_path(ctx: StudioContext, name: str) -> Path:
    root = (ctx.data_dir / "lora_projects").resolve()
    if root.parent != ctx.data_dir.resolve():
        raise ValueError("Project directory escapes data directory")
    path = (root / slug(name)).resolve()
    if path.parent != root:
        raise ValueError("Project path escapes workspace")
    return path


def serialize_project(root: Path, record: LoraProjectRecord, item_count: int) -> dict[str, Any]:
    cfg = load_project_config(root)
    return {
        "name": record.name,
        "preset": record.preset,
        "baseModel": record.base_model,
        "predictionType": cfg.prediction_type,
        "triggerWord": record.trigger_word,
        "targetSteps": cfg.target_steps,
        "generalThreshold": cfg.general_threshold,
        "extraBlacklist": list(cfg.extra_blacklist),
        "keepTags": list(cfg.keep_tags),
        "networkDim": cfg.network_dim,
        "networkAlpha": cfg.network_alpha,
        "convDim": cfg.conv_dim,
        "convAlpha": cfg.conv_alpha,
        "unetLr": cfg.unet_lr,
        "quickTagGroups": serialize_quick_tag_groups(cfg.quick_tag_groups),
        "itemCount": item_count,
        "updatedAt": record.updated_at,
    }


def project_info(ctx: StudioContext, name: str) -> dict[str, Any]:
    root = project_path(ctx, name)
    with ctx.lock:
        record = ctx.asset_store.get_lora_project(name)
        if record is None:
            raise FileNotFoundError("LoRA project not found")
        count = ctx.asset_store.count_lora_items(name)
    return serialize_project(root, record, count)


def require_project_path(ctx: StudioContext, name: str) -> Path:
    if ctx.asset_store.get_lora_project(name) is None:
        raise FileNotFoundError("LoRA project not found")
    return project_path(ctx, name)


def create_project(ctx: StudioContext, body: dict[str, Any]) -> dict[str, Any]:
    name = slug(str(body["name"]))
    preset = str(body.get("preset", "locon"))
    if preset not in {"lora", "locon"}:
        raise ValueError("Preset must be lora or locon")
    base_model = str(body.get("baseModel") or "waiIllustriousSDXL_v170.safetensors").strip()
    pred_raw = body.get("predictionType")
    prediction_type = str(pred_raw).strip() if pred_raw is not None else None
    trigger = str(body.get("triggerWord", ""))
    root = project_path(ctx, name)
    with ctx.lock:
        if root.exists():
            raise FileExistsError("LoRA project already exists")
        init_project(root, name=name, preset=preset, base_model=base_model, prediction_type=prediction_type)
        update_project_toml_keys(root, {"trigger_word": json.dumps(trigger, ensure_ascii=False)})
        cfg = load_project_config(root)
        timestamp = utc_now_iso()
        ctx.asset_store.upsert_lora_project(
            LoraProjectRecord(name, preset, cfg.base_model, trigger, timestamp, timestamp)
        )
    return project_info(ctx, name)


def list_projects(ctx: StudioContext) -> list[dict[str, Any]]:
    with ctx.lock:
        rows = ctx.asset_store.list_lora_projects()
    return [serialize_project(project_path(ctx, record.name), record, count) for record, count in rows]


def audit_data_file(paths: ProjectPaths) -> Path:
    return paths.reports_dir / "audit_data.json"


def invalidate_cached_audit(paths: ProjectPaths) -> None:
    """Remove cached audit reports after raw dataset mutations."""
    audit_data_file(paths).unlink(missing_ok=True)
    paths.audit_report_file.unlink(missing_ok=True)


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


def sync_raw_dir(ctx: StudioContext, project_name: str, root: Path) -> list[RawImage]:
    """Ensure SQLite assets and lora_project_items reflect all images on disk in 01_raw/."""
    paths = ProjectPaths(root.resolve())
    raw_root = paths.raw_dir.resolve()
    raw_images = discover_raw_images(root)
    exclude_set = load_exclude_set(root)
    disk_by_sha = {item.sha256: item for item in raw_images}

    with ctx.lock:
        store = ctx.asset_store
        existing_items = {item.sha256: item for item in store.list_lora_items(project_name)}
        assets = store.get_assets(disk_by_sha.keys() | existing_items.keys())
        timestamp = utc_now_iso()
        for item in raw_images:
            existing_asset = assets.get(item.sha256)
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
                asset = AssetRecord(
                    item.sha256,
                    ctx.to_stored_path(item.path),
                    w,
                    h,
                    mime,
                    item.size_bytes,
                    existing_asset.created_at if existing_asset is not None else timestamp,
                    timestamp,
                )
                store.upsert_asset(asset)
                assets[item.sha256] = asset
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
            asset = assets.get(sha)
            if asset is None or store.is_asset_referenced(sha):
                continue
            resolved = ctx.resolve_stored_path(asset.source_path).resolve()
            if not resolved.is_file() and resolved.is_relative_to(raw_root):
                store.delete_asset(sha)

    if set(existing_items) != set(disk_by_sha) or _cached_audit_count_stale(paths, len(raw_images)):
        invalidate_cached_audit(paths)

    return raw_images


def run_and_cache_audit(
    root: Path, *, caption_overrides: Mapping[str, str] | None = None
) -> tuple[str, dict[str, Any]]:
    cfg = load_project_config(root)
    paths = ProjectPaths(root.resolve())
    audits = inspect_images(discover_raw_images(root), load_exclude_set(root))
    raw_tags = load_raw_tags_cache(root)
    report_path, data = write_audit_bundle(root, audits, raw_tags, cfg, caption_overrides=caption_overrides)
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
    return report, None


def parse_caption_tags(caption: str) -> list[str]:
    """Split a comma-separated caption string into trimmed non-empty tags."""
    return [part.strip() for part in caption.split(",") if part.strip()]


def infer_top_rating(categories: Mapping[str, object]) -> str | None:
    """Return the highest-scoring rating key from PixAI categories, or None if absent."""
    raw_rating = categories.get("rating")
    if not isinstance(raw_rating, dict):
        return None
    best_key: str | None = None
    best_score = -1.0
    for key, val in cast(dict[object, object], raw_rating).items():
        if isinstance(val, int | float) and not isinstance(val, bool):
            score = float(val)
            name = str(key).strip().lower()
            if name and (score > best_score or (score == best_score and (best_key is None or name < best_key))):
                best_score = score
                best_key = name
    return best_key


def load_caption_overrides(ctx: StudioContext, project_name: str) -> dict[str, str]:
    """Return stored per-image caption overrides keyed by SHA-256 for a LoRA project."""
    with ctx.lock:
        return {
            item.sha256: item.caption_override
            for item in ctx.asset_store.list_lora_items(project_name)
            if item.caption_override is not None
        }


def build_project_item_views(
    ctx: StudioContext, name: str, root: Path, raw_images: list[RawImage]
) -> list[dict[str, Any]]:
    """Build serialized LoRA item dicts with cleaned effective tags and full tag counts."""
    cfg = load_project_config(root)
    blacklist = build_blacklist(cfg)
    rel_by_sha = {item.sha256: item.rel_path for item in raw_images}
    raw_tags = load_raw_tags_cache(root)
    watermark_masks = load_watermark_masks(root)
    with ctx.lock:
        items = ctx.asset_store.list_lora_items(name)
        candidates_by_sha = ctx.asset_store.get_watermark_candidates_many(item.sha256 for item in items)
    output: list[dict[str, Any]] = []
    for item in items:
        saved_regions = watermark_masks.get(item.sha256, ())
        candidates = candidates_by_sha.get(item.sha256, [])
        pending_candidates = sum(
            all(
                intersection_over_union(MaskRect(c["x"], c["y"], c["w"], c["h"]), rect) < 0.45 for rect in saved_regions
            )
            for c in candidates
        )
        entry = as_opt_table(raw_tags.get(item.sha256)) or {}
        categories = as_opt_table(entry.get("categories")) or {}
        rating = infer_top_rating(categories)
        auto_tags = cleaned_general_tags(categories, cfg, blacklist)
        effective = parse_caption_tags(item.caption_override) if item.caption_override is not None else list(auto_tags)
        output.append(
            {
                "sha256": item.sha256,
                "relPath": rel_by_sha.get(item.sha256, ""),
                "groupFolder": item.group_folder,
                "captionOverride": item.caption_override,
                "excluded": item.excluded,
                "rating": rating,
                "imageUrl": ctx.image_url(item.sha256),
                "tagsPreview": effective[:12],
                "tags": effective,
                "autoTags": auto_tags,
                "tagCount": len(effective),
                "maskRects": [rect.to_dict() for rect in watermark_masks.get(item.sha256, ())],
                "watermarkCandidates": pending_candidates,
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
    overrides = load_caption_overrides(ctx, name)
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
    sha = _validate_sha(sha_raw)
    override = None if caption_override is None else ", ".join(parse_caption_tags(caption_override))
    with ctx.lock:
        prev = ctx.asset_store.get_lora_item(name, sha)
        if prev is None:
            raise FileNotFoundError("LoRA item not found")
        ts = utc_now_iso()
        ctx.asset_store.upsert_lora_item(LoraProjectItem(name, sha, prev.group_folder, override, prev.excluded, ts))
        ctx.asset_store.touch_lora_project(name, ts)
    sync_prepared_captions(ctx, name, root)
    return {"ok": True, "sha256": sha, "captionOverride": override}


def record_deployed_remote_models(ctx: StudioContext, session: str, deploy_output: str) -> None:
    """Persist deployed LoRA filenames from Colab deploy logs into Studio's remote catalog cache."""
    deployed_names: list[str] = []
    for line in deploy_output.splitlines():
        if line.startswith("DEPLOYED "):
            fname = Path(line[len("DEPLOYED ") :].strip()).name
            if fname and fname not in deployed_names:
                deployed_names.append(fname)
    if not deployed_names:
        return
    with ctx.lock:
        raw_existing = ctx.studio_store.remote_catalog("colab", session)
        merged = raw_existing if is_json_dict(raw_existing) else None
        for fname in deployed_names:
            merged = merge_deployed_remote_model(merged, session=session, filename=fname, kind="lora")
        if merged is not None:
            ctx.studio_store.save_remote_catalog("colab", session, merged)

"""LoRA dataset mutations: import, exclude, delete, masks, batch captions, tagging, and prepare."""

from __future__ import annotations

import hashlib
import json
import math
import re
import shutil
import tomllib
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from PIL import Image

from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.types import as_opt_table
from comfy_studio.assets.models import LoraProjectItem
from comfy_studio.db import utc_now_iso
from comfy_studio.image_regions import parse_mask_rects
from comfy_studio.lora.audit import cleaned_general_tags, inspect_images
from comfy_studio.lora.masks import (
    load_watermark_masks,
    prune_watermark_masks,
    set_image_watermark_masks,
)
from comfy_studio.lora.prepare import run_prepare
from comfy_studio.lora.project import (
    IMAGE_SUFFIXES,
    ProjectPaths,
    atomic_write_json,
    build_blacklist,
    discover_raw_images,
    is_excluded,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
    normalize_raw_rel_path,
    normalize_tag,
    update_exclude_file,
)
from comfy_studio.lora.tagger import run_lora_tagging
from comfy_studio.paths import atomic_output
from comfy_studio.vision.cloud_vision import run_colab_vision_batch

from . import lora_workspace as ws

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext

_SAFE_FILE_RE = re.compile(r"[^a-zA-Z0-9._-]+")
_SHA256_RE = re.compile(r"[0-9a-f]{64}")


def _validate_sha(value: str) -> str:
    if not _SHA256_RE.fullmatch(value):
        raise ValueError("Invalid SHA-256 asset ID")
    return value


def _prune_empty_dirs(start_dir: Path, raw_root: Path) -> None:
    cur = start_dir
    while cur != raw_root and cur.is_relative_to(raw_root) and cur.is_dir():
        if any(cur.iterdir()):
            break
        cur.rmdir()
        cur = cur.parent


def add_item(ctx: StudioContext, name: str, body: dict[str, Any]) -> None:
    ws.project_info(ctx, name)
    sha = _validate_sha(str(body["sha256"]))
    group = ws.slug(str(body.get("groupFolder") or "default"))
    root = ws.project_path(ctx, name)
    paths = ProjectPaths(root)
    folder = (paths.raw_dir / group).resolve()
    if folder.parent != paths.raw_dir.resolve():
        raise ValueError("Group path escapes workspace")
    with ctx.lock:
        store = ctx.asset_store
        asset = store.get_asset(sha)
        if asset is None:
            raise FileNotFoundError("Asset not found")
        source = ctx.resolve_stored_path(asset.source_path)
        if source.suffix.lower() not in IMAGE_SUFFIXES:
            raise ValueError("Unsupported LoRA image format")
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / f"{sha}{source.suffix.lower()}"
        if target.resolve().parent != folder:
            raise ValueError("Image path escapes workspace")
        previous = store.get_lora_item(name, sha)
        to_unexclude = [f"{group}/{target.name}"]
        if previous and previous.group_folder != group:
            to_unexclude.append(f"{ws.slug(previous.group_folder)}/{target.name}")
            old_dir = (paths.raw_dir / ws.slug(previous.group_folder)).resolve()
            if old_dir.parent != paths.raw_dir.resolve():
                raise ValueError("Group path escapes workspace")
            for old in old_dir.glob(f"{sha}.*"):
                if old.is_file():
                    old.unlink()
        if source.resolve() != target.resolve():
            shutil.copyfile(source, target)
        update_exclude_file(root, to_unexclude, exclude=False)
        if body.get("excluded", False):
            update_exclude_file(root, [f"{group}/{target.name}"], exclude=True)
        caption = body.get("captionOverride")
        ts = utc_now_iso()
        store.upsert_lora_item(
            LoraProjectItem(
                name,
                sha,
                group,
                str(caption) if caption is not None else None,
                bool(body.get("excluded", False)),
                ts,
            )
        )
        if previous is None and sha not in load_watermark_masks(root):
            confirmed_regions = store.get_watermark_regions(sha)
            if confirmed_regions:
                set_image_watermark_masks(root, sha, confirmed_regions)
        store.touch_lora_project(name, ts)


def import_batch_files(ctx: StudioContext, project_name: str, root: Path, files: list[dict[str, Any]]) -> int:
    paths = ProjectPaths(root.resolve())
    paths.raw_dir.mkdir(parents=True, exist_ok=True)
    imported = 0
    for entry in files:
        raw_name = Path(str(entry.get("filename") or "image.png")).name
        suffix = Path(raw_name).suffix.lower()
        if suffix not in IMAGE_SUFFIXES:
            raise ValueError(f"Unsupported image format: {raw_name}")
        group = ws.slug(str(entry.get("groupFolder") or "default"))
        target_dir = (paths.raw_dir / group).resolve()
        if target_dir.parent != paths.raw_dir.resolve():
            raise ValueError("Group folder escapes 01_raw")
        target_dir.mkdir(parents=True, exist_ok=True)
        sha = str(entry.get("sha256") or "")
        source = ctx.image_path(sha)
        stem = _SAFE_FILE_RE.sub("_", Path(raw_name).stem).strip("._-") or "image"
        target = (target_dir / f"{stem}{suffix}").resolve()
        if target.parent != target_dir:
            raise ValueError("Image filename escapes group directory")
        if target.is_file():
            with target.open("rb") as existing:
                matches = hashlib.file_digest(existing, "sha256").hexdigest() == sha
            if not matches:
                target = (target_dir / f"{stem}_{sha}{suffix}").resolve()
                if target.parent != target_dir:
                    raise ValueError("Image filename escapes group directory")
        with source.open("rb") as data, atomic_output(target) as output:
            shutil.copyfileobj(data, output, length=256 * 1024)
        imported += 1
    ws.sync_raw_dir(ctx, project_name, root)
    return imported


def toggle_exclude_rel_path(
    ctx: StudioContext, project_name: str, root: Path, rel_path: str, excluded: bool
) -> dict[str, Any]:
    update_exclude_file(root, [rel_path], exclude=excluded)
    ws.sync_raw_dir(ctx, project_name, root)
    report_text, data = ws.run_and_cache_audit(root, caption_overrides=ws.load_caption_overrides(ctx, project_name))
    return {"auditReport": report_text, "auditData": data}


def delete_raw_items(
    ctx: StudioContext,
    project_name: str,
    root: Path,
    rel_paths: Sequence[str],
    sha256s: Sequence[str] = (),
) -> dict[str, Any]:
    """Delete specified raw files under `01_raw/`, prune empty dirs/exclusions/masks, and re-sync SQLite."""
    cleaned_rels = [str(p).strip() for p in rel_paths if str(p).strip()]
    cleaned_shas = [_validate_sha(str(s).strip()) for s in sha256s if str(s).strip()]
    if not cleaned_rels and not cleaned_shas:
        raise ValueError("Specify at least one relPath or sha256 to delete")

    paths = ProjectPaths(root.resolve())
    raw_root = paths.raw_dir.resolve()
    targets: list[tuple[str, Path]] = []
    for rel in cleaned_rels:
        norm, target = normalize_raw_rel_path(rel, raw_root)
        if target is None:
            raise ValueError("Invalid relative path")
        targets.append((norm, target))

    if cleaned_shas:
        sha_set = set(cleaned_shas)
        known_norms = {norm.casefold() for norm, _ in targets}
        for raw_img in discover_raw_images(root):
            if raw_img.sha256 in sha_set and raw_img.rel_path.casefold() not in known_norms:
                targets.append((raw_img.rel_path, raw_img.path.resolve()))
                known_norms.add(raw_img.rel_path.casefold())

    deleted_count = 0
    removed_norms: set[str] = set()
    for norm, target in targets:
        removed_norms.add(norm.casefold())
        if target.is_file():
            target.unlink()
            deleted_count += 1
            _prune_empty_dirs(target.parent, raw_root)

    if removed_norms:
        update_exclude_file(root, [norm for norm, _ in targets], exclude=False)

    with ctx.lock:
        before_shas = {item.sha256 for item in ctx.asset_store.list_lora_items(project_name)}
    remaining = ws.sync_raw_dir(ctx, project_name, root)
    after_shas = {item.sha256 for item in remaining}
    for stale_sha in cleaned_shas:
        if stale_sha in before_shas and stale_sha not in after_shas:
            deleted_count = max(deleted_count, 1)

    prune_watermark_masks(root, after_shas)
    ws.invalidate_cached_audit(paths)
    with ctx.lock:
        ctx.asset_store.touch_lora_project(project_name, utc_now_iso())
    return {"ok": True, "deletedCount": deleted_count, "remainingCount": len(remaining)}


def update_item_masks(
    ctx: StudioContext,
    project_name: str,
    root: Path,
    sha_raw: str,
    raw_rects: object,
) -> dict[str, Any]:
    """Validate and save corner-watermark mask rectangles for one project image."""
    sha = _validate_sha(sha_raw)
    rects = parse_mask_rects(raw_rects)
    with ctx.lock:
        if ctx.asset_store.get_lora_item(project_name, sha) is None:
            raise FileNotFoundError("LoRA item not found")
        saved = set_image_watermark_masks(root, sha, rects)
        ctx.asset_store.touch_lora_project(project_name, utc_now_iso())
    return {"ok": True, "sha256": sha, "maskRects": [rect.to_dict() for rect in saved]}


def is_prepared_dataset_stale(ctx: StudioContext, project_name: str, root: Path) -> bool:
    """Return True when `02_dataset/1_style` differs from current `01_raw`, masks, filters, or captions."""
    paths = ProjectPaths(root.resolve())
    if not (paths.dataset_subset_dir.is_dir() and paths.dataset_manifest_file.is_file()):
        return True
    try:
        manifest: object = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return True
    if not isinstance(manifest, dict):
        return True
    manifest_map = cast(dict[str, object], manifest)
    raw_items_obj = manifest_map.get("items")
    if not isinstance(raw_items_obj, list):
        return True
    raw_items = cast(list[object], raw_items_obj)

    audits = inspect_images(discover_raw_images(root), load_exclude_set(root))
    active = [rec for rec in audits if not rec.excluded and not rec.corrupt]
    if len(active) != len(raw_items):
        return True

    masks = load_watermark_masks(root)
    expected_alpha = any(bool(masks.get(rec.raw.sha256)) for rec in active)
    if bool(manifest_map.get("has_alpha_masks", False)) != expected_alpha:
        return True

    cfg = load_project_config(root)
    blacklist = build_blacklist(cfg)
    raw_tags = load_raw_tags_cache(root)
    overrides = ws.load_caption_overrides(ctx, project_name)

    expected_mode = "RGBA" if expected_alpha else "RGB"
    for rec, raw_entry in zip(active, raw_items, strict=True):
        if not isinstance(raw_entry, dict):
            return True
        entry = cast(dict[str, object], raw_entry)
        rel_match = str(entry.get("source_rel_path") or "") == rec.raw.rel_path
        sha_match = str(entry.get("sha256") or "") == rec.raw.sha256
        if not (rel_match and sha_match):
            return True
        expected_rects = [r.to_dict() for r in masks.get(rec.raw.sha256, ())]
        if entry.get("mask_rects", []) != expected_rects:
            return True
        try:
            stem = ws.slug(str(entry.get("dataset_stem") or ""))
        except ValueError:
            return True
        img_file = paths.dataset_subset_dir / f"{stem}.png"
        txt_file = paths.dataset_subset_dir / f"{stem}.txt"
        if not (img_file.is_file() and txt_file.is_file()):
            return True
        try:
            with Image.open(img_file) as opened:
                if opened.mode != expected_mode:
                    return True
        except (OSError, ValueError):
            return True
        if rec.raw.sha256 in overrides:
            expected_caption = overrides[rec.raw.sha256].strip()
        else:
            cats = as_opt_table(raw_tags.get(rec.raw.sha256, {}).get("categories")) or {}
            expected_caption = ", ".join(cleaned_general_tags(cats, cfg, blacklist))
        try:
            actual_caption = txt_file.read_text(encoding="utf-8").strip()
        except OSError:
            return True
        if actual_caption != expected_caption:
            return True
    return False


def build_plan_summary(paths: ProjectPaths) -> dict[str, Any] | None:
    """Read generated `train_config.toml` and `dataset.toml` into an API `LoraPlan` summary."""
    config_file = paths.output_dir / "train_config.toml"
    dataset_file = paths.output_dir / "dataset.toml"
    if not (config_file.is_file() and dataset_file.is_file() and paths.dataset_manifest_file.is_file()):
        return None
    config = tomllib.loads(config_file.read_text(encoding="utf-8"))
    dataset = tomllib.loads(dataset_file.read_text(encoding="utf-8"))
    manifest = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
    count = len(manifest.get("items", []))
    batch = dataset["datasets"][0]["batch_size"]
    training = config["training_arguments"]
    accum = int(training["gradient_accumulation_steps"])
    steps = max(1, math.ceil(count / (batch * accum)))
    if "max_train_steps" in training:
        total_steps = int(training["max_train_steps"])
        epochs = max(1, math.ceil(total_steps / steps))
    else:
        epochs = int(training["max_train_epochs"])
        total_steps = steps * epochs
    net_sec = config["network_arguments"]
    opt_sec = config["optimizer_arguments"]
    network = net_sec["network_module"]
    preset = "locon" if network == "lycoris.kohya" else "lora"
    conv_dim: int | None = None
    conv_alpha: int | None = None
    if preset == "locon":
        for entry in net_sec.get("network_args", []):
            text = str(entry)
            if text.startswith("conv_dim="):
                conv_dim = int(text.split("=", 1)[1])
            elif text.startswith("conv_alpha="):
                conv_alpha = int(text.split("=", 1)[1])
    return {
        "preset": preset,
        "imageCount": count,
        "batchSize": batch,
        "gradAccum": accum,
        "stepsPerEpoch": steps,
        "maxTrainEpochs": epochs,
        "totalSteps": total_steps,
        "lrWarmupSteps": opt_sec["lr_warmup_steps"],
        "saveEveryNEpochs": config["saving_arguments"]["save_every_n_epochs"],
        "trainConfigPath": str(config_file),
        "networkDim": int(net_sec.get("network_dim", 32)),
        "networkAlpha": int(net_sec.get("network_alpha", 16)),
        "convDim": conv_dim,
        "convAlpha": conv_alpha,
        "unetLr": float(opt_sec.get("unet_lr", opt_sec.get("learning_rate", 2e-4))),
        "maskedLoss": bool(training.get("masked_loss", False)),
        "gradientCheckpointing": bool(training.get("gradient_checkpointing", True)),
        "optimizerType": str(opt_sec.get("optimizer_type", "AdamW8bit")),
        "scaleVPredLoss": bool(training.get("scale_v_pred_loss_like_noise_pred", False)),
    }


def _clean_tag_inputs(tags: Sequence[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in tags:
        text = " ".join(str(raw).strip().split())
        if not text:
            continue
        norm = normalize_tag(text)
        cleaned = norm if "_" in text and norm != text.lower() else text
        if norm and norm not in seen:
            seen.add(norm)
            out.append(cleaned)
    return out


def batch_update_captions(
    ctx: StudioContext,
    project_name: str,
    root: Path,
    sha256s: Sequence[str],
    add_tags: Sequence[str],
    remove_tags: Sequence[str],
) -> dict[str, Any]:
    """Batch-add and/or remove tags across multiple LoRA items and sync prepared dataset .txt captions."""
    cleaned_shas: list[str] = []
    seen_shas: set[str] = set()
    for raw_sha in sha256s:
        s = str(raw_sha).strip()
        if not s:
            continue
        sha = _validate_sha(s)
        if sha not in seen_shas:
            seen_shas.add(sha)
            cleaned_shas.append(sha)
    if not cleaned_shas:
        raise ValueError("Specify at least one valid sha256")

    cleaned_add = _clean_tag_inputs(add_tags)
    remove_norms = {normalize_tag(tag) for tag in remove_tags if str(tag).strip()}
    if not cleaned_add and not remove_norms:
        raise ValueError("Specify at least one tag to add or remove")

    cfg = load_project_config(root)
    blacklist = build_blacklist(cfg)
    raw_tags = load_raw_tags_cache(root)
    updated_count = 0
    skipped_count = 0

    with ctx.lock:
        store = ctx.asset_store
        ts = utc_now_iso()
        for sha in cleaned_shas:
            item = store.get_lora_item(project_name, sha)
            if item is None:
                skipped_count += 1
                continue
            if item.caption_override is not None:
                current_tags = ws.parse_caption_tags(item.caption_override)
            else:
                entry = as_opt_table(raw_tags.get(sha)) or {}
                cats = as_opt_table(entry.get("categories")) or {}
                current_tags = cleaned_general_tags(cats, cfg, blacklist)

            next_tags = [tag for tag in current_tags if normalize_tag(tag) not in remove_norms]
            present_norms = {normalize_tag(tag) for tag in next_tags}
            for tag in cleaned_add:
                norm = normalize_tag(tag)
                if norm not in present_norms:
                    present_norms.add(norm)
                    next_tags.append(tag)

            if next_tags == current_tags and item.caption_override is not None:
                skipped_count += 1
                continue
            override = ", ".join(next_tags)
            store.upsert_lora_item(LoraProjectItem(project_name, sha, item.group_folder, override, item.excluded, ts))
            updated_count += 1
        if updated_count > 0:
            store.touch_lora_project(project_name, ts)

    if updated_count > 0:
        ws.sync_prepared_captions(ctx, project_name, root)
    return {"ok": True, "updatedCount": updated_count, "skippedCount": skipped_count}


def prepare(ctx: StudioContext, name: str) -> dict[str, Any]:
    """Run single-pass dataset preparation with caption overrides and write cached audit JSON."""
    root = ws.project_path(ctx, name)
    paths = ProjectPaths(root.resolve())
    overrides = ws.load_caption_overrides(ctx, name)
    summary = run_prepare(root, caption_overrides=overrides, write_audit=True)
    audit_data = summary.audit_data
    if audit_data is not None:
        atomic_write_json(ws.audit_data_file(paths), audit_data, indent=2)
    report_text = summary.audit_report_path.read_text(encoding="utf-8")
    return {
        "preparedCount": summary.prepared_count,
        "downscaledCount": summary.downscaled_count,
        "skippedExcluded": summary.skipped_excluded,
        "skippedCorrupt": summary.skipped_corrupt,
        "auditReport": report_text,
        "auditData": audit_data,
    }


def tag_project(ctx: StudioContext, name: str, root: Path, body: dict[str, Any]) -> dict[str, Any]:
    raw_images = ws.sync_raw_dir(ctx, name, root)
    cfg = load_project_config(root)
    force = bool(body.get("force", False))
    vision_mode = str(body.get("visionCompute") or ctx.get_settings()["visionCompute"])
    backend = "local"
    cloud_session: str | None = None
    fallback_reason: str | None = None
    precomputed: dict[str, dict[str, dict[str, float]]] = {}

    if vision_mode in {"auto", "cloud"}:
        excluded = load_exclude_set(root)
        cache = {} if force else load_raw_tags_cache(root)
        active = {
            item.sha256: item.path
            for item in raw_images
            if not is_excluded(item.rel_path, excluded) and item.sha256 not in cache
        }
        tagged = ctx.asset_store.get_asset_tags_many(active) if not force else {}
        pending_items = [(sha, path) for sha, path in active.items() if sha not in tagged]
        if pending_items:
            try:
                cloud_session, batch = run_colab_vision_batch(
                    pending_items, raw_threshold=cfg.raw_threshold, with_palette=False
                )
                precomputed = {
                    sha: cast(dict[str, dict[str, float]], payload["categories"]) for sha, payload in batch.items()
                }
                backend = "cloud"
            except (ColabCliError, OSError, RuntimeError, ValueError, KeyError) as exc:
                if vision_mode == "cloud":
                    raise RuntimeError(f"云端批量打标失败: {exc}") from exc
                fallback_reason = str(exc)

    with ctx.lock:
        result = run_lora_tagging(
            root,
            model_store=ctx.model_store,
            asset_store=ctx.asset_store,
            force=force,
            precomputed=precomputed or None,
            tag_fn=lambda img: ctx.tag_raw_cached(img, raw_threshold=cfg.raw_threshold),
        )
    return {
        "newlyTagged": result.newly_tagged,
        "cachedHits": result.cached_hits,
        "failed": result.failed,
        "compute": {"backend": backend, "session": cloud_session, "fallbackReason": fallback_reason},
    }

"""LoRA raw-item deletion, watermark-mask mutation, staleness detection, and plan summary helpers."""

from __future__ import annotations

import json
import math
import tomllib
from collections.abc import Sequence
from pathlib import Path
from typing import Any, cast

from PIL import Image

from comfy_kit.types import as_opt_table
from comfy_studio.assets.models import LoraProjectItem
from comfy_studio.assets.store import AssetStore
from comfy_studio.lora.audit import cleaned_general_tags, inspect_images
from comfy_studio.lora.masks import (
    load_watermark_masks,
    parse_mask_rects,
    prune_watermark_masks,
    set_image_watermark_masks,
)
from comfy_studio.lora.project import (
    ProjectPaths,
    build_blacklist,
    discover_raw_images,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
    normalize_raw_rel_path,
    normalize_tag,
    update_exclude_file,
)

from . import lora_workspace as ws
from .prompt_store import now
from .routes_core import StudioContext, validate_sha


def _prune_empty_dirs(start_dir: Path, raw_root: Path) -> None:
    cur = start_dir
    while cur != raw_root and cur.is_relative_to(raw_root) and cur.is_dir():
        if any(cur.iterdir()):
            break
        cur.rmdir()
        cur = cur.parent


def invalidate_cached_audit(paths: ProjectPaths) -> None:
    """Remove cached audit reports after raw dataset mutations."""
    ws.audit_data_file(paths).unlink(missing_ok=True)
    paths.audit_report_file.unlink(missing_ok=True)


def delete_raw_items(
    ctx: StudioContext,
    project_name: str,
    root: Path,
    rel_paths: Sequence[str],
    sha256s: Sequence[str] = (),
) -> dict[str, Any]:
    """Delete specified raw files under `01_raw/`, prune empty dirs/exclusions/masks, and re-sync SQLite."""
    cleaned_rels = [str(p).strip() for p in rel_paths if str(p).strip()]
    cleaned_shas = [validate_sha(str(s).strip()) for s in sha256s if str(s).strip()]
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

    with ctx.lock, AssetStore(ctx.db_path) as store:
        before_shas = {item.sha256 for item in store.list_lora_items(project_name)}
    remaining = ws.sync_raw_dir(ctx, project_name, root)
    with ctx.lock, AssetStore(ctx.db_path) as store:
        after_shas = {item.sha256 for item in store.list_lora_items(project_name)}
    for stale_sha in cleaned_shas:
        if stale_sha in before_shas and stale_sha not in after_shas:
            deleted_count = max(deleted_count, 1)

    keep_shas = {item.sha256 for item in discover_raw_images(root)}
    prune_watermark_masks(root, keep_shas)
    invalidate_cached_audit(paths)
    with ctx.lock, AssetStore(ctx.db_path) as store:
        store.touch_lora_project(project_name, now())
    return {"ok": True, "deletedCount": deleted_count, "remainingCount": remaining}


def update_item_masks(
    ctx: StudioContext,
    project_name: str,
    root: Path,
    sha_raw: str,
    raw_rects: object,
) -> dict[str, Any]:
    """Validate and save corner-watermark mask rectangles for one project image."""
    sha = validate_sha(sha_raw)
    rects = parse_mask_rects(raw_rects)
    with ctx.lock, AssetStore(ctx.db_path) as store:
        if store.get_lora_item(project_name, sha) is None:
            raise FileNotFoundError("LoRA item not found")
        saved = set_image_watermark_masks(root, sha, rects)
        store.touch_lora_project(project_name, now())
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
    with ctx.lock, AssetStore(ctx.db_path) as store:
        overrides = {
            item.sha256: item.caption_override
            for item in store.list_lora_items(project_name)
            if item.caption_override is not None
        }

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
        sha = validate_sha(s)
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

    with ctx.lock, AssetStore(ctx.db_path) as store:
        ts = now()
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

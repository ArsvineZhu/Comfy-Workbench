"""LoRA project routes backed by the dataset preparation pipeline and Colab training."""

from __future__ import annotations

import json
import math
import shutil
import sqlite3
import tomllib
from contextlib import closing
from dataclasses import asdict
from pathlib import Path
from typing import Any, cast

from comfy_kit.cloud.colab_runner import ColabCliError
from comfy_kit.types import as_opt_table
from comfy_studio.assets.models import LoraProjectItem, LoraProjectRecord
from comfy_studio.assets.store import AssetStore
from comfy_studio.lora.prepare import run_prepare
from comfy_studio.lora.project import (
    ProjectPaths,
    discover_raw_images,
    init_project,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
)
from comfy_studio.lora.tagger import run_lora_tagging
from comfy_studio.lora.train_builder import build_train_plan
from comfy_studio.vision.cloud_vision import run_colab_vision_batch

from . import lora_auto_train
from . import lora_workspace as ws
from .lora_workspace import slug
from .prompt_store import now
from .routes_core import StudioContext, camel, validate_sha


def project_path(ctx: StudioContext, name: str) -> Path:
    root = (ctx.data_dir / "lora_projects").resolve()
    if root.parent != ctx.data_dir.resolve():
        raise ValueError("Project directory escapes data directory")
    path = (root / slug(name)).resolve()
    if path.parent != root:
        raise ValueError("Project path escapes workspace")
    return path


def project_info(ctx: StudioContext, name: str) -> dict[str, Any]:
    root = project_path(ctx, name)
    with ctx.lock, closing(sqlite3.connect(ctx.db_path)) as db:
        row = db.execute(
            "SELECT name,preset,base_model,trigger_word,updated_at FROM lora_projects WHERE name=?", (name,)
        ).fetchone()
        if row is None:
            raise FileNotFoundError("LoRA project not found")
        count = db.execute("SELECT count(*) FROM lora_project_items WHERE project_name=?", (name,)).fetchone()[0]
    return {
        "name": row[0],
        "preset": row[1],
        "baseModel": row[2],
        "predictionType": load_project_config(root).prediction_type,
        "triggerWord": row[3],
        "itemCount": count,
        "updatedAt": row[4],
    }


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
    with ctx.lock, AssetStore(ctx.db_path) as store:
        if root.exists():
            raise FileExistsError("LoRA project already exists")
        paths = init_project(root, name=name, preset=preset, base_model=base_model, prediction_type=prediction_type)
        config = paths.config_file.read_text(encoding="utf-8")
        config = config.replace('trigger_word = ""', f"trigger_word = {json.dumps(trigger, ensure_ascii=False)}")
        paths.config_file.write_text(config, encoding="utf-8", newline="\n")
        cfg = load_project_config(root)
        timestamp = now()
        store.upsert_lora_project(LoraProjectRecord(name, preset, cfg.base_model, trigger, timestamp, timestamp))
    return project_info(ctx, name)


def list_projects(ctx: StudioContext) -> list[dict[str, Any]]:
    with ctx.lock, closing(sqlite3.connect(ctx.db_path)) as db:
        rows = db.execute(
            "SELECT name,preset,base_model,trigger_word,updated_at,"
            "(SELECT count(*) FROM lora_project_items i WHERE i.project_name=p.name) "
            "FROM lora_projects p ORDER BY updated_at DESC,name"
        ).fetchall()
    return [
        {
            "name": row[0],
            "preset": row[1],
            "baseModel": row[2],
            "predictionType": load_project_config(project_path(ctx, str(row[0]))).prediction_type,
            "triggerWord": row[3],
            "updatedAt": row[4],
            "itemCount": row[5],
        }
        for row in rows
    ]


def detail(ctx: StudioContext, name: str) -> dict[str, Any]:
    root = project_path(ctx, name)
    paths = ProjectPaths(root)
    if paths.raw_dir.is_dir():
        ws.sync_raw_dir(ctx, name, root)
    info = project_info(ctx, name)
    raw_images = discover_raw_images(root)
    rel_by_sha = {item.sha256: item.rel_path for item in raw_images}
    raw_tags = load_raw_tags_cache(root)
    with ctx.lock, AssetStore(ctx.db_path) as store:
        items = store.list_lora_items(name)
    output: list[dict[str, Any]] = []
    for item in items:
        entry = as_opt_table(raw_tags.get(item.sha256)) or {}
        categories = as_opt_table(entry.get("categories")) or {}
        general = as_opt_table(categories.get("general")) or {}
        output.append(
            {
                "sha256": item.sha256,
                "relPath": rel_by_sha.get(item.sha256, ""),
                "groupFolder": item.group_folder,
                "captionOverride": item.caption_override,
                "excluded": item.excluded,
                "imageUrl": ctx.image_url(item.sha256),
                "tagsPreview": list(general)[:12],
            }
        )
    report, audit_data = ws.load_cached_audit(root)
    summary = None
    config_file = paths.output_dir / "train_config.toml"
    dataset_file = paths.output_dir / "dataset.toml"
    if config_file.is_file() and dataset_file.is_file() and paths.dataset_manifest_file.is_file():
        config = tomllib.loads(config_file.read_text(encoding="utf-8"))
        dataset = tomllib.loads(dataset_file.read_text(encoding="utf-8"))
        manifest = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
        count = len(manifest.get("items", []))
        batch = dataset["datasets"][0]["batch_size"]
        training = config["training_arguments"]
        accum = training["gradient_accumulation_steps"]
        steps = max(1, math.ceil(count / (batch * accum)))
        epochs = training["max_train_epochs"]
        network = config["network_arguments"]["network_module"]
        summary = {
            "preset": "locon" if network == "lycoris.kohya" else "lora",
            "imageCount": count,
            "batchSize": batch,
            "gradAccum": accum,
            "stepsPerEpoch": steps,
            "maxTrainEpochs": epochs,
            "totalSteps": steps * epochs,
            "lrWarmupSteps": config["optimizer_arguments"]["lr_warmup_steps"],
            "saveEveryNEpochs": config["saving_arguments"]["save_every_n_epochs"],
            "trainConfigPath": str(config_file),
        }
    return {
        "project": info,
        "paths": {
            "root": str(root),
            "rawDir": str(paths.raw_dir),
            "datasetDir": str(paths.dataset_subset_dir),
            "reportsDir": str(paths.reports_dir),
            "outputDir": str(paths.output_dir),
        },
        "items": output,
        "auditReport": report,
        "auditData": audit_data,
        "planSummary": summary,
    }


def add_item(ctx: StudioContext, name: str, body: dict[str, Any]) -> None:
    project_info(ctx, name)
    sha = validate_sha(str(body["sha256"]))
    group = ws.slug(str(body.get("groupFolder") or "default"))
    root = project_path(ctx, name)
    paths = ProjectPaths(root)
    folder = (paths.raw_dir / group).resolve()
    if folder.parent != paths.raw_dir.resolve():
        raise ValueError("Group path escapes workspace")
    with ctx.lock, AssetStore(ctx.db_path) as store:
        asset = store.get_asset(sha)
        if asset is None:
            raise FileNotFoundError("Asset not found")
        source = ctx.resolve_stored_path(asset.source_path)
        if source.suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}:
            raise ValueError("Unsupported LoRA image format")
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / f"{sha}{source.suffix.lower()}"
        if target.resolve().parent != folder:
            raise ValueError("Image path escapes workspace")
        previous = next((item for item in store.list_lora_items(name) if item.sha256 == sha), None)
        if previous and previous.group_folder != group:
            old_dir = (paths.raw_dir / slug(previous.group_folder)).resolve()
            if old_dir.parent != paths.raw_dir.resolve():
                raise ValueError("Group path escapes workspace")
            for old in old_dir.glob(f"{sha}.*"):
                if old.is_file():
                    old.unlink()
        if source.resolve() != target.resolve():
            shutil.copyfile(source, target)
        exclusions = paths.exclude_file.read_text(encoding="utf-8").splitlines()
        exclusions = [line for line in exclusions if line.strip().split("/")[-1] != target.name]
        if body.get("excluded", False):
            exclusions.append(f"{group}/{target.name}")
        paths.exclude_file.write_text("\n".join(exclusions) + "\n", encoding="utf-8", newline="\n")
        caption = body.get("captionOverride")
        store.upsert_lora_item(
            LoraProjectItem(
                name,
                sha,
                group,
                str(caption) if caption is not None else None,
                bool(body.get("excluded", False)),
                now(),
            )
        )
        with closing(sqlite3.connect(ctx.db_path)) as db, db:
            db.execute("UPDATE lora_projects SET updated_at=? WHERE name=?", (now(), name))


def prepare(ctx: StudioContext, name: str) -> dict[str, Any]:
    root = project_path(ctx, name)
    summary = run_prepare(root)
    with ctx.lock, AssetStore(ctx.db_path) as store:
        overrides = {
            item.sha256: item.caption_override
            for item in store.list_lora_items(name)
            if item.caption_override is not None
        }
    manifest = json.loads(summary.manifest_path.read_text(encoding="utf-8"))
    for item in manifest["items"]:
        if item["sha256"] in overrides:
            stem = ws.slug(str(item["dataset_stem"]))
            target = (summary.dataset_dir / f"{stem}.txt").resolve()
            if target.parent != summary.dataset_dir.resolve():
                raise ValueError("Caption path escapes dataset")
            target.write_text(overrides[item["sha256"]] + "\n", encoding="utf-8", newline="\n")
    report_text, audit_data = ws.run_and_cache_audit(root)
    return {
        "preparedCount": summary.prepared_count,
        "downscaledCount": summary.downscaled_count,
        "skippedExcluded": summary.skipped_excluded,
        "skippedCorrupt": summary.skipped_corrupt,
        "auditReport": report_text,
        "auditData": audit_data,
    }


def _tag_project(ctx: StudioContext, name: str, root: Path, body: dict[str, Any]) -> dict[str, Any]:
    ws.sync_raw_dir(ctx, name, root)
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
        active = [
            item
            for item in discover_raw_images(root)
            if item.rel_path.replace("\\", "/").casefold() not in excluded
            and Path(item.rel_path).name.casefold() not in excluded
        ]
        pending_items: list[tuple[str, Path]] = []
        with ctx.lock, AssetStore(ctx.db_path) as store:
            for item in active:
                if not force and item.sha256 in cache:
                    continue
                if not force and store.get_asset_tags(item.sha256):
                    continue
                pending_items.append((item.sha256, item.path))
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

    with ctx.lock, AssetStore(ctx.db_path) as store:
        assets = [store.get_asset(item.sha256) for item in store.list_lora_items(name)]
        try:
            result = run_lora_tagging(
                root,
                model_store=ctx.model_store,
                asset_store=store,
                force=force,
                precomputed=precomputed or None,
                tag_fn=lambda img: ctx.tag_raw_cached(img, raw_threshold=cfg.raw_threshold),
            )
        finally:
            for asset in assets:
                if asset is not None:
                    store.upsert_asset(asset)
    return {
        "newlyTagged": result.newly_tagged,
        "cachedHits": result.cached_hits,
        "failed": result.failed,
        "compute": {"backend": backend, "session": cloud_session, "fallbackReason": fallback_reason},
    }


def route(
    ctx: StudioContext,
    method: str,
    path: str,
    body: dict[str, Any],
    query: dict[str, list[str]] | None = None,
) -> dict[str, Any]:
    with ctx.project_lock:
        return _route(ctx, method, path, body, query or {})


def _route(
    ctx: StudioContext,
    method: str,
    path: str,
    body: dict[str, Any],
    query: dict[str, list[str]],
) -> dict[str, Any]:
    parts = path.strip("/").split("/")
    if path == "/api/lora/base-models" and method == "GET":
        return {"models": lora_auto_train.list_base_models_catalog()}
    if path == "/api/lora/projects":
        return {"projects": list_projects(ctx)} if method == "GET" else {"project": create_project(ctx, body)}
    if len(parts) < 4 or parts[:3] != ["api", "lora", "projects"]:
        raise NotImplementedError("Route not found")
    name = ws.slug(parts[3])
    project_info(ctx, name)
    root = project_path(ctx, name)
    if len(parts) == 4 and method == "GET":
        return detail(ctx, name)
    if len(parts) == 6 and parts[4] == "colab":
        if parts[5] == "readiness" and method == "GET":
            sess = query.get("session", [""])[0].strip() or None
            return lora_auto_train.get_lora_colab_readiness(name, root, session=sess)
        if method == "POST":
            if parts[5] == "auto-train":
                return lora_auto_train.start_auto_train_job(
                    ctx, name, root, body, prepare_fn=lambda: prepare(ctx, name)
                )
            if parts[5] == "attach":
                return lora_auto_train.start_attach_train_job(ctx, name, body)
            return ws.run_lora_colab_action(ctx, name, root, parts[5], body)
    if len(parts) != 5 or method != "POST":
        raise NotImplementedError("Route not found")
    action = parts[4]
    if action == "config":
        return {"project": lora_auto_train.update_project_config(ctx, name, root, body, project_info_fn=project_info)}
    if action == "items":
        add_item(ctx, name, body)
        return {"ok": True}
    if action == "sync-raw":
        return {"count": ws.sync_raw_dir(ctx, name, root)}
    if action == "import-batch":
        files = cast(list[dict[str, Any]], body.get("files", []))
        return {"importedCount": ws.import_batch_files(ctx, name, root, files)}
    if action == "exclude":
        return ws.toggle_exclude_rel_path(ctx, name, root, str(body["relPath"]), bool(body.get("excluded", True)))
    if action == "tag":
        return _tag_project(ctx, name, root, body)
    if action == "audit":
        report_text, audit_data = ws.run_and_cache_audit(root)
        return {"auditReport": report_text, "auditData": audit_data}
    if action == "prepare":
        return prepare(ctx, name)
    if action == "plan":
        plan = build_train_plan(
            root,
            preset=cast(str | None, body.get("preset")),
            target_steps=cast(int | None, body.get("targetSteps")),
        )
        result = camel(asdict(plan))
        result.pop("datasetConfigPath")
        return {"plan": result}
    raise NotImplementedError("Route not found")

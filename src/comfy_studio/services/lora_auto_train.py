"""LoRA configuration, project detail assembly, Colab readiness probing, and auto-training."""

from __future__ import annotations

import json
import math
import threading
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from comfy_kit.cloud import colab_runner
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.remote_io import pick_session
from comfy_kit.manifest import load_kit_config
from comfy_studio.api import colab_auth
from comfy_studio.assets.models import LoraProjectRecord
from comfy_studio.db import utc_now_iso
from comfy_studio.lora import colab_ops
from comfy_studio.lora.colab_train_ops import probe_colab_training_readiness
from comfy_studio.lora.project import (
    IMAGE_SUFFIXES,
    ProjectPaths,
    discover_raw_images,
    infer_prediction_type,
    load_project_config,
    normalize_tag,
    persist_project_target_steps,
    update_project_toml_keys,
)
from comfy_studio.lora.quick_tags import format_quick_tag_groups_toml, parse_quick_tag_groups

from . import lora_calibration, lora_item_ops
from . import lora_workspace as ws

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext

_FALLBACK_MODELS: list[dict[str, Any]] = [
    {
        "id": "wai_sdxl_v170",
        "filename": "waiIllustriousSDXL_v170.safetensors",
        "group": "core",
        "predictionType": "eps",
        "sizeHint": "~6.5 GB",
        "url": "",
    }
]


def list_base_models_catalog() -> list[dict[str, Any]]:
    """Return available SDXL checkpoint candidates from manifest.toml."""
    try:
        cfg = load_kit_config()
    except (FileNotFoundError, OSError, ValueError):
        return list(_FALLBACK_MODELS)
    items: list[dict[str, Any]] = []
    for spec in cfg.models:
        if spec.dest != "models/checkpoints":
            continue
        items.append(
            {
                "id": spec.id,
                "filename": spec.save_as,
                "group": spec.group,
                "predictionType": infer_prediction_type(spec.save_as),
                "sizeHint": f"{spec.bytes / (1024**3):.1f} GB" if spec.bytes > 0 else "",
                "url": spec.url,
            }
        )
    return items or list(_FALLBACK_MODELS)


def get_project_detail(ctx: StudioContext, name: str) -> dict[str, Any]:
    root = ws.project_path(ctx, name)
    paths = ProjectPaths(root)
    raw_images = ws.sync_raw_dir(ctx, name, root)
    info = ws.project_info(ctx, name)
    output = ws.build_project_item_views(ctx, name, root, raw_images)
    report, audit_data = ws.load_cached_audit(root)
    summary = lora_item_ops.build_plan_summary(paths)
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
        "calibration": lora_calibration.load_project_calibration(root),
    }


def _opt_int_arg(body: dict[str, Any], field: str, current: int | None, low: int, high: int) -> int | None:
    if field not in body:
        return current
    raw = body[field]
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or not (low <= int(raw) <= high):
        raise ValueError(f"{field} must be an integer between {low} and {high}")
    return int(raw)


def _opt_lr_arg(body: dict[str, Any], field: str, current: float | None) -> float | None:
    if field not in body:
        return current
    raw = body[field]
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int | float) or not math.isfinite(float(raw)):
        raise ValueError(f"{field} must be a finite number between 1e-6 and 1e-2")
    val = float(raw)
    if not (1e-6 <= val <= 1e-2):
        raise ValueError(f"{field} must be between 1e-6 and 1e-2")
    return val


def _parse_tag_list(raw: object, field: str) -> list[str]:
    if not isinstance(raw, list):
        raise ValueError(f"{field} must be a list of strings")
    seen: set[str] = set()
    cleaned: list[str] = []
    for item in cast(list[object], raw):
        if not isinstance(item, str):
            raise ValueError(f"{field} entries must be strings")
        tag = normalize_tag(item)
        if tag and tag not in seen:
            seen.add(tag)
            cleaned.append(tag)
    return cleaned


def update_project_config(ctx: StudioContext, name: str, root: Path, body: dict[str, Any]) -> dict[str, Any]:
    """Update preset, baseModel, predictionType, triggerWord, and tag filter settings in project.toml and SQLite."""
    cfg = load_project_config(root)
    preset = str(body.get("preset") or cfg.preset)
    if preset not in {"lora", "locon"}:
        raise ValueError("Preset must be lora or locon")
    base_model = str(body.get("baseModel") or cfg.base_model).strip()
    if not base_model:
        raise ValueError("baseModel cannot be empty")
    explicit_pred = str(body["predictionType"]).strip() if body.get("predictionType") is not None else None
    if explicit_pred is not None and explicit_pred not in {"eps", "v_prediction"}:
        raise ValueError("predictionType must be eps or v_prediction")
    if explicit_pred is not None:
        prediction_type = explicit_pred
    elif base_model != cfg.base_model:
        prediction_type = infer_prediction_type(base_model)
    else:
        prediction_type = cfg.prediction_type
    trigger_word = str(body["triggerWord"]) if body.get("triggerWord") is not None else cfg.trigger_word

    if "targetSteps" in body and body["targetSteps"] is not None:
        raw_steps = body["targetSteps"]
        if isinstance(raw_steps, bool) or not isinstance(raw_steps, int):
            raise ValueError("targetSteps must be an integer between 50 and 50000")
        target_steps = int(raw_steps)
        if not 50 <= target_steps <= 50000:
            raise ValueError("targetSteps must be between 50 and 50000")
    else:
        target_steps = cfg.target_steps

    if "generalThreshold" in body and body["generalThreshold"] is not None:
        raw_thresh = body["generalThreshold"]
        if isinstance(raw_thresh, bool) or not isinstance(raw_thresh, int | float):
            raise ValueError("generalThreshold must be a number between 0.05 and 0.95")
        general_threshold = round(float(raw_thresh), 4)
        if not 0.05 <= general_threshold <= 0.95:
            raise ValueError("generalThreshold must be between 0.05 and 0.95")
    else:
        general_threshold = cfg.general_threshold

    extra_blacklist = (
        _parse_tag_list(body["extraBlacklist"], "extraBlacklist")
        if "extraBlacklist" in body and body["extraBlacklist"] is not None
        else list(cfg.extra_blacklist)
    )
    keep_tags = (
        _parse_tag_list(body["keepTags"], "keepTags")
        if "keepTags" in body and body["keepTags"] is not None
        else list(cfg.keep_tags)
    )
    network_dim = _opt_int_arg(body, "networkDim", cfg.network_dim, 4, 256)
    network_alpha = _opt_int_arg(body, "networkAlpha", cfg.network_alpha, 1, 256)
    conv_dim = _opt_int_arg(body, "convDim", cfg.conv_dim, 1, 128)
    conv_alpha = _opt_int_arg(body, "convAlpha", cfg.conv_alpha, 1, 128)
    unet_lr = _opt_lr_arg(body, "unetLr", cfg.unet_lr)
    quick_tag_groups = (
        parse_quick_tag_groups(body["quickTagGroups"], strict=True)
        if "quickTagGroups" in body
        else cfg.quick_tag_groups
    )

    update_project_toml_keys(
        root,
        {
            "preset": json.dumps(preset),
            "base_model": json.dumps(base_model, ensure_ascii=False),
            "prediction_type": json.dumps(prediction_type),
            "trigger_word": json.dumps(trigger_word, ensure_ascii=False),
            "target_steps": repr(target_steps),
            "general_threshold": repr(general_threshold),
            "extra_blacklist": json.dumps(extra_blacklist, ensure_ascii=False),
            "keep_tags": json.dumps(keep_tags, ensure_ascii=False),
            "network_dim": repr(network_dim) if network_dim is not None else None,
            "network_alpha": repr(network_alpha) if network_alpha is not None else None,
            "conv_dim": repr(conv_dim) if conv_dim is not None else None,
            "conv_alpha": repr(conv_alpha) if conv_alpha is not None else None,
            "unet_lr": repr(unet_lr) if unet_lr is not None else None,
            "quick_tag_groups": format_quick_tag_groups_toml(quick_tag_groups)
            if quick_tag_groups is not None
            else None,
        },
    )

    with ctx.lock:
        prev_record = ctx.asset_store.get_lora_project(name)
        ts = utc_now_iso()
        ctx.asset_store.upsert_lora_project(
            LoraProjectRecord(
                name,
                preset,
                base_model,
                trigger_word,
                prev_record.created_at if prev_record is not None else ts,
                ts,
            )
        )
    if any(k in body for k in ("extraBlacklist", "keepTags", "generalThreshold", "triggerWord")):
        ws.sync_prepared_captions(ctx, name, root)
    return ws.project_info(ctx, name)


def get_lora_colab_readiness(
    name: str,
    root: Path,
    *,
    session: str | None = None,
) -> dict[str, Any]:
    """Collect local dataset state, host preflight, and live Colab training readiness without failing offline."""
    paths = ProjectPaths(root)
    cfg = load_project_config(root)
    raw_count = len(discover_raw_images(root))
    prepared_count = (
        sum(1 for p in paths.dataset_subset_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_SUFFIXES)
        if paths.dataset_subset_dir.is_dir()
        else 0
    )
    preflight = colab_auth.build_compute_preflight()
    active_sessions: list[str] = []
    chosen_session: str | None = None
    remote_probe: dict[str, Any] | None = None
    probe_error = ""

    if preflight["colabCli"]["ready"] and preflight["googleAuth"]["authenticated"]:
        try:
            sessions = colab_runner.list_sessions()
            active_sessions = [s.name for s in sessions]
            chosen_obj = pick_session(sessions, preferred=session, prefer_gpu=False, tracked_only=False)
            chosen_session = chosen_obj.name if chosen_obj is not None else None
            if chosen_session:
                remote_probe = probe_colab_training_readiness(
                    session=chosen_session,
                    base_model=cfg.base_model,
                    project=name,
                )
        except (ColabCliError, OSError, ValueError) as exc:
            probe_error = str(exc)

    return {
        "local": {
            "rawCount": raw_count,
            "preparedCount": prepared_count,
            "preset": cfg.preset,
            "baseModel": cfg.base_model,
            "predictionType": cfg.prediction_type,
        },
        "preflight": preflight,
        "session": chosen_session,
        "sessions": active_sessions,
        "remote": remote_probe,
        "probeError": probe_error,
    }


def _deploy_and_record(ctx: StudioContext, session: str, project: str, ckpt: str | None) -> dict[str, Any]:
    output = colab_ops.colab_deploy_lora(session=session, project=project, checkpoint_name=ckpt)
    ws.record_deployed_remote_models(ctx, session, output)
    return {"output": output}


def run_lora_colab_action(
    ctx: StudioContext, name: str, root: Path, action: str, body: dict[str, Any]
) -> dict[str, Any]:
    session = str(body.get("session") or "").strip()
    if not session:
        raise ValueError("Missing Colab session name")
    preset = str(body.get("preset") or "locon")
    if action == "push":

        def _push(log: Callable[[str], None], stop_event: threading.Event) -> dict[str, Any]:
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
                    "output": colab_ops.start_detached_colab_train(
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
                lambda _log, _stop: _deploy_and_record(ctx, session, name, ckpt),
            )
        }
    raise NotImplementedError("Route not found")


def start_auto_train_job(ctx: StudioContext, name: str, root: Path, body: dict[str, Any]) -> dict[str, Any]:
    """Run full zero-to-ready Colab training (session, Drive, prepare, sync/setup, train, deploy)."""
    kit_cfg = load_kit_config()
    proj_cfg = load_project_config(root)
    settings = ctx.get_settings()
    gpu = str(body.get("gpu") or settings["defaultGpu"] or kit_cfg.colab.gpu).upper()
    requested_session = str(body.get("session") or "").strip()
    preset = str(body.get("preset") or proj_cfg.preset)
    if preset not in {"lora", "locon"}:
        raise ValueError("Preset must be lora or locon")
    target_steps = int(body["targetSteps"]) if body.get("targetSteps") is not None else None
    if target_steps is not None and target_steps != proj_cfg.target_steps:
        persist_project_target_steps(root, target_steps)
    resume = bool(body.get("resume", False))
    auto_deploy = bool(body.get("autoDeploy", True))

    def _run(log: Callable[[str], None], stop_event: threading.Event) -> dict[str, Any]:
        drive_root = kit_cfg.colab.drive_root
        chosen = ctx.compute.ensure_colab_session(requested_session, gpu, log_fn=log, cancel_event=stop_event)

        if not colab_runner.check_drive_mounted(chosen, drive_root):
            log(f"Mounting Google Drive at {drive_root}...")
            colab_runner.mount_drive(chosen, drive_root)

        if lora_item_ops.is_prepared_dataset_stale(ctx, name, root):
            if not discover_raw_images(root):
                raise ValueError("01_raw contains no images; import training images first.")
            log("Running dataset prepare step locally (dataset stale or empty)...")
            prep = lora_item_ops.prepare(ctx, name)
            log(f"Dataset prepared: {prep['preparedCount']} images.")

        log("Syncing LoRA toolchain and pushing dataset to Colab...")
        colab_ops.colab_sync(session=chosen, drive_root=drive_root)
        colab_ops.colab_init(session=chosen, project=name, preset=preset, drive_root=drive_root)
        colab_ops.colab_push_dataset(
            session=chosen,
            project=name,
            local_project_dir=root,
            drive_root=drive_root,
            cancel_event=stop_event,
        )

        probe = probe_colab_training_readiness(session=chosen, base_model=proj_cfg.base_model, project=name)
        if not (probe.get("venvReady") and probe.get("sdScriptsReady")):
            log("Installing remote sd-scripts and LyCORIS training environment (first run)...")
            colab_ops.colab_setup(session=chosen, drive_root=drive_root)

        log(f"Starting {preset.upper()} training on '{chosen}'...")
        train_out = colab_ops.start_detached_colab_train(
            session=chosen,
            project=name,
            preset=preset,
            resume=resume,
            target_steps=target_steps,
            base_model=proj_cfg.base_model,
            drive_root=drive_root,
            cancel_event=stop_event,
            log_fn=None,
        )
        deploy_out = ""
        if auto_deploy and not stop_event.is_set():
            log("Deploying trained LoRA checkpoint to ComfyUI...")
            deploy_out = colab_ops.colab_deploy_lora(session=chosen, project=name, drive_root=drive_root)
            ws.record_deployed_remote_models(ctx, chosen, deploy_out)
        return {"session": chosen, "trainTail": train_out[-1000:], "deployOutput": deploy_out}

    return {"job": ctx.jobs.start("lora-auto-train", f"一键云端训练 {name}", _run)}


def start_attach_train_job(ctx: StudioContext, name: str, body: dict[str, Any]) -> dict[str, Any]:
    """Attach a background job to an already-running detached Colab training process."""
    session = str(body.get("session") or "").strip()
    if not session:
        raise ValueError("session is required")

    def _run(_log: Callable[[str], None], stop_event: threading.Event) -> dict[str, Any]:
        out = colab_ops.stream_existing_colab_train(
            session=session,
            project=name,
            cancel_event=stop_event,
            log_fn=None,
        )
        return {"session": session, "output": out[-1000:]}

    return {"job": ctx.jobs.start("lora-train-attach", f"接管云端训练日志 {name} ({session})", _run)}

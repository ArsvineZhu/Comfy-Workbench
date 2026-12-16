from __future__ import annotations

import threading
from collections.abc import Callable
from pathlib import PurePosixPath
from typing import cast

from . import cloud_comfy, runner, sdk_adapter
from .remote.lora_train_launch import rewrite_toml_string_key

__all__ = [
    "lora_fetch_models",
    "lora_readiness",
    "lora_train_start",
    "lora_train_sync",
    "rewrite_toml_string_key",
    "validate_checkpoint_basename",
]


def validate_checkpoint_basename(raw: str) -> str:
    clean = raw.strip()
    if not clean or "/" in clean or "\\" in clean or ".." in clean or clean in {".", ".."}:
        raise sdk_adapter.ColabCliError(f"Invalid checkpoint basename: {raw!r}", error_code="INVALID_INPUT")
    return clean


def lora_readiness(
    session: str,
    *,
    project_name: str,
    base_model: str,
    drive_root: str,
    lora_root: str,
    query_timeout: float,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "project_name": project_name,
        "base_model": base_model,
        "drive_root": cloud_comfy.normalize_remote_posix_path(drive_root),
        "lora_root": cloud_comfy.normalize_remote_posix_path(lora_root),
    }
    script = cloud_comfy.compose_remote_script("lora_readiness.py", payload, deps=("runtime_probe.py",))
    rc, out = runner.exec_script(session, script, query_timeout=query_timeout, stream=False, cancel_event=cancel_event)
    if rc != 0:
        raise sdk_adapter.ColabCliError(f"LoRA readiness probe failed (exit={rc}): {out.strip()}")
    parsed = cloud_comfy.parse_last_json_object(out)
    if parsed is None:
        raise sdk_adapter.ColabCliError("LoRA readiness probe returned malformed JSON output.")
    return parsed


def lora_fetch_models(
    session: str,
    *,
    project_name: str,
    drive_root: str,
    models: list[object],
    verify_existing_sha256: bool = False,
    query_timeout: float,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    manifest = cloud_comfy.load_manifest_dict()
    hf_models = cloud_comfy.resolve_hf_model_entries(models, manifest)
    payload: dict[str, object] = {
        "project_name": project_name,
        "drive_root": cloud_comfy.normalize_remote_posix_path(drive_root),
        "verify_existing_sha256": verify_existing_sha256,
        "hf_models": hf_models,
    }
    script = cloud_comfy.compose_remote_script("fetch_hf_models.py", payload, deps=("runtime_probe.py",))
    rc, out = runner.exec_script(
        session,
        script,
        query_timeout=query_timeout,
        stream=stream,
        on_output=on_output if stream else None,
        cancel_event=cancel_event,
    )
    return {"exitCode": rc, "output": out}


def lora_train_start(
    session: str,
    *,
    project_name: str,
    base_model: str,
    archive_path: str,
    part_paths: list[str] | None,
    drive_root: str,
    lora_root: str,
    resume: bool,
    min_free_vram_mib: int,
    steps_per_epoch: int | None = None,
    max_train_epochs: int | None = None,
    total_steps: int | None = None,
    model_url: str | None = None,
    model_sha256: str | None = None,
    query_timeout: float,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    manifest = cloud_comfy.load_manifest_dict()
    resolved_url = (model_url or "").strip()
    resolved_sha = (model_sha256 or "").strip().lower()
    if not resolved_url:
        raw_models = manifest.get("models")
        if isinstance(raw_models, list):
            for entry in cast("list[object]", raw_models):
                if isinstance(entry, dict):
                    tbl = {str(k): v for k, v in cast("dict[object, object]", entry).items()}
                    if str(tbl.get("save_as") or "").strip() == base_model or str(tbl.get("id") or "") == base_model:
                        resolved_url = str(tbl.get("url") or "").strip()
                        resolved_sha = str(tbl.get("sha256") or "").strip().lower()
                        if save_as := str(tbl.get("save_as") or "").strip():
                            base_model = save_as
                        break
    env_check = cloud_comfy.compose_remote_script(
        "fs_ops.py",
        {
            "op": "check_paths",
            "paths": ["/content/lora_train_venv/bin/accelerate", "/content/sd-scripts/sdxl_train_network.py"],
            "ok_marker": "TRAIN_ENV_OK",
            "missing_marker": "TRAIN_ENV_MISSING",
        },
    )
    chk_rc, chk_out = runner.exec_script(
        session, env_check, query_timeout=query_timeout, stream=False, cancel_event=cancel_event
    )
    logs: list[str] = []
    if chk_rc != 0 or "TRAIN_ENV_OK" not in chk_out:
        setup_env_src = cloud_comfy.read_remote_script("setup_train_env.py")
        env_rc, env_out = runner.exec_script(
            session,
            setup_env_src,
            query_timeout=query_timeout,
            stream=stream,
            on_output=on_output if stream else None,
            cancel_event=cancel_event,
        )
        logs.append(env_out)
        if env_rc != 0:
            return {"exitCode": env_rc, "output": "\n".join(logs), "trainPid": None}
    payload: dict[str, object] = {
        "project_name": project_name,
        "base_model": base_model,
        "model_url": resolved_url,
        "model_sha256": resolved_sha,
        "archive_path": cloud_comfy.normalize_remote_posix_path(archive_path),
        "part_paths": [cloud_comfy.normalize_remote_posix_path(p) for p in (part_paths or [])],
        "drive_root": cloud_comfy.normalize_remote_posix_path(drive_root),
        "lora_root": cloud_comfy.normalize_remote_posix_path(lora_root),
        "resume": resume,
        "min_free_vram_mib": min_free_vram_mib,
        "steps_per_epoch": steps_per_epoch,
        "max_train_epochs": max_train_epochs,
        "total_steps": total_steps,
        "runtime_probe_src": cloud_comfy.read_remote_script("runtime_probe.py"),
        "run_train_src": cloud_comfy.read_remote_script("run_train.py"),
        "train_supervisor_src": cloud_comfy.read_remote_script("train_supervisor.py"),
    }
    launch_script = cloud_comfy.compose_remote_script("lora_train_launch.py", payload, deps=("runtime_probe.py",))
    rc, out = runner.exec_script(
        session,
        launch_script,
        query_timeout=query_timeout,
        stream=stream,
        on_output=on_output if stream else None,
        cancel_event=cancel_event,
    )
    logs.append(out)
    parsed = cloud_comfy.parse_last_json_object(out) or {}
    raw_pid = parsed.get("trainPid")
    train_pid = raw_pid if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) else None
    return {"exitCode": rc, "output": "\n".join(x for x in logs if x), "trainPid": train_pid}


def lora_train_sync(
    session: str,
    *,
    project_name: str,
    lora_root: str,
    tail_lines: int,
    drive_root: str | None = None,
    checkpoint: str | None = None,
    query_timeout: float,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    lora_root_posix = cloud_comfy.normalize_remote_posix_path(lora_root)
    drive_root_posix = (
        cloud_comfy.normalize_remote_posix_path(drive_root)
        if drive_root
        else PurePosixPath(lora_root_posix).parent.as_posix()
    )
    selected_ckpt = ""
    if checkpoint and checkpoint.strip() and checkpoint.strip() != "__latest__":
        selected_ckpt = validate_checkpoint_basename(checkpoint)
    payload: dict[str, object] = {
        "project_name": project_name,
        "lora_root": lora_root_posix,
        "drive_root": drive_root_posix,
        "checkpoint": selected_ckpt,
        "tail_lines": max(1, tail_lines),
    }
    script = cloud_comfy.compose_remote_script("lora_train_sync.py", payload, deps=("runtime_probe.py",))
    rc, out = runner.exec_script(session, script, query_timeout=query_timeout, stream=False, cancel_event=cancel_event)
    if rc != 0:
        err_code = "INVALID_INPUT" if "not found" in out.lower() else "TRANSIENT_NETWORK"
        raise sdk_adapter.ColabCliError(f"LoRA training sync failed (exit={rc}): {out.strip()}", error_code=err_code)
    parsed = cloud_comfy.parse_last_json_object(out)
    if parsed is None:
        raise sdk_adapter.ColabCliError("LoRA training sync returned malformed JSON output.")
    return parsed

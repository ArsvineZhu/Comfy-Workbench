"""Detached Colab LoRA training orchestration and live readiness probing."""

from __future__ import annotations

import contextlib
import sys
import threading
import time
from collections.abc import Callable
from typing import Any

from comfy_kit.cloud import colab_kernel, remote_scripts
from comfy_kit.cloud.colab_runner import exec_script
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.remote_io import parse_marker_json, require_drive_mounted
from comfy_kit.manifest import load_kit_config

from .colab_remote_scripts import build_kernel_runner_code, build_poll_script, build_probe_script
from .project import DEFAULT_DRIVE_ROOT, DEFAULT_LORA_CLOUD_ROOT
from .train_progress import parse_train_progress


def resolve_base_model_download(base_model: str) -> tuple[str | None, str | None]:
    """Return `(url, sha256)` for a registered manifest checkpoint when available."""
    try:
        cfg = load_kit_config()
    except (FileNotFoundError, OSError, ValueError):
        return None, None
    for spec in cfg.models:
        if spec.dest == "models/checkpoints" and spec.save_as == base_model:
            return (spec.url or None), (spec.sha256 or None)
    return None, None


def probe_colab_training_readiness(
    *,
    session: str,
    base_model: str,
    project: str,
    drive_root: str = DEFAULT_DRIVE_ROOT,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
) -> dict[str, Any]:
    """Inspect remote Drive, venv, sd-scripts, base checkpoint, GPU VRAM, and training state."""
    proj_dir = f"{lora_root}/projects/{project}"
    work_dir = f"/content/lora_work/{project}"
    script = build_probe_script(work_dir=work_dir, proj_dir=proj_dir, drive_root=drive_root, base_model=base_model)
    rc, output = exec_script(session, script, timeout=30.0, stream=False)
    if rc != 0:
        raise ColabCliError(f"`colab exec -s {session}` probe failed (exit {rc}):\n{output}")
    data = parse_marker_json(output, "LORA_PROBE_BEGIN", "LORA_PROBE_END", label="probe")
    head = str(data.pop("trainLogHead", "") or "")
    tail = str(data.pop("trainLogTail", "") or "")
    raw_epochs = data.get("trainTargetEpochs")
    fallback_epochs = raw_epochs if type(raw_epochs) is int else None
    if head or tail:
        combined = f"{head}\n{tail}" if (head and tail) else (head or tail)
        data["trainProgress"] = parse_train_progress(combined.splitlines(), fallback_total_epochs=fallback_epochs)
    else:
        data.setdefault("trainProgress", None)
    return data


def poll_detached_colab_train(
    *,
    session: str,
    project: str,
    byte_offset: int = 0,
    tail_bytes: int = 16384,
) -> dict[str, Any]:
    """Read incremental remote log bytes and exit status for a detached training run."""
    script = build_poll_script(work_dir=f"/content/lora_work/{project}", byte_offset=byte_offset, tail_bytes=tail_bytes)
    rc, out = exec_script(session, script, timeout=30.0, stream=False)
    if rc != 0:
        raise ColabCliError(f"Failed polling training logs on '{session}' (exit {rc}):\n{out}")
    return parse_marker_json(out, "LORA_POLL_BEGIN", "LORA_POLL_END", label="poll")


def _stop_remote_train(session: str, project: str) -> None:
    pid_file = f"/content/lora_work/{project}/train.pid"
    script = f"""import os, pathlib, signal
p = pathlib.Path({pid_file!r})
if p.is_file():
    try:
        pid = int(p.read_text().strip())
        os.kill(pid, signal.SIGTERM)
    except Exception:
        pass
"""
    with contextlib.suppress(ColabCliError, OSError):
        exec_script(session, script, timeout=20.0, max_retries=1, stream=False)


def _tail_until_exit(
    *,
    session: str,
    project: str,
    byte_offset: int,
    cancel_event: threading.Event | None,
    log_fn: Callable[[str], None] | None,
) -> str:
    def emit(text: str) -> None:
        if not text:
            return
        if log_fn is not None:
            log_fn(text)
        else:
            sys.stdout.write(text)
            sys.stdout.flush()

    collected: list[str] = []
    offset = byte_offset
    stop_sent = False
    idle_missing_polls = 0
    poll_errors = 0
    while True:
        if cancel_event is not None and cancel_event.is_set() and not stop_sent:
            emit("\n[comfy-studio] Sending SIGTERM to remote trainer (waiting for Drive sync)...\n")
            _stop_remote_train(session, project)
            stop_sent = True

        try:
            state = poll_detached_colab_train(session=session, project=project, byte_offset=offset)
            poll_errors = 0
        except ColabCliError:
            poll_errors += 1
            if poll_errors >= 12:
                raise
            delay = min(5.0 * poll_errors, 15.0)
            if cancel_event is not None and not stop_sent:
                cancel_event.wait(delay)
            else:
                time.sleep(delay)
            continue
        offset = int(state.get("nextOffset", offset))
        chunk = str(state.get("chunk", ""))
        if chunk:
            emit(chunk)
            collected.append(chunk)
        exit_code = state.get("exitCode")
        if exit_code is not None:
            code_int = int(exit_code)
            if code_int != 0 and not stop_sent:
                raise ColabCliError(f"Remote training failed with exit code {code_int}")
            return "".join(collected)
        if not state.get("running", False):
            idle_missing_polls += 1
            if idle_missing_polls >= 4:
                raise ColabCliError("Remote training process disappeared without recording an exit code.")
        else:
            idle_missing_polls = 0
        if cancel_event is not None and not stop_sent:
            cancel_event.wait(3.0)
        else:
            time.sleep(3.0)


def _cleanup_idle_kernel(session: str, kernel_id: str) -> None:
    cleaned = kernel_id.strip()
    if cleaned:
        with contextlib.suppress(ColabCliError, OSError):
            colab_kernel.delete_kernel(session, cleaned)


def ensure_training_kernel_watchdog(*, session: str, project: str) -> str | None:
    """Attach a dedicated busy Jupyter kernel to keep Colab backend liveness active during detached training."""
    state = poll_detached_colab_train(session=session, project=project, byte_offset=0, tail_bytes=0)
    pid = state.get("pid")
    if not state.get("running") or not pid:
        return None
    existing_kid = str(state.get("kernelId") or "").strip()
    if existing_kid:
        kernels = colab_kernel.list_kernels(session)
        if any(k.get("id") == existing_kid and k.get("execution_state") == "busy" for k in kernels):
            return existing_kid
        _cleanup_idle_kernel(session, existing_kid)
    code = build_kernel_runner_code(work_dir=f"/content/lora_work/{project}", watch_pid=int(pid))
    kernel_id, _ = colab_kernel.start_background_kernel_job(
        session, code, ready_marker="LORA_WATCHDOG_READY", ready_timeout_s=30.0
    )
    return kernel_id


def start_detached_colab_train(
    *,
    session: str,
    project: str,
    preset: str | None = None,
    resume: bool = False,
    target_steps: int | None = None,
    max_train_steps: int | None = None,
    base_model: str | None = None,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
    drive_root: str = DEFAULT_DRIVE_ROOT,
    cancel_event: threading.Event | None = None,
    log_fn: Callable[[str], None] | None = None,
) -> str:
    """Launch `run_train.py` inside a dedicated active Colab Jupyter kernel and stream its log."""
    require_drive_mounted(session, drive_root)

    run_py = f"{lora_root}/toolchain/src/comfy_studio/lora/remote/run_train.py"
    argv = ["/usr/bin/python3", run_py, "--project-dir", f"{lora_root}/projects/{project}", "--drive-root", drive_root]
    if preset:
        argv.extend(["--preset", preset])
    if target_steps is not None:
        argv.extend(["--target-steps", str(target_steps)])
    if max_train_steps is not None:
        argv.extend(["--max-train-steps", str(max_train_steps)])
    if base_model:
        model_url, model_sha = resolve_base_model_download(base_model)
        if model_url:
            argv.extend(["--model-url", model_url])
        if model_sha:
            argv.extend(["--model-sha256", model_sha])
    if resume:
        argv.append("--resume")

    with contextlib.suppress(ColabCliError, OSError):
        prev = poll_detached_colab_train(session=session, project=project, byte_offset=0, tail_bytes=0)
        _cleanup_idle_kernel(session, str(prev.get("kernelId") or ""))

    work_dir = f"/content/lora_work/{project}"
    code = build_kernel_runner_code(work_dir=work_dir, argv=argv)
    hf_env: dict[str, str] | None = None
    with contextlib.suppress(FileNotFoundError, OSError, ValueError):
        hf_env = remote_scripts.resolve_hf_env(load_kit_config()) or None
    colab_kernel.start_background_kernel_job(
        session, code, ready_marker="LORA_DETACHED_PID", env=hf_env, ready_timeout_s=45.0
    )
    return _tail_until_exit(session=session, project=project, byte_offset=0, cancel_event=cancel_event, log_fn=log_fn)


def stream_existing_colab_train(
    *,
    session: str,
    project: str,
    cancel_event: threading.Event | None = None,
    log_fn: Callable[[str], None] | None = None,
) -> str:
    """Attach log streaming and a watchdog kernel to an already-running Colab training job."""
    attached_kid: str | None = None
    with contextlib.suppress(ColabCliError, OSError):
        attached_kid = ensure_training_kernel_watchdog(session=session, project=project)
    if attached_kid and log_fn is not None:
        log_fn(f"[comfy-studio] Active Colab watchdog kernel: {attached_kid}\n")
    return _tail_until_exit(session=session, project=project, byte_offset=0, cancel_event=cancel_event, log_fn=log_fn)

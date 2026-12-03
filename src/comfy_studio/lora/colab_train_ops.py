"""Detached Colab LoRA training orchestration and live readiness probing."""

from __future__ import annotations

import contextlib
import json
import sys
import threading
import time
from collections.abc import Callable
from typing import Any, cast

from comfy_kit.cloud import colab_sdk_adapter, remote_scripts
from comfy_kit.cloud.colab_runner import ColabCliError, check_drive_mounted, exec_script
from comfy_kit.manifest import load_kit_config

from .project import DEFAULT_DRIVE_ROOT, DEFAULT_LORA_CLOUD_ROOT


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


def _parse_marker_json(output: str, begin_marker: str, end_marker: str) -> dict[str, Any]:
    start = output.find(begin_marker)
    end = output.find(end_marker)
    if start < 0 or end <= start:
        raise ColabCliError(f"Unexpected payload from Colab:\n{output}")
    raw = output[start + len(begin_marker) : end].strip()
    parsed: object = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ColabCliError("Expected JSON object payload from Colab.")
    return cast(dict[str, Any], parsed)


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
    script = f"""import json, os, pathlib, subprocess, urllib.request
drive_ok = os.path.isdir({drive_root!r})
venv_ok = pathlib.Path("/content/lora_train_venv/bin/accelerate").is_file()
sd_ok = pathlib.Path("/content/sd-scripts/sdxl_train_network.py").is_file()
base_path = ""
for cand in (
    pathlib.Path("/content/models_nvme/checkpoints") / {base_model!r},
    pathlib.Path({drive_root!r}) / "models" / "checkpoints" / {base_model!r},
):
    if cand.is_file():
        base_path = str(cand)
        break
gpu_name, used_mib, free_mib, total_mib = "", 0, 0, 0
try:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=name,memory.used,memory.free,memory.total", "--format=csv,noheader,nounits"],
        text=True,
    ).strip().splitlines()[0]
    parts = [p.strip() for p in out.split(",")]
    if len(parts) == 4:
        gpu_name, used_mib, free_mib, total_mib = parts[0], int(parts[1]), int(parts[2]), int(parts[3])
except Exception:
    pass
comfy_running, comfy_queue = False, 0
try:
    with urllib.request.urlopen("http://127.0.0.1:8188/queue", timeout=1.5) as resp:
        q = json.loads(resp.read())
    comfy_running = True
    comfy_queue = len(q.get("queue_running", [])) + len(q.get("queue_pending", []))
except Exception:
    pass
pid_file = pathlib.Path({work_dir!r}) / "train.pid"
exit_file = pathlib.Path({work_dir!r}) / "train.exit"
train_pid, train_running = None, False
if pid_file.is_file() and not exit_file.is_file():
    try:
        cand_pid = int(pid_file.read_text().strip())
        if pathlib.Path(f"/proc/{{cand_pid}}").exists():
            train_pid, train_running = cand_pid, True
    except Exception:
        pass
ckpts = []
ckpt_dir = pathlib.Path({proj_dir!r}) / "04_output" / "checkpoints"
if ckpt_dir.is_dir():
    ckpts = sorted(p.name for p in ckpt_dir.glob("*.safetensors"))
print("LORA_PROBE_BEGIN")
print(json.dumps({{
    "sessionOnline": True,
    "driveMounted": drive_ok,
    "venvReady": venv_ok,
    "sdScriptsReady": sd_ok,
    "baseModelReady": bool(base_path),
    "baseModelPath": base_path,
    "gpuName": gpu_name,
    "vramUsedMiB": used_mib,
    "vramFreeMiB": free_mib,
    "vramTotalMiB": total_mib,
    "comfyRunning": comfy_running,
    "comfyQueueRunning": comfy_queue,
    "trainRunning": train_running,
    "trainPid": train_pid,
    "remoteCheckpoints": ckpts,
}}))
print("LORA_PROBE_END")
"""
    rc, output = exec_script(session, script, timeout=30.0, stream=False)
    if rc != 0:
        raise ColabCliError(f"`colab exec -s {session}` probe failed (exit {rc}):\n{output}")
    return _parse_marker_json(output, "LORA_PROBE_BEGIN", "LORA_PROBE_END")


def poll_detached_colab_train(
    *,
    session: str,
    project: str,
    byte_offset: int = 0,
    tail_bytes: int = 16384,
) -> dict[str, Any]:
    """Read incremental remote log bytes and exit status for a detached training run."""
    work_dir = f"/content/lora_work/{project}"
    script = f"""import json, pathlib
w = pathlib.Path({work_dir!r})
log_p = w / "train.log"
pid_p = w / "train.pid"
exit_p = w / "train.exit"
kernel_p = w / "train.kernel"
offset = {int(byte_offset)}
chunk, next_off = "", offset
if log_p.is_file():
    size = log_p.stat().st_size
    if offset == 0 and size > {int(tail_bytes)}:
        offset = size - {int(tail_bytes)}
    with log_p.open("rb") as fh:
        fh.seek(min(offset, size))
        data = fh.read(65536)
        next_off = fh.tell()
    chunk = data.decode("utf-8", errors="replace")
pid, running, exit_code = None, False, None
kid = kernel_p.read_text(encoding="utf-8", errors="replace").strip() if kernel_p.is_file() else ""
if exit_p.is_file():
    try:
        exit_code = int(exit_p.read_text().strip())
    except Exception:
        exit_code = 1
elif pid_p.is_file():
    try:
        pid = int(pid_p.read_text().strip())
        running = pathlib.Path(f"/proc/{{pid}}").exists()
    except Exception:
        pass
out = {{"running": running, "pid": pid, "exitCode": exit_code, "nextOffset": next_off, "chunk": chunk, "kernelId": kid}}
print("LORA_POLL_BEGIN")
print(json.dumps(out))
print("LORA_POLL_END")
"""
    rc, out = exec_script(session, script, timeout=30.0, stream=False)
    if rc != 0:
        raise ColabCliError(f"Failed polling training logs on '{session}' (exit {rc}):\n{out}")
    return _parse_marker_json(out, "LORA_POLL_BEGIN", "LORA_POLL_END")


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
            time.sleep(min(5.0 * poll_errors, 15.0))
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
        time.sleep(3.0)


def _cleanup_idle_kernel(session: str, kernel_id: str) -> None:
    cleaned = kernel_id.strip()
    if cleaned:
        with contextlib.suppress(ColabCliError, OSError):
            colab_sdk_adapter.delete_kernel(session, cleaned)


def _build_kernel_runner_code(*, work_dir: str, argv: list[str] | None = None, watch_pid: int | None = None) -> str:
    prelude = f"""import pathlib, re, subprocess, time
w = pathlib.Path({work_dir!r})
w.mkdir(parents=True, exist_ok=True)
kid = ""
try:
    from ipykernel.connect import get_connection_file
    m = re.search(r"kernel-([0-9a-f-]+)\\.json$", pathlib.Path(get_connection_file()).name)
    if m:
        kid = m.group(1)
except Exception:
    pass
(w / "train.kernel").write_text(kid, encoding="utf-8")
"""
    if argv is not None:
        body = f"""for stale in ("train.exit", "train.exit.tmp", "train.pid"):
    (w / stale).unlink(missing_ok=True)
log_f = (w / "train.log").open("wb")
proc = subprocess.Popen(
    {argv!r}, stdout=log_f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True
)
(w / "train.pid").write_text(str(proc.pid), encoding="utf-8")
print(f"LORA_DETACHED_PID {{proc.pid}} kernel={{kid}}", flush=True)
started = time.monotonic()
last_hb = started
rc = 1
try:
    while proc.poll() is None:
        time.sleep(1.0)
        now = time.monotonic()
        if now - last_hb >= 30.0:
            print(f"[train-kernel] pid={{proc.pid}} alive={{int(now - started)}}s", flush=True)
            last_hb = now
    rc = proc.wait()
finally:
    log_f.close()
tmp_exit = w / "train.exit.tmp"
tmp_exit.write_text(str(rc), encoding="utf-8")
tmp_exit.replace(w / "train.exit")
print(f"[train-kernel] exited rc={{rc}}", flush=True)
"""
        return prelude + body
    target_pid = int(watch_pid or 0)
    body = f"""print(f"LORA_WATCHDOG_READY {target_pid} kernel={{kid}}", flush=True)
started = time.monotonic()
last_hb = started
while not (w / "train.exit").is_file() and pathlib.Path(f"/proc/{target_pid}").exists():
    time.sleep(1.0)
    now = time.monotonic()
    if now - last_hb >= 30.0:
        print(f"[train-watchdog] pid={target_pid} alive={{int(now - started)}}s", flush=True)
        last_hb = now
print(f"[train-watchdog] pid={target_pid} finished", flush=True)
"""
    return prelude + body


def ensure_training_kernel_watchdog(*, session: str, project: str) -> str | None:
    """Attach a dedicated busy Jupyter kernel to keep Colab backend liveness active during detached training."""
    state = poll_detached_colab_train(session=session, project=project, byte_offset=0, tail_bytes=0)
    pid = state.get("pid")
    if not state.get("running") or not pid:
        return None
    existing_kid = str(state.get("kernelId") or "").strip()
    if existing_kid:
        kernels = colab_sdk_adapter.list_kernels(session)
        if any(k.get("id") == existing_kid and k.get("execution_state") == "busy" for k in kernels):
            return existing_kid
        _cleanup_idle_kernel(session, existing_kid)
    code = _build_kernel_runner_code(work_dir=f"/content/lora_work/{project}", watch_pid=int(pid))
    kernel_id, _ = colab_sdk_adapter.start_background_kernel_job(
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
    if not check_drive_mounted(session, drive_root):
        raise ColabCliError(f"Google Drive is not mounted at {drive_root} on session '{session}'.")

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
    code = _build_kernel_runner_code(work_dir=work_dir, argv=argv)
    hf_env: dict[str, str] | None = None
    with contextlib.suppress(FileNotFoundError, OSError, ValueError):
        hf_env = remote_scripts.resolve_hf_env(load_kit_config()) or None
    colab_sdk_adapter.start_background_kernel_job(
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

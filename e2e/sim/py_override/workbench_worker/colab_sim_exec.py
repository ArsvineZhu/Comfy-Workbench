"""Simulated Colab script execution handlers for LoRA probe/poll/deploy and runtime setup."""

from __future__ import annotations

import json
import re
from typing import cast

from workbench_worker.rpc import RequestContext

from . import sim_state

_PROJECT_WORK_RE = re.compile(r"/content/lora_work/([A-Za-z0-9._-]+)")
_PROJECT_DRIVE_RE = re.compile(r"projects/([A-Za-z0-9._-]+)")
_BASE_MODEL_RE = re.compile(r"base_model\s*=\s*['\"]([^'\"]+)['\"]")
_CHOSEN_RE = re.compile(r"chosen\s*=\s*['\"]([^'\"]*)['\"]")
_OFFSET_RE = re.compile(r"offset(?:\s*,\s*tail_bytes)?\s*=\s*(\d+)")


def extract_project_name(script: str) -> str:
    for pattern in (_PROJECT_WORK_RE, _PROJECT_DRIVE_RE):
        match = pattern.search(script)
        if match:
            return match.group(1)
    return "e2e-char"


def _extract_base_model(script: str) -> str:
    match = _BASE_MODEL_RE.search(script)
    return match.group(1) if match else "waiIllustriousSDXL_v170.safetensors"


def _extract_poll_offset(script: str) -> int:
    match = _OFFSET_RE.search(script)
    return int(match.group(1)) if match else 0


def _project_checkpoints(state: dict[str, object], project: str) -> list[str]:
    raw = state.get("remoteCheckpoints")
    if isinstance(raw, dict):
        mapping = cast(dict[object, object], raw)
        if project in mapping and isinstance(mapping[project], list):
            return [str(item) for item in cast(list[object], mapping[project])]
    elif isinstance(raw, list):
        return [str(item) for item in cast(list[object], raw)]
    return [f"{project}-000010.safetensors", f"{project}-000005.safetensors"]


def _handle_lora_probe(script: str) -> tuple[int, str]:
    state = sim_state.load_state()
    project = extract_project_name(script)
    base_model = _extract_base_model(script)
    drive_mounted = bool(state.get("driveMounted", False))
    base_model_ready = bool(state.get("baseModelReady", True))
    train_running = bool(state.get("trainRunning", False))
    train_resumed = bool(state.get("trainResumed", False))
    poll_step = sim_state.as_int(state.get("trainPollStep"), 0)
    checkpoints = _project_checkpoints(state, project)

    if train_running:
        pct = min(90, max(10, (poll_step + 1) * 25))
        train_pid: int | None = 4242
        target_epochs: int | None = 10
        target_steps: int | None = 100
        log_head = "Resuming training from checkpoint\n" if train_resumed else "Starting LoRA training\n"
        log_tail = f"steps:  {pct}%|#####     | {pct}/100 [00:10<00:10,  5.00it/s, avr_loss=0.075]\n"
    else:
        train_pid = None
        target_epochs = None
        target_steps = None
        log_head = ""
        log_tail = ""

    payload = {
        "sessionOnline": True,
        "driveMounted": drive_mounted,
        "venvReady": True,
        "sdScriptsReady": True,
        "baseModelReady": base_model_ready,
        "baseModelPath": f"/content/models_nvme/checkpoints/{base_model}" if base_model_ready else None,
        "gpuName": "NVIDIA L4",
        "vramUsedMiB": 2048,
        "vramFreeMiB": 20986,
        "vramTotalMiB": 23034,
        "comfyRunning": False,
        "comfyQueueRunning": 0,
        "trainRunning": train_running,
        "trainPid": train_pid,
        "remoteCheckpoints": checkpoints,
        "trainTargetEpochs": target_epochs,
        "trainTargetSteps": target_steps,
        "trainLogHead": log_head,
        "trainLogTail": log_tail,
    }
    return 0, f"LORA_PROBE_BEGIN\n{json.dumps(payload)}\nLORA_PROBE_END\n"


def _handle_lora_poll(script: str) -> tuple[int, str]:
    project = extract_project_name(script)
    offset = _extract_poll_offset(script)
    step = 0
    stopped = False
    resumed = False
    fail_exit_code: int | None = None

    def _advance(state: dict[str, object]) -> None:
        nonlocal step, stopped, resumed, fail_exit_code
        stopped = bool(state.get("trainStopped", False))
        resumed = bool(state.get("trainResumed", False))
        raw_fail = state.get("trainFailExitCode")
        if isinstance(raw_fail, int) and not isinstance(raw_fail, bool) and raw_fail != 0:
            fail_exit_code = raw_fail
        current = sim_state.as_int(state.get("trainPollStep"), 0) + 1
        state["trainPollStep"] = current
        step = current
        if stopped or fail_exit_code is not None or current > 1:
            state["trainRunning"] = False
        else:
            state["trainRunning"] = True

    sim_state.mutate_state(_advance)

    if stopped:
        chunk = "Training stopped\n"
        payload: dict[str, object] = {
            "running": False,
            "pid": 4242,
            "exitCode": 143,
            "nextOffset": offset + len(chunk),
            "chunk": chunk,
            "resumed": resumed,
        }
    elif fail_exit_code is not None:
        chunk = f"RuntimeError: simulated training failure (exit {fail_exit_code})\n"
        payload = {
            "running": False,
            "pid": 4242,
            "exitCode": fail_exit_code,
            "nextOffset": offset + len(chunk),
            "chunk": chunk,
            "resumed": resumed,
        }
    elif step <= 1:
        prefix = "Resuming training from checkpoint\n" if (resumed and offset == 0) else ""
        chunk = f"{prefix}steps:  50%|#####     | 50/100 [00:10<00:10,  5.00it/s, avr_loss=0.082]\n"
        payload = {
            "running": True,
            "pid": 4242,
            "exitCode": None,
            "nextOffset": offset + len(chunk),
            "chunk": chunk,
            "resumed": resumed,
        }
    else:
        ckpt_name = f"{project}-000010.safetensors"
        chunk = (
            f"steps: 100%|##########| 100/100 [00:20<00:00,  5.00it/s, avr_loss=0.051]\nSaved checkpoint {ckpt_name}\n"
        )
        payload = {
            "running": False,
            "pid": 4242,
            "exitCode": 0,
            "nextOffset": offset + len(chunk),
            "chunk": chunk,
            "resumed": resumed,
        }

    return 0, f"LORA_POLL_BEGIN\n{json.dumps(payload)}\nLORA_POLL_END\n"


def _handle_lora_deploy(script: str) -> tuple[int, str]:
    project = extract_project_name(script)
    match = _CHOSEN_RE.search(script)
    chosen = match.group(1).strip() if match else ""
    state = sim_state.load_state()
    available = _project_checkpoints(state, project)

    if chosen:
        if chosen not in available:
            return 1, f"ERROR: Checkpoint '{chosen}' not found for project '{project}'. Available: {available}\n"
        target = chosen
    else:
        if not available:
            return 1, f"ERROR: No checkpoints available to deploy for project '{project}'.\n"
        target = available[0]

    def _record_deployed(s: dict[str, object]) -> None:
        cur = s.get("deployedLoras")
        items = [str(x) for x in cast(list[object], cur)] if isinstance(cur, list) else []
        if target not in items:
            items.append(target)
        s["deployedLoras"] = items

    sim_state.mutate_state(_record_deployed)
    return 0, f"LORA_DEPLOY_BEGIN\n{json.dumps({'deployed': target})}\nLORA_DEPLOY_END\n"


def exec_output_for_script(script: str, ctx: RequestContext) -> tuple[int, str]:
    if "LORA_PROBE_BEGIN" in script:
        return _handle_lora_probe(script)

    if "LORA_EXTRACT_OK" in script:
        return 0, "LORA_EXTRACT_OK\n"

    if "setup_train_env.py" in script:
        ctx.log("info", "[lora] Simulated training environment verified")
        return 0, "TRAIN_ENV_READY\n"

    if "LORA_POLL_BEGIN" in script:
        return _handle_lora_poll(script)

    if "LORA_DEPLOY_BEGIN" in script:
        return _handle_lora_deploy(script)

    if "train.pid" in script and "SIGTERM" in script:

        def _stop(s: dict[str, object]) -> None:
            s["trainStopped"] = True
            s["trainRunning"] = False

        sim_state.mutate_state(_stop)
        return 0, "STOP_SIGNAL_SENT\n"

    if "LIVE_SYNC_APPLIED" in script:
        return 0, "LIVE_SYNC_APPLIED\n"

    if "SETUP_COMPLETE" in script:
        return 0, "SETUP_COMPLETE\n"

    if "COMFYUI_READY" in script:
        return 0, "COMFYUI_READY on 127.0.0.1:8188\n"

    if "SHARE_URL=" in script:
        return 0, "SHARE_URL=https://e2e-mock-comfy.trycloudflare.com\n"

    return 0, "[colab] Simulated command completed\n"

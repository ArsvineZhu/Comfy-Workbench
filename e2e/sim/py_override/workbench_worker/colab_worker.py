"""Simulated Google Colab JSON-RPC worker for full-stack E2E tests."""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
import uuid
from collections.abc import Callable
from io import BytesIO
from pathlib import Path
from typing import IO, Any, cast

from PIL import Image, ImageDraw

from . import sim_state
from .rpc import (
    INVALID_PARAMS,
    JsonDict,
    JsonRpcServer,
    RequestContext,
    WorkerRpcError,
    optional_bool,
    optional_float,
    optional_int,
    optional_str,
    require_str,
)
from .vision.oklab import analyze_image
from .vision.u2net import SubjectMask


def _is_nsfw_image(image_path: Path) -> bool:
    state = sim_state.load_state()
    if state.get("visionForceNsfw"):
        return True
    try:
        with Image.open(image_path) as img:
            return str(img.info.get("e2e_nsfw", "")).strip() == "1"
    except OSError:
        return False


def _mock_categories(nsfw: bool) -> dict[str, dict[str, float]]:
    if nsfw:
        return {
            "rating": {"explicit": 0.96},
            "general": {"nsfw": 0.94, "1girl": 0.92, "blue_hair": 0.85},
            "character": {"test_char": 0.89},
        }
    return {
        "rating": {"general": 0.96},
        "general": {"1girl": 0.95, "solo": 0.91, "blue_hair": 0.84},
        "character": {"test_char": 0.88},
    }


def _make_mask_for_image(image_path: Path) -> SubjectMask:
    with Image.open(image_path) as img:
        width, height = img.size
    mask_img = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(mask_img)
    draw.rectangle(
        [width // 4, height // 4, max(width // 4 + 1, (3 * width) // 4), max(height // 4 + 1, (3 * height) // 4)],
        fill=255,
    )
    buf = BytesIO()
    mask_img.save(buf, format="PNG")
    return SubjectMask.from_png_bytes(buf.getvalue())


def _exec_output_for_script(script: str, ctx: RequestContext) -> str:
    if "LORA_PROBE_BEGIN" in script:
        payload = {
            "sessionOnline": True,
            "driveMounted": True,
            "venvReady": True,
            "sdScriptsReady": True,
            "baseModelReady": True,
            "baseModelPath": "/content/models_nvme/checkpoints/waiIllustriousSDXL_v170.safetensors",
            "gpuName": "NVIDIA L4",
            "vramUsedMiB": 2048,
            "vramFreeMiB": 20986,
            "vramTotalMiB": 23034,
            "comfyRunning": False,
            "comfyQueueRunning": 0,
            "trainRunning": False,
            "trainPid": None,
            "remoteCheckpoints": ["e2e-char-000010.safetensors", "e2e-char-000005.safetensors"],
            "trainTargetEpochs": None,
            "trainTargetSteps": None,
            "trainLogHead": "",
            "trainLogTail": "",
        }
        return f"LORA_PROBE_BEGIN\n{json.dumps(payload)}\nLORA_PROBE_END\n"

    if "LORA_EXTRACT_OK" in script:
        return "LORA_EXTRACT_OK\n"

    if "setup_train_env.py" in script:
        ctx.log("info", "[lora] Simulated training environment verified")
        return "TRAIN_ENV_READY\n"

    if "LORA_POLL_BEGIN" in script:
        step = 0
        stopped = False

        def _advance(state: dict[str, object]) -> None:
            nonlocal step, stopped
            stopped = bool(state.get("trainStopped", False))
            current = sim_state.as_int(state.get("trainPollStep"), 0) + 1
            state["trainPollStep"] = current
            step = current

        sim_state.mutate_state(_advance)
        if stopped:
            payload = {"running": False, "pid": 4242, "exitCode": 143, "nextOffset": 120, "chunk": "Training stopped\n"}
        elif step <= 1:
            chunk = "steps:  50%|#####     | 50/100 [00:10<00:10,  5.00it/s, avr_loss=0.082]\n"
            payload = {"running": True, "pid": 4242, "exitCode": None, "nextOffset": len(chunk), "chunk": chunk}
        else:
            chunk = (
                "steps: 100%|##########| 100/100 [00:20<00:00,  5.00it/s, avr_loss=0.051]\n"
                "Saved checkpoint test_lora.safetensors\n"
            )
            payload = {"running": False, "pid": 4242, "exitCode": 0, "nextOffset": 80 + len(chunk), "chunk": chunk}
        return f"LORA_POLL_BEGIN\n{json.dumps(payload)}\nLORA_POLL_END\n"

    if "LORA_DEPLOY_BEGIN" in script:
        match = re.search(r"chosen\s*=\s*['\"]([^'\"]*)['\"]", script)
        chosen = match.group(1).strip() if match else ""
        return f"LORA_DEPLOY_BEGIN\n{json.dumps({'deployed': chosen or 'test_lora.safetensors'})}\nLORA_DEPLOY_END\n"

    if "train.pid" in script and "SIGTERM" in script:
        sim_state.mutate_state(lambda s: s.__setitem__("trainStopped", True))
        return "STOP_SIGNAL_SENT\n"

    if "LIVE_SYNC_APPLIED" in script:
        return "LIVE_SYNC_APPLIED\n"

    if "SETUP_COMPLETE" in script:
        return "SETUP_COMPLETE\n"

    if "COMFYUI_READY" in script:
        return "COMFYUI_READY on 127.0.0.1:8188\n"

    if "SHARE_URL=" in script:
        return "SHARE_URL=https://e2e-mock-comfy.trycloudflare.com\n"

    return "[colab] Simulated command completed\n"


def _session_record(session: str, gpu: str | None) -> dict[str, object]:
    hw = (gpu or "L4").strip().upper()
    return {
        "name": session,
        "endpoint": f"m-e2e-{session}",
        "hardware": hw,
        "shape": "STANDARD",
        "variant": "DEFAULT" if hw == "CPU" else "GPU",
        "isTracked": True,
    }


def _parse_optional_str_dict(raw: object, field: str) -> dict[str, str] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise WorkerRpcError(f"Parameter '{field}' must be an object.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return {str(k): str(v) for k, v in cast(dict[object, object], raw).items()}


def build_colab_server(
    *,
    stdin: IO[bytes] | None = None,
    stdout: IO[bytes] | None = None,
) -> JsonRpcServer:
    pending_flows: dict[str, str] = {}
    server = JsonRpcServer(stdin=stdin, stdout=stdout, on_shutdown=pending_flows.clear)

    def handle_auth_status(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        state = sim_state.load_state()
        authed = bool(state.get("authenticated", False))
        account = sim_state.as_str(state.get("account"), "e2e-user@example.com") if authed else None
        return {
            "authenticated": authed,
            "account": account,
            "credentialsPath": str(Path.cwd() / "mock_colab_creds.json") if authed else None,
            "error": None,
        }

    def handle_auth_start(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        flow_id = uuid.uuid4().hex[:16]
        pending_flows[flow_id] = flow_id
        return {
            "flowId": flow_id,
            "authUrl": "https://accounts.google.com/o/oauth2/auth?client_id=e2e-mock",
        }

    def handle_auth_complete(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        flow_id = require_str(params, "flowId")
        code = require_str(params, "code").strip()
        if flow_id not in pending_flows:
            raise WorkerRpcError("Authorization session not found", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        if not code:
            raise WorkerRpcError("Authorization code is empty", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        pending_flows.pop(flow_id, None)

        def _set_auth(state: dict[str, object]) -> None:
            state["authenticated"] = True
            state["account"] = "e2e-oauth@example.com"

        sim_state.mutate_state(_set_auth)
        return {"ok": True}

    def handle_auth_logout(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        pending_flows.clear()

        def _clear(state: dict[str, object]) -> None:
            state["authenticated"] = False
            state["account"] = None

        sim_state.mutate_state(_clear)
        return {"ok": True}

    def handle_sessions_list(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        state = sim_state.load_state()
        raw = state.get("sessions")
        sessions = list(cast(list[object], raw)) if isinstance(raw, list) else []
        return {"sessions": sessions}

    def handle_sessions_create(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session_name = require_str(params, "session")
        gpu = optional_str(params, "gpu")
        ctx.log("info", f"[colab] Creating session '{session_name}'...")

        if sim_state.consume_int_decrement("createFail503Count") > 0:
            raise WorkerRpcError(
                "HTTP 503 Service Unavailable: Cannot connect to GPU backend", error_code="GPU_UNAVAILABLE"
            )

        block_s = sim_state.as_float(sim_state.load_state().get("createBlockSeconds"), 0.0)
        if block_s > 0:
            deadline = time.monotonic() + block_s
            while time.monotonic() < deadline:
                if ctx.cancelled.is_set():
                    raise WorkerRpcError("Colab command cancelled.", error_code="CANCELLED")
                time.sleep(0.05)

        ctx.check_cancelled()
        record = _session_record(session_name, gpu)

        def _add(state: dict[str, object]) -> None:
            existing = [
                s
                for s in cast(list[object], state.get("sessions") or [])
                if isinstance(s, dict) and s.get("name") != session_name
            ]
            existing.append(record)
            state["sessions"] = existing

        sim_state.mutate_state(_add)
        return {"session": record}

    def handle_sessions_stop(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        session_name = optional_str(params, "session")
        endpoint = optional_str(params, "endpoint")
        if session_name is None and endpoint is None:
            raise WorkerRpcError(
                "Either 'session' or 'endpoint' must be provided.", error_code="INVALID_INPUT", code=INVALID_PARAMS
            )

        def _remove(state: dict[str, object]) -> None:
            cur = state.get("sessions")
            if not isinstance(cur, list):
                return
            state["sessions"] = [
                s
                for s in cast(list[object], cur)
                if not (
                    isinstance(s, dict)
                    and (
                        (session_name is not None and s.get("name") == session_name)
                        or (endpoint is not None and s.get("endpoint") == endpoint)
                    )
                )
            ]

        sim_state.mutate_state(_remove)
        return {"stopped": True}

    def handle_sessions_usage(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        state = sim_state.load_state()
        cur = state.get("sessions")
        count = len(cast(list[object], cur)) if isinstance(cur, list) else 0
        return {"balance": 99.5, "rateHourly": 1.96, "activeAssignments": count}

    def handle_drive_check(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        _ = require_str(params, "driveRoot")
        state = sim_state.load_state()
        return {"mounted": bool(state.get("driveMounted", False))}

    def handle_drive_mount(params: JsonDict, ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        drive_root = require_str(params, "driveRoot")
        ctx.check_cancelled()
        if sim_state.consume_bool_flag("mountPromptOnce"):
            prompt_id = f"colab_drivemount_auth:{ctx.request_id}:1"
            reply = ctx.prompt(
                prompt_id,
                "colab_drivemount_auth",
                "Opened simulated authorization page. Grant access or submit reply to mount Google Drive.",
                url="https://accounts.google.com/o/oauth2/mock-drive-auth",
                timeout_s=30.0,
            )

            def _record_reply(state: dict[str, object]) -> None:
                replies = state.get("mountPromptReplies")
                items = list(cast(list[object], replies)) if isinstance(replies, list) else []
                items.append(reply)
                state["mountPromptReplies"] = items

            sim_state.mutate_state(_record_reply)
            ctx.check_cancelled()
            ctx.log("info", "[colab] Credentials propagated. Resuming mount...")

        sim_state.mutate_state(lambda s: s.__setitem__("driveMounted", True))
        ctx.log("info", f"Mounted at {drive_root}")
        return {"mounted": True}

    def handle_exec(params: JsonDict, ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        script = require_str(params, "script")
        _ = optional_float(params, "timeoutS", 0.0)
        _ = _parse_optional_str_dict(params.get("env"), "env")
        stream = optional_bool(params, "stream", True)
        ctx.check_cancelled()
        output = _exec_output_for_script(script, ctx)
        if stream:
            for line in output.splitlines():
                ctx.log("info", line)
        return {"exitCode": 0, "output": output}

    def handle_upload_chunked(params: JsonDict, ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        local_path = Path(require_str(params, "localPath"))
        if not local_path.is_file():
            raise WorkerRpcError(
                f"Upload file not found: {local_path}", error_code="INVALID_INPUT", code=INVALID_PARAMS
            )
        ctx.check_cancelled()
        sim_state.mutate_state(lambda s: s.__setitem__("uploadCount", sim_state.as_int(s.get("uploadCount"), 0) + 1))
        size = local_path.stat().st_size
        ctx.progress("upload_chunk", 1, 1, f"Uploading part 1/1 ({size} bytes)")
        return {"partPaths": ["/content/_sync_part_0"], "usedSshFallback": False}

    def handle_kernel_list(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        return {"kernels": [{"id": "mock-kernel-1", "name": "python3", "executionState": "idle"}]}

    def handle_kernel_delete(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        _ = (require_str(params, "session"), require_str(params, "kernelId"))
        return {"deleted": True}

    def handle_kernel_start_bg(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        _ = require_str(params, "code")
        ready_marker = require_str(params, "readyMarker")

        def _reset(state: dict[str, object]) -> None:
            state["trainPollStep"] = 0
            state["trainStopped"] = False

        sim_state.mutate_state(_reset)
        return {"kernelId": "mock-kernel-1", "output": f"{ready_marker} 4242\n"}

    def handle_vision_batch(params: JsonDict, ctx: RequestContext) -> JsonDict:
        raw_items = params.get("items")
        if not isinstance(raw_items, list):
            raise WorkerRpcError("Parameter 'items' must be a list.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        out_dir_raw = optional_str(params, "outputMaskDir")
        out_dir = Path(out_dir_raw) if out_dir_raw else None
        if out_dir is not None:
            out_dir.mkdir(parents=True, exist_ok=True)
        with_palette = optional_bool(params, "withPalette", False)
        threshold = optional_float(params, "threshold", 0.5)
        color_count = optional_int(params, "colorCount", 5)
        use_subject_mask = optional_bool(params, "useSubjectMask", True)

        results: dict[str, dict[str, object]] = {}
        for raw_entry in cast(list[object], raw_items):
            if not isinstance(raw_entry, dict):
                continue
            item_id = str(raw_entry.get("id") or "")
            image_path = Path(str(raw_entry.get("imagePath") or ""))
            if not image_path.is_file():
                raise WorkerRpcError(f"Image not found: {image_path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
            ctx.check_cancelled()
            mask = _make_mask_for_image(image_path) if use_subject_mask else None
            mask_path: str | None = None
            if mask is not None and out_dir is not None:
                safe_id = hashlib.sha256(item_id.encode("utf-8")).hexdigest()[:24]
                target = out_dir / f"{safe_id}.png"
                mask.write_png_atomic(target)
                mask_path = str(target)
            palette_payload: dict[str, object] | None = None
            if with_palette:
                with Image.open(image_path) as img:
                    analysis = analyze_image(img, mask=mask, threshold=threshold, color_count=color_count)
                palette_payload = {
                    "isSubject": analysis.is_subject,
                    "coverage": analysis.coverage,
                    "width": analysis.width,
                    "height": analysis.height,
                    "averageHex": analysis.average.hex,
                    "selectedAverageHex": analysis.selected_average.hex,
                    "swatches": [
                        {"hex": s.color.hex, "r": s.color.r, "g": s.color.g, "b": s.color.b, "fraction": s.fraction}
                        for s in analysis.palette
                    ],
                }
            results[item_id] = {
                "categories": _mock_categories(_is_nsfw_image(image_path)),
                "palette": palette_payload,
                "maskPath": mask_path,
            }

        session_name = optional_str(params, "session") or "comfy-l4"
        return {"session": session_name, "results": results}

    def handle_clear_ssh_sessions(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        sim_state.mutate_state(
            lambda s: s.__setitem__("clearedSshCount", sim_state.as_int(s.get("clearedSshCount"), 0) + 1)
        )
        return {"cleared": 1}

    handlers: dict[str, Callable[[JsonDict, RequestContext], JsonDict]] = {
        "colab.auth.status": handle_auth_status,
        "colab.auth.start": handle_auth_start,
        "colab.auth.complete": handle_auth_complete,
        "colab.auth.logout": handle_auth_logout,
        "colab.sessions.list": handle_sessions_list,
        "colab.sessions.create": handle_sessions_create,
        "colab.sessions.stop": handle_sessions_stop,
        "colab.sessions.usage": handle_sessions_usage,
        "colab.drive.check": handle_drive_check,
        "colab.drive.mount": handle_drive_mount,
        "colab.exec": handle_exec,
        "colab.upload_chunked": handle_upload_chunked,
        "colab.kernel.list": handle_kernel_list,
        "colab.kernel.delete": handle_kernel_delete,
        "colab.kernel.start_bg": handle_kernel_start_bg,
        "colab.vision_batch": handle_vision_batch,
        "colab.clear_ssh_sessions": handle_clear_ssh_sessions,
    }
    for method, fn in handlers.items():
        server.register(method, fn)
    return server


def main() -> int:
    _ = (os.getpid(), cast(Any, None))
    return build_colab_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

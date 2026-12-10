"""Simulated Google Colab JSON-RPC worker for full-stack E2E tests."""

from __future__ import annotations

import hashlib
import os
import time
import uuid
from collections.abc import Callable
from io import BytesIO
from pathlib import Path
from typing import IO, Any, cast

from PIL import Image, ImageDraw, UnidentifiedImageError

from workbench_worker.rpc import (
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
from workbench_worker.vision.oklab import analyze_image
from workbench_worker.vision.u2net import SubjectMask

from . import sim_state
from .colab_sim_exec import exec_output_for_script


def _is_nsfw_image(image_path: Path) -> bool:
    state = sim_state.load_state()
    if state.get("visionForceNsfw"):
        return True
    try:
        with Image.open(image_path) as img:
            return str(img.info.get("e2e_nsfw", "")).strip() == "1"
    except OSError:
        return False


def _mock_categories(nsfw: bool, *, raw_threshold: float) -> dict[str, dict[str, float]]:
    if nsfw:
        rating = {"explicit": 0.96}
        general = {"nsfw": 0.94, "1girl": 0.92, "blue_hair": 0.85, "lingerie": 0.68, "blush": 0.45}
        character = {"test_char": 0.89, "alt_char": 0.38}
    else:
        rating = {"general": 0.96}
        general = {
            "1girl": 0.95,
            "solo": 0.91,
            "blue_hair": 0.84,
            "school_uniform": 0.72,
            "smile": 0.48,
            "outdoors": 0.34,
        }
        character = {"test_char": 0.88, "alt_char": 0.42}
    return {
        "rating": {k: v for k, v in rating.items() if v >= raw_threshold},
        "general": {k: v for k, v in general.items() if v >= raw_threshold},
        "character": {k: v for k, v in character.items() if v >= raw_threshold},
    }


def _make_mask_for_image(image_path: Path) -> SubjectMask:
    try:
        with Image.open(image_path) as img:
            img.load()
            width, height = img.size
    except (OSError, UnidentifiedImageError, ValueError) as exc:
        raise WorkerRpcError(
            f"Failed to decode image {image_path}: {exc}", error_code="INVALID_INPUT", code=INVALID_PARAMS
        ) from exc
    mask_img = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(mask_img)
    draw.rectangle(
        [width // 4, height // 4, max(width // 4 + 1, (3 * width) // 4), max(height // 4 + 1, (3 * height) // 4)],
        fill=255,
    )
    buf = BytesIO()
    mask_img.save(buf, format="PNG")
    return SubjectMask.from_png_bytes(buf.getvalue())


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


def _as_dict_list(raw: object) -> list[dict[object, object]]:
    if not isinstance(raw, list):
        return []
    return [cast(dict[object, object], s) for s in cast(list[object], raw) if isinstance(s, dict)]


def _require_authenticated_session(state: dict[str, object], session_name: str | None) -> str:
    if not bool(state.get("authenticated", False)):
        raise WorkerRpcError("Not authenticated with Google Colab.", error_code="INVALID_INPUT")
    sessions = _as_dict_list(state.get("sessions"))
    if not sessions:
        target = session_name or "<default>"
        raise WorkerRpcError(f"Colab session '{target}' not found (no active sessions).", error_code="INVALID_INPUT")
    if session_name is None:
        return sim_state.as_str(sessions[0].get("name"), "comfy-l4")
    for entry in sessions:
        if entry.get("name") == session_name or entry.get("endpoint") == session_name:
            return sim_state.as_str(entry.get("name"), session_name)
    raise WorkerRpcError(f"Colab session '{session_name}' not found.", error_code="INVALID_INPUT")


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
        state = sim_state.load_state()
        invalid_code = sim_state.as_str(state.get("invalidOauthCode"), "").strip()
        if invalid_code and (invalid_code == "*" or code == invalid_code):
            raise WorkerRpcError("Invalid OAuth authorization code", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        pending_flows.pop(flow_id, None)

        def _set_auth(s: dict[str, object]) -> None:
            s["authenticated"] = True
            s["account"] = "e2e-oauth@example.com"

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
            existing: list[dict[object, object]] = [
                s for s in _as_dict_list(state.get("sessions")) if s.get("name") != session_name
            ]
            existing.append(cast(dict[object, object], record))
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
            if not isinstance(state.get("sessions"), list):
                return
            state["sessions"] = [
                s
                for s in _as_dict_list(state.get("sessions"))
                if not (
                    (session_name is not None and s.get("name") == session_name)
                    or (endpoint is not None and s.get("endpoint") == endpoint)
                )
            ]

        sim_state.mutate_state(_remove)
        return {"stopped": True}

    def handle_sessions_usage(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        state = sim_state.load_state()
        usage_error = sim_state.as_str(state.get("usageError"), "").strip()
        if usage_error:
            raise WorkerRpcError(usage_error, error_code="INTERNAL")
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
            sim_state.append_list_item("mountPromptReplies", reply)
            ctx.check_cancelled()
            ctx.log("info", "[colab] Credentials propagated. Resuming mount...")

        sim_state.mutate_state(lambda s: s.__setitem__("driveMounted", True))
        ctx.log("info", f"Mounted at {drive_root}")
        return {"mounted": True}

    def handle_exec(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session_name = require_str(params, "session")
        script = require_str(params, "script")
        _ = optional_float(params, "timeoutS", 0.0)
        _ = _parse_optional_str_dict(params.get("env"), "env")
        stream = optional_bool(params, "stream", True)
        ctx.check_cancelled()
        _require_authenticated_session(sim_state.load_state(), session_name)
        sim_state.append_list_item("execScripts", script[:4000])
        exit_code, output = exec_output_for_script(script, ctx)
        if stream:
            for line in output.splitlines():
                ctx.log("info", line)
        return {"exitCode": exit_code, "output": output}

    def handle_upload_chunked(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session_name = require_str(params, "session")
        local_path = Path(require_str(params, "localPath"))
        if not local_path.is_file():
            raise WorkerRpcError(
                f"Upload file not found: {local_path}", error_code="INVALID_INPUT", code=INVALID_PARAMS
            )
        ctx.check_cancelled()
        state = sim_state.load_state()
        _require_authenticated_session(state, session_name)
        used_ssh_fallback = bool(state.get("uploadSshFallback", False))
        sim_state.mutate_state(lambda s: s.__setitem__("uploadCount", sim_state.as_int(s.get("uploadCount"), 0) + 1))
        size = local_path.stat().st_size
        ctx.progress("upload_chunk", 1, 1, f"Uploading part 1/1 ({size} bytes)")
        return {"partPaths": ["/content/_sync_part_0"], "usedSshFallback": used_ssh_fallback}

    def handle_kernel_list(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        _ = require_str(params, "session")
        return {"kernels": [{"id": "mock-kernel-1", "name": "python3", "executionState": "idle"}]}

    def handle_kernel_delete(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        _ = (require_str(params, "session"), require_str(params, "kernelId"))
        return {"deleted": True}

    def handle_kernel_start_bg(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        session_name = require_str(params, "session")
        _ = require_str(params, "code")
        ready_marker = require_str(params, "readyMarker")
        _require_authenticated_session(sim_state.load_state(), session_name)

        def _reset(state: dict[str, object]) -> None:
            state["trainPollStep"] = 0
            state["trainStopped"] = False
            state["trainRunning"] = True

        sim_state.mutate_state(_reset)
        return {"kernelId": "mock-kernel-1", "output": f"{ready_marker} 4242\n"}

    def handle_vision_batch(params: JsonDict, ctx: RequestContext) -> JsonDict:
        raw_items = params.get("items")
        if not isinstance(raw_items, list):
            raise WorkerRpcError("Parameter 'items' must be a list.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        state = sim_state.load_state()
        session_name = _require_authenticated_session(state, optional_str(params, "session"))
        raw_partial_fail = state.get("visionBatchPartialFail")
        partial_fail_ids: set[str] = (
            {str(x) for x in cast(list[object], raw_partial_fail)} if isinstance(raw_partial_fail, list) else set()
        )
        out_dir_raw = optional_str(params, "outputMaskDir")
        out_dir = Path(out_dir_raw) if out_dir_raw else None
        if out_dir is not None:
            out_dir.mkdir(parents=True, exist_ok=True)
        raw_threshold = optional_float(params, "rawThreshold", 0.10)
        with_palette = optional_bool(params, "withPalette", False)
        threshold = optional_float(params, "threshold", 0.5)
        color_count = optional_int(params, "colorCount", 5)
        use_subject_mask = optional_bool(params, "useSubjectMask", True)

        results: dict[str, dict[str, object]] = {}
        for idx, raw_entry in enumerate(cast(list[object], raw_items)):
            if not isinstance(raw_entry, dict):
                continue
            entry = cast(dict[object, object], raw_entry)
            item_id = str(entry.get("id") or "")
            if "*" in partial_fail_ids or item_id in partial_fail_ids or (idx == 0 and "first" in partial_fail_ids):
                ctx.log("warn", f"[colab.vision_batch] Simulated remote failure for item '{item_id}'")
                continue
            image_path = Path(str(entry.get("imagePath") or ""))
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
                    img.load()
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
                "categories": _mock_categories(_is_nsfw_image(image_path), raw_threshold=raw_threshold),
                "palette": palette_payload,
                "maskPath": mask_path,
            }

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

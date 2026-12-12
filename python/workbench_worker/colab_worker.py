"""On-demand NDJSON JSON-RPC 2.0 worker for Google Colab SDK, Drive mount, kernels, and uploads."""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import IO, Any, cast

from .colab import cloud_vision, kernel, remote_io, runner, sdk_adapter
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


class _OAuthFlowStore:
    def __init__(self, *, ttl_s: float = 600.0) -> None:
        self._ttl_s = ttl_s
        self._lock = threading.Lock()
        self._pending: dict[str, tuple[Any, float]] = {}

    def put(self, flow: Any) -> str:
        flow_id = uuid.uuid4().hex[:16]
        now = time.monotonic()
        with self._lock:
            expired = [k for k, (_, deadline) in self._pending.items() if deadline <= now]
            for k in expired:
                self._pending.pop(k, None)
            self._pending[flow_id] = (flow, now + self._ttl_s)
        return flow_id

    def pop(self, flow_id: str) -> Any:
        with self._lock:
            entry = self._pending.pop(flow_id.strip(), None)
        if entry is None:
            raise WorkerRpcError(
                "Authorization session not found or expired; start login again.",
                error_code="INVALID_INPUT",
                code=INVALID_PARAMS,
            )
        flow, deadline = entry
        if time.monotonic() > deadline:
            raise WorkerRpcError(
                "Authorization session expired; start login again.",
                error_code="TIMEOUT",
            )
        return flow

    def clear(self) -> None:
        with self._lock:
            self._pending.clear()


def _parse_str_dict(raw: object, field: str) -> dict[str, str] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise WorkerRpcError(f"Parameter '{field}' must be an object.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    out: dict[str, str] = {}
    for k, v in cast(dict[object, object], raw).items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise WorkerRpcError(
                f"Parameter '{field}' must map strings to strings.", error_code="INVALID_INPUT", code=INVALID_PARAMS
            )
        out[k] = v
    return out


def _parse_existing_parts(raw: object) -> dict[str, int] | set[str] | None:
    if raw is None:
        return None
    if isinstance(raw, list):
        names: set[str] = set()
        for item in cast(list[object], raw):
            if not isinstance(item, str):
                raise WorkerRpcError(
                    "Parameter 'existingParts' entries must be strings.",
                    error_code="INVALID_INPUT",
                    code=INVALID_PARAMS,
                )
            names.add(item)
        return names
    if isinstance(raw, dict):
        out: dict[str, int] = {}
        for k, v in cast(dict[object, object], raw).items():
            if not isinstance(k, str) or isinstance(v, bool) or not isinstance(v, int):
                raise WorkerRpcError(
                    "Parameter 'existingParts' must map strings to integers.",
                    error_code="INVALID_INPUT",
                    code=INVALID_PARAMS,
                )
            out[k] = v
        return out
    raise WorkerRpcError(
        "Parameter 'existingParts' must be a list of strings or an object.",
        error_code="INVALID_INPUT",
        code=INVALID_PARAMS,
    )


def _wrap_colab(fn: Callable[[JsonDict, RequestContext], JsonDict]) -> Callable[[JsonDict, RequestContext], JsonDict]:
    def _wrapped(params: JsonDict, ctx: RequestContext) -> JsonDict:
        try:
            return fn(params, ctx)
        except sdk_adapter.ColabCliError as exc:
            raise WorkerRpcError(str(exc), error_code=exc.error_code) from exc

    return _wrapped


def build_colab_server(
    *,
    stdin: IO[bytes] | None = None,
    stdout: IO[bytes] | None = None,
) -> JsonRpcServer:
    flows = _OAuthFlowStore()
    server = JsonRpcServer(stdin=stdin, stdout=stdout, on_shutdown=flows.clear)

    @_wrap_colab
    def handle_auth_status(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        return sdk_adapter.get_oauth_status()

    @_wrap_colab
    def handle_auth_start(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        flow, auth_url = sdk_adapter.start_oauth_flow()
        return {"flowId": flows.put(flow), "authUrl": auth_url}

    @_wrap_colab
    def handle_auth_complete(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        flow_id = require_str(params, "flowId")
        code = require_str(params, "code").strip()
        flow = flows.pop(flow_id)
        sdk_adapter.complete_oauth_flow(flow, code)
        return {"ok": True}

    @_wrap_colab
    def handle_auth_logout(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        sdk_adapter.clear_oauth_state()
        flows.clear()
        return {"ok": True}

    @_wrap_colab
    def handle_sessions_list(_params: JsonDict, ctx: RequestContext) -> JsonDict:
        sessions = runner.list_sessions(cancel_event=ctx.cancelled)
        return {"sessions": [s.to_dict() for s in sessions]}

    @_wrap_colab
    def handle_sessions_create(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session_name = require_str(params, "session")
        gpu = optional_str(params, "gpu")
        retries_raw = params.get("retries")
        retries: int | None = None
        if retries_raw is not None:
            if isinstance(retries_raw, bool) or not isinstance(retries_raw, int):
                raise WorkerRpcError(
                    "Parameter 'retries' must be an integer.", error_code="INVALID_INPUT", code=INVALID_PARAMS
                )
            retries = retries_raw
        runner.create_session(
            session_name,
            gpu=gpu,
            retries=retries,
            cancel_event=ctx.cancelled,
            on_output=lambda line: ctx.log("info", line),
        )
        matched = next(
            (s for s in runner.list_sessions(cancel_event=ctx.cancelled) if s.name == session_name),
            runner.SessionInfo(
                name=session_name,
                endpoint="",
                hardware=(gpu or "CPU").upper(),
                shape="STANDARD",
                variant="GPU" if (gpu and gpu.upper() != "CPU") else "DEFAULT",
            ),
        )
        return {"session": matched.to_dict()}

    @_wrap_colab
    def handle_sessions_stop(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session_name = optional_str(params, "session")
        endpoint = optional_str(params, "endpoint")
        if session_name is None and endpoint is None:
            raise WorkerRpcError(
                "Either 'session' or 'endpoint' must be provided.", error_code="INVALID_INPUT", code=INVALID_PARAMS
            )
        is_tracked = optional_bool(params, "isTracked", session_name is not None)
        verify_timeout_s = optional_float(params, "verifyTimeoutS", 45.0)
        runner.stop_session_verified(
            name=session_name or runner.UNTRACKED_SESSION_NAME,
            endpoint=endpoint,
            is_tracked=is_tracked,
            verify_timeout_s=verify_timeout_s,
            cancel_event=ctx.cancelled,
        )
        return {"stopped": True}

    @_wrap_colab
    def handle_sessions_usage(_params: JsonDict, ctx: RequestContext) -> JsonDict:
        return runner.get_usage(cancel_event=ctx.cancelled).to_dict()

    @_wrap_colab
    def handle_drive_check(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        drive_root = require_str(params, "driveRoot")
        return {"mounted": runner.check_drive_mounted(session, drive_root, cancel_event=ctx.cancelled)}

    @_wrap_colab
    def handle_drive_mount(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        drive_root = require_str(params, "driveRoot")
        prompt_counter = 0

        def _prompt_bridge(message: str, url: str | None) -> str:
            nonlocal prompt_counter
            prompt_counter += 1
            prompt_id = f"colab_drivemount_auth:{ctx.request_id}:{prompt_counter}"
            return ctx.prompt(prompt_id, "colab_drivemount_auth", message, url=url, timeout_s=300.0)

        runner.mount_drive(
            session,
            drive_root,
            prompt_handler=_prompt_bridge,
            on_output=lambda line: ctx.log("info", line),
            cancel_event=ctx.cancelled,
        )
        return {"mounted": True}

    @_wrap_colab
    def handle_exec(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        script = require_str(params, "script")
        timeout_s = optional_float(params, "timeoutS", 0.0)
        env = _parse_str_dict(params.get("env"), "env")
        max_retries = optional_int(params, "maxRetries", 2)
        stream = optional_bool(params, "stream", True)
        rc, output = runner.exec_script(
            session,
            script,
            timeout=timeout_s,
            env=env,
            max_retries=max_retries,
            stream=stream,
            on_output=(lambda line: ctx.log("info", line)) if stream else None,
            cancel_event=ctx.cancelled,
        )
        return {"exitCode": rc, "output": output}

    @_wrap_colab
    def handle_upload_chunked(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        local_path = Path(require_str(params, "localPath"))
        if not local_path.is_file():
            raise WorkerRpcError(
                f"Upload file not found: {local_path}", error_code="INVALID_INPUT", code=INVALID_PARAMS
            )
        remote_tmp_path = require_str(params, "remoteTmpPath")
        part_prefix = require_str(params, "partPrefix")
        part_bytes = optional_int(params, "partBytes", remote_io.DEFAULT_PART_BYTES)
        existing_parts = _parse_existing_parts(params.get("existingParts"))
        ssh_key_raw = optional_str(params, "sshKeyPath")
        ssh_key_path = Path(ssh_key_raw) if ssh_key_raw is not None else None
        part_paths, used_ssh = remote_io.upload_chunked_or_ssh(
            session,
            local_path,
            part_prefix=part_prefix,
            part_bytes=part_bytes,
            remote_tmp_path=remote_tmp_path,
            existing_parts=existing_parts,
            cancel_event=ctx.cancelled,
            ssh_key_path=ssh_key_path,
            progress_cb=lambda idx, total, size: ctx.progress(
                "upload_chunk", idx, total, f"Uploading part {idx}/{total} ({size} bytes)"
            ),
            log_cb=lambda msg: ctx.log("info", msg),
        )
        return {"partPaths": part_paths, "usedSshFallback": used_ssh}

    @_wrap_colab
    def handle_kernel_list(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        raw_kernels = kernel.list_kernels(session)
        kernels = [
            {
                "id": str(item.get("id") or ""),
                "name": str(item.get("name") or ""),
                "executionState": str(item.get("execution_state") or item.get("executionState") or "unknown"),
            }
            for item in raw_kernels
        ]
        return {"kernels": kernels}

    @_wrap_colab
    def handle_kernel_delete(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        kernel_id = require_str(params, "kernelId")
        kernel.delete_kernel(session, kernel_id)
        return {"deleted": True}

    @_wrap_colab
    def handle_kernel_start_bg(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        code = require_str(params, "code")
        ready_marker = require_str(params, "readyMarker")
        env = _parse_str_dict(params.get("env"), "env")
        ready_timeout_s = optional_float(params, "readyTimeoutS", 30.0)
        kernel_id, output = kernel.start_background_kernel_job(
            session, code, ready_marker=ready_marker, env=env, ready_timeout_s=ready_timeout_s
        )
        return {"kernelId": kernel_id, "output": output}

    @_wrap_colab
    def handle_vision_batch(params: JsonDict, ctx: RequestContext) -> JsonDict:
        raw_items = params.get("items")
        if not isinstance(raw_items, list):
            raise WorkerRpcError("Parameter 'items' must be a list.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
        items: list[tuple[str, Path]] = []
        for entry in cast(list[object], raw_items):
            if not isinstance(entry, dict):
                raise WorkerRpcError("Each item must be an object.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
            table = {str(k): v for k, v in cast(dict[object, object], entry).items()}
            item_id = require_str(table, "id")
            img_path = Path(require_str(table, "imagePath"))
            if not img_path.is_file():
                raise WorkerRpcError(f"Image not found: {img_path}", error_code="INVALID_INPUT", code=INVALID_PARAMS)
            items.append((item_id, img_path))

        raw_specs = params.get("modelSpecs")
        if not isinstance(raw_specs, dict):
            raise WorkerRpcError(
                "Parameter 'modelSpecs' must be an object.", error_code="INVALID_INPUT", code=INVALID_PARAMS
            )
        model_specs: dict[str, list[str | None]] = {}
        for k, v in cast(dict[object, object], raw_specs).items():
            if not isinstance(k, str) or not isinstance(v, list) or len(cast(list[object], v)) != 3:
                raise WorkerRpcError(
                    "Each modelSpec must map key -> [relPath, url, sha256|null].",
                    error_code="INVALID_INPUT",
                    code=INVALID_PARAMS,
                )
            triple = cast(list[object], v)
            if (
                not isinstance(triple[0], str)
                or not isinstance(triple[1], str)
                or (triple[2] is not None and not isinstance(triple[2], str))
            ):
                raise WorkerRpcError(
                    "Each modelSpec entry must be [string, string, string|null].",
                    error_code="INVALID_INPUT",
                    code=INVALID_PARAMS,
                )
            model_specs[k] = [triple[0], triple[1], triple[2]]

        out_dir_raw = optional_str(params, "outputMaskDir")
        session_used, results = cloud_vision.run_colab_vision_batch(
            items,
            model_specs=model_specs,
            session_name=optional_str(params, "session"),
            raw_threshold=optional_float(params, "rawThreshold", 0.10),
            with_palette=optional_bool(params, "withPalette", False),
            threshold=optional_float(params, "threshold", 0.5),
            color_count=optional_int(params, "colorCount", 5),
            use_subject_mask=optional_bool(params, "useSubjectMask", True),
            output_mask_dir=Path(out_dir_raw) if out_dir_raw is not None else None,
            cancel_event=ctx.cancelled,
            on_log=lambda msg: ctx.log("info", msg),
        )
        return {"session": session_used, "results": results}

    @_wrap_colab
    def handle_clear_ssh_sessions(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        cleared = remote_io.clear_remote_ssh_sessions(session, cancel_event=ctx.cancelled)
        return {"cleared": cleared}

    server.register("colab.auth.status", handle_auth_status)
    server.register("colab.auth.start", handle_auth_start)
    server.register("colab.auth.complete", handle_auth_complete)
    server.register("colab.auth.logout", handle_auth_logout)
    server.register("colab.sessions.list", handle_sessions_list)
    server.register("colab.sessions.create", handle_sessions_create)
    server.register("colab.sessions.stop", handle_sessions_stop)
    server.register("colab.sessions.usage", handle_sessions_usage)
    server.register("colab.drive.check", handle_drive_check)
    server.register("colab.drive.mount", handle_drive_mount)
    server.register("colab.exec", handle_exec)
    server.register("colab.upload_chunked", handle_upload_chunked)
    server.register("colab.kernel.list", handle_kernel_list)
    server.register("colab.kernel.delete", handle_kernel_delete)
    server.register("colab.kernel.start_bg", handle_kernel_start_bg)
    server.register("colab.vision_batch", handle_vision_batch)
    server.register("colab.clear_ssh_sessions", handle_clear_ssh_sessions)
    return server


def main() -> int:
    return build_colab_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

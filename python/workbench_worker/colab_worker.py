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
    optional_float_none,
    optional_int,
    optional_int_none,
    optional_str,
    require_float,
    require_int,
    require_str,
)


class _OAuthFlowStore:
    def __init__(self, *, ttl_s: float = 600.0) -> None:
        self._ttl_s, self._lock = ttl_s, threading.Lock()
        self._pending: dict[str, tuple[Any, float]] = {}

    def put(self, flow: Any) -> str:
        flow_id, now = uuid.uuid4().hex[:16], time.monotonic()
        with self._lock:
            for k in [k for k, (_, exp) in self._pending.items() if exp <= now]:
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
        if time.monotonic() > entry[1]:
            raise WorkerRpcError("Authorization session expired; start login again.", error_code="TIMEOUT")
        return entry[0]

    def clear(self) -> None:
        with self._lock:
            self._pending.clear()


def _bad(msg: str) -> WorkerRpcError:
    return WorkerRpcError(msg, error_code="INVALID_INPUT", code=INVALID_PARAMS)


def _parse_str_dict(raw: object, field: str) -> dict[str, str] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise _bad(f"Parameter '{field}' must be an object.")
    out: dict[str, str] = {}
    for k, v in cast("dict[object, object]", raw).items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise _bad(f"Parameter '{field}' must map strings to strings.")
        out[k] = v
    return out


def _parse_existing_parts(raw: object) -> dict[str, int] | set[str] | None:
    if raw is None:
        return None
    if isinstance(raw, list):
        items = cast("list[object]", raw)
        if not all(isinstance(x, str) for x in items):
            raise _bad("Parameter 'existingParts' entries must be strings.")
        return {cast("str", x) for x in items}
    if isinstance(raw, dict):
        out: dict[str, int] = {}
        for k, v in cast("dict[object, object]", raw).items():
            if not isinstance(k, str) or isinstance(v, bool) or not isinstance(v, int):
                raise _bad("Parameter 'existingParts' must map strings to integers.")
            out[k] = v
        return out
    raise _bad("Parameter 'existingParts' must be a list of strings or an object.")


def _wrap_colab(fn: Callable[[JsonDict, RequestContext], JsonDict]) -> Callable[[JsonDict, RequestContext], JsonDict]:
    def _wrapped(params: JsonDict, ctx: RequestContext) -> JsonDict:
        try:
            return fn(params, ctx)
        except sdk_adapter.ColabCliError as exc:
            raise WorkerRpcError(str(exc), error_code=exc.error_code) from exc

    return _wrapped


def build_colab_server(*, stdin: IO[bytes] | None = None, stdout: IO[bytes] | None = None) -> JsonRpcServer:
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
        sdk_adapter.complete_oauth_flow(flows.pop(require_str(params, "flowId")), require_str(params, "code").strip())
        return {"ok": True}

    @_wrap_colab
    def handle_auth_logout(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
        sdk_adapter.clear_oauth_state()
        flows.clear()
        return {"ok": True}

    @_wrap_colab
    def handle_sessions_list(params: JsonDict, ctx: RequestContext) -> JsonDict:
        sessions = runner.list_sessions(
            query_timeout=require_float(params, "queryTimeout", min_value=0.1), cancel_event=ctx.cancelled
        )
        return {"sessions": [s.to_dict() for s in sessions]}

    @_wrap_colab
    def handle_sessions_create(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session_name = require_str(params, "session")
        assign_timeout = require_float(params, "assignTimeout", min_value=0.1)
        query_timeout = require_float(params, "queryTimeout", min_value=0.1)
        gpu = optional_str(params, "gpu")
        runner.create_session(
            session_name,
            assign_timeout=assign_timeout,
            gpu=gpu,
            retries=optional_int_none(params, "retries", min_value=0),
            cancel_event=ctx.cancelled,
            on_output=lambda line: ctx.output(line, stream="stdout"),
        )
        fallback = runner.SessionInfo(
            session_name, "", (gpu or "CPU").upper(), "STANDARD", "GPU" if (gpu and gpu.upper() != "CPU") else "DEFAULT"
        )
        matched = next(
            (
                s
                for s in runner.list_sessions(query_timeout=query_timeout, cancel_event=ctx.cancelled)
                if s.name == session_name
            ),
            fallback,
        )
        ctx.log("info", "colab.session.created", {"session": matched.name, "hardware": matched.hardware})
        return {"session": matched.to_dict()}

    @_wrap_colab
    def handle_sessions_stop(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session_name, endpoint = optional_str(params, "session"), optional_str(params, "endpoint")
        if session_name is None and endpoint is None:
            raise _bad("Either 'session' or 'endpoint' must be provided.")
        runner.stop_session_verified(
            name=session_name or runner.UNTRACKED_SESSION_NAME,
            endpoint=endpoint,
            is_tracked=optional_bool(params, "isTracked", session_name is not None),
            verify_timeout_s=require_float(params, "verifyTimeoutS", min_value=0.1),
            query_timeout=require_float(params, "queryTimeout", min_value=0.1),
            cancel_event=ctx.cancelled,
        )
        return {"stopped": True}

    @_wrap_colab
    def handle_sessions_usage(params: JsonDict, ctx: RequestContext) -> JsonDict:
        return runner.get_usage(
            query_timeout=require_float(params, "queryTimeout", min_value=0.1), cancel_event=ctx.cancelled
        ).to_dict()

    @_wrap_colab
    def handle_drive_check(params: JsonDict, ctx: RequestContext) -> JsonDict:
        return {
            "mounted": runner.check_drive_mounted(
                require_str(params, "session"),
                require_str(params, "driveRoot"),
                query_timeout=require_float(params, "queryTimeout", min_value=0.1),
                cancel_event=ctx.cancelled,
            )
        }

    @_wrap_colab
    def handle_drive_mount(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session, drive_root = require_str(params, "session"), require_str(params, "driveRoot")
        query_timeout = require_float(params, "queryTimeout", min_value=0.1)
        prompt_timeout_s = optional_float_none(params, "promptTimeoutS", min_value=0.1) or 300.0
        seq = 0

        def _prompt_bridge(message: str, url: str | None) -> str:
            nonlocal seq
            seq += 1
            return ctx.prompt(
                f"colab_drivemount_auth:{ctx.request_id}:{seq}",
                title="Google Drive Authorization",
                message=f"{message}\n{url}" if (url and url not in message) else message,
                secret=False,
                timeout_s=prompt_timeout_s,
            )

        runner.mount_drive(
            session,
            drive_root,
            query_timeout=query_timeout,
            prompt_handler=_prompt_bridge,
            on_output=lambda line: ctx.output(line, stream="stdout"),
            cancel_event=ctx.cancelled,
        )
        return {"mounted": True}

    @_wrap_colab
    def handle_exec(params: JsonDict, ctx: RequestContext) -> JsonDict:
        stream = optional_bool(params, "stream", True)
        rc, output = runner.exec_script(
            require_str(params, "session"),
            require_str(params, "script"),
            timeout=optional_float(params, "timeoutS", 0.0),
            query_timeout=optional_float_none(params, "queryTimeout", min_value=0.1),
            env=_parse_str_dict(params.get("env"), "env"),
            max_retries=optional_int(params, "maxRetries", 2),
            stream=stream,
            on_output=(lambda line: ctx.output(line, stream="stdout")) if stream else None,
            cancel_event=ctx.cancelled,
        )
        return {"exitCode": rc, "output": output}

    @_wrap_colab
    def handle_upload_chunked(params: JsonDict, ctx: RequestContext) -> JsonDict:
        session = require_str(params, "session")
        local_path = Path(require_str(params, "localPath"))
        if not local_path.is_file():
            raise _bad(f"Upload file not found: {local_path}")
        part_key = "partBytes" if ("uploadPartBytes" not in params and "partBytes" in params) else "uploadPartBytes"
        ssh_raw = optional_str(params, "sshKeyPath")
        part_paths, used_ssh = remote_io.upload_chunked_or_ssh(
            session,
            local_path,
            part_prefix=require_str(params, "partPrefix"),
            upload_part_bytes=require_int(params, part_key, min_value=1),
            upload_timeout=optional_float_none(params, "uploadTimeoutS", min_value=0.1),
            remote_tmp_path=require_str(params, "remoteTmpPath"),
            existing_parts=_parse_existing_parts(params.get("existingParts")),
            cancel_event=ctx.cancelled,
            ssh_key_path=Path(ssh_raw) if ssh_raw is not None else None,
            progress_cb=lambda idx, tot, sz: ctx.progress(
                "upload_chunk", idx, tot, f"Uploading part {idx}/{tot} ({sz} bytes)"
            ),
            log_cb=lambda msg: ctx.log("info", "colab.upload_chunked", {"session": session, "detail": msg}),
        )
        return {"partPaths": part_paths, "usedSshFallback": used_ssh}

    @_wrap_colab
    def handle_kernel_list(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        raw_kernels = kernel.list_kernels(
            require_str(params, "session"), query_timeout=require_float(params, "queryTimeout", min_value=0.1)
        )
        return {
            "kernels": [
                {
                    "id": str(k.get("id") or ""),
                    "name": str(k.get("name") or ""),
                    "executionState": str(k.get("execution_state") or k.get("executionState") or "unknown"),
                }
                for k in raw_kernels
            ]
        }

    @_wrap_colab
    def handle_kernel_delete(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        kernel.delete_kernel(
            require_str(params, "session"),
            require_str(params, "kernelId"),
            query_timeout=require_float(params, "queryTimeout", min_value=0.1),
        )
        return {"deleted": True}

    @_wrap_colab
    def handle_kernel_start_bg(params: JsonDict, _ctx: RequestContext) -> JsonDict:
        kernel_id, output = kernel.start_background_kernel_job(
            require_str(params, "session"),
            require_str(params, "code"),
            ready_marker=require_str(params, "readyMarker"),
            env=_parse_str_dict(params.get("env"), "env"),
            ready_timeout_s=require_float(params, "readyTimeoutS", min_value=0.1),
        )
        return {"kernelId": kernel_id, "output": output}

    @_wrap_colab
    def handle_vision_batch(params: JsonDict, ctx: RequestContext) -> JsonDict:
        raw_items, raw_specs = params.get("items"), params.get("modelSpecs")
        if not isinstance(raw_items, list) or not isinstance(raw_specs, dict):
            raise _bad("Parameters 'items' (list) and 'modelSpecs' (object) are required.")
        items: list[tuple[str, Path]] = []
        for entry in cast("list[object]", raw_items):
            if not isinstance(entry, dict):
                raise _bad("Each item must be an object.")
            table = {str(k): v for k, v in cast("dict[object, object]", entry).items()}
            img_path = Path(require_str(table, "imagePath"))
            if not img_path.is_file():
                raise _bad(f"Image not found: {img_path}")
            items.append((require_str(table, "id"), img_path))
        model_specs: dict[str, list[str | None]] = {}
        for k, v in cast("dict[object, object]", raw_specs).items():
            if not isinstance(k, str) or not isinstance(v, list) or len(triple := cast("list[object]", v)) != 3:
                raise _bad("Each modelSpec must map key -> [relPath, url, sha256|null].")
            if (
                not isinstance(triple[0], str)
                or not isinstance(triple[1], str)
                or not (triple[2] is None or isinstance(triple[2], str))
            ):
                raise _bad("Each modelSpec entry must be [string, string, string|null].")
            model_specs[k] = [cloud_vision.validate_model_rel_path(triple[0]), triple[1], triple[2]]

        with_palette = optional_bool(params, "withPalette", False)
        out_dir_raw = optional_str(params, "outputMaskDir")
        session_used, results = cloud_vision.run_colab_vision_batch(
            items,
            model_specs=model_specs,
            raw_threshold=require_float(params, "rawThreshold", min_value=0.0, max_value=1.0),
            general_threshold=require_float(params, "generalThreshold", min_value=0.0, max_value=1.0),
            query_timeout=require_float(params, "queryTimeout", min_value=0.1),
            exec_timeout=optional_float_none(params, "execTimeoutS", min_value=0.1) or 300.0,
            session_name=optional_str(params, "session"),
            input_side=optional_int_none(params, "inputSide", min_value=1),
            num_classes=optional_int_none(params, "numClasses", min_value=1),
            u2net_input_side=optional_int_none(params, "u2netInputSide", min_value=1),
            with_palette=with_palette,
            threshold=require_float(params, "threshold", min_value=0.0, max_value=1.0)
            if with_palette
            else optional_float_none(params, "threshold", min_value=0.0, max_value=1.0),
            color_count=require_int(params, "colorCount", min_value=1, max_value=32)
            if with_palette
            else optional_int_none(params, "colorCount", min_value=1, max_value=32),
            use_subject_mask=optional_bool(params, "useSubjectMask", True),
            output_mask_dir=Path(out_dir_raw) if out_dir_raw is not None else None,
            cancel_event=ctx.cancelled,
            on_output=lambda line: ctx.output(line, stream="milestone"),
            on_log=lambda ev_name, fields: ctx.log("info", ev_name, fields),
        )
        return {"session": session_used, "results": results}

    @_wrap_colab
    def handle_clear_ssh_sessions(params: JsonDict, ctx: RequestContext) -> JsonDict:
        cleared = remote_io.clear_remote_ssh_sessions(
            require_str(params, "session"),
            query_timeout=require_float(params, "queryTimeout", min_value=0.1),
            cancel_event=ctx.cancelled,
        )
        return {"cleared": cleared}

    for name, fn in (
        ("colab.auth.status", handle_auth_status),
        ("colab.auth.start", handle_auth_start),
        ("colab.auth.complete", handle_auth_complete),
        ("colab.auth.logout", handle_auth_logout),
        ("colab.sessions.list", handle_sessions_list),
        ("colab.sessions.create", handle_sessions_create),
        ("colab.sessions.stop", handle_sessions_stop),
        ("colab.sessions.usage", handle_sessions_usage),
        ("colab.drive.check", handle_drive_check),
        ("colab.drive.mount", handle_drive_mount),
        ("colab.exec", handle_exec),
        ("colab.upload_chunked", handle_upload_chunked),
        ("colab.kernel.list", handle_kernel_list),
        ("colab.kernel.delete", handle_kernel_delete),
        ("colab.kernel.start_bg", handle_kernel_start_bg),
        ("colab.vision_batch", handle_vision_batch),
        ("colab.clear_ssh_sessions", handle_clear_ssh_sessions),
    ):
        server.register(name, fn)
    return server


def main() -> int:
    return build_colab_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

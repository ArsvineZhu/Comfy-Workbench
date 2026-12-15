from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path, PurePosixPath
from typing import IO, Any, cast

from . import rpc as r
from .colab import cloud_comfy, cloud_lora, cloud_vision, kernel, remote_io, runner, sdk_adapter


class _OAuthFlowStore:
    def __init__(self, *, ttl_s: float = 600.0) -> None:
        self._ttl_s = ttl_s
        self._lock = threading.Lock()
        self._pending: dict[str, tuple[Any, float]] = {}

    def put(self, flow: Any) -> str:
        fid = uuid.uuid4().hex[:16]
        now = time.monotonic()
        with self._lock:
            for k in [k for k, (_, exp) in self._pending.items() if exp <= now]:
                self._pending.pop(k, None)
            self._pending[fid] = (flow, now + self._ttl_s)
        return fid

    def pop(self, flow_id: str) -> Any:
        with self._lock:
            entry = self._pending.pop(flow_id.strip(), None)
        if entry is None:
            raise _bad("Authorization session not found or expired; start login again.")
        if time.monotonic() > entry[1]:
            raise r.WorkerRpcError("Authorization session expired; start login again.", error_code="TIMEOUT")
        return entry[0]

    def clear(self) -> None:
        with self._lock:
            self._pending.clear()


def _bad(msg: str) -> r.WorkerRpcError:
    return r.WorkerRpcError(msg, error_code="INVALID_INPUT", code=r.INVALID_PARAMS)


def _remote_posix(raw: str, field: str) -> str:
    try:
        return cloud_comfy.normalize_remote_posix_path(raw)
    except ValueError as exc:
        raise _bad(f"Parameter '{field}' is invalid: {exc}") from exc


def _parse_str_dict(raw: object, field: str) -> dict[str, str] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise _bad(f"Parameter '{field}' must map strings to strings.")
    d = cast("dict[object, object]", raw)
    if not all(isinstance(k, str) and isinstance(v, str) for k, v in d.items()):
        raise _bad(f"Parameter '{field}' must map strings to strings.")
    return {cast("str", k): cast("str", v) for k, v in d.items()}


def _parse_str_list(raw: object, field: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise _bad(f"Parameter '{field}' must be a list of strings.")
    items = cast("list[object]", raw)
    if not all(isinstance(x, str) for x in items):
        raise _bad(f"Parameter '{field}' entries must be strings.")
    return [cast("str", x) for x in items]


def _parse_obj_dict_list(raw: object, field: str) -> list[dict[str, object]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise _bad(f"Parameter '{field}' must be a list of objects.")
    out: list[dict[str, object]] = []
    for item in cast("list[object]", raw):
        if not isinstance(item, dict):
            raise _bad(f"Parameter '{field}' entries must be objects.")
        out.append({str(k): v for k, v in cast("dict[object, object]", item).items()})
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
        d = cast("dict[object, object]", raw)
        if not all(isinstance(k, str) and type(v) is int for k, v in d.items()):
            raise _bad("Parameter 'existingParts' must map strings to integers.")
        return {cast("str", k): cast("int", v) for k, v in d.items()}
    raise _bad("Parameter 'existingParts' must be a list of strings or an object.")


def _parse_vision_items(raw_items: list[object]) -> list[tuple[str, Path]]:
    items: list[tuple[str, Path]] = []
    for entry in raw_items:
        if not isinstance(entry, dict):
            raise _bad("Each item must be an object.")
        tbl = {str(k): v for k, v in cast("dict[object, object]", entry).items()}
        img = Path(r.require_str(tbl, "imagePath"))
        if not img.is_file():
            raise _bad(f"Image not found: {img}")
        items.append((r.require_str(tbl, "id"), img))
    return items


def _parse_vision_model_specs(raw_specs: dict[object, object]) -> dict[str, list[str | None]]:
    specs: dict[str, list[str | None]] = {}
    for k, v in raw_specs.items():
        if (
            not isinstance(k, str)
            or not isinstance(v, list)
            or len(tr := cast("list[object]", v)) != 3
            or not isinstance(tr[0], str)
            or not isinstance(tr[1], str)
            or not (tr[2] is None or isinstance(tr[2], str))
        ):
            raise _bad("Each modelSpec must map key -> [string, string, string|null].")
        specs[k] = [cloud_vision.validate_model_rel_path(tr[0]), tr[1], tr[2]]
    return specs


def _wrap_colab_handler(fn: r.RpcHandler) -> r.RpcHandler:
    def _wrapped(p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        try:
            return fn(p, ctx)
        except sdk_adapter.ColabCliError as exc:
            code = r.INVALID_PARAMS if exc.error_code == "INVALID_INPUT" else r.WORKER_ERROR
            raise r.WorkerRpcError(str(exc), error_code=exc.error_code, code=code) from exc

    return _wrapped


class _ColabRpcHandlers:
    def __init__(self, flows: _OAuthFlowStore) -> None:
        self._flows = flows

    def auth_status(self, _p: r.JsonDict, _ctx: r.RequestContext) -> r.JsonDict:
        return sdk_adapter.get_oauth_status()

    def auth_start(self, _p: r.JsonDict, _ctx: r.RequestContext) -> r.JsonDict:
        flow, auth_url = sdk_adapter.start_oauth_flow()
        return {"flowId": self._flows.put(flow), "authUrl": auth_url}

    def auth_complete(self, p: r.JsonDict, _ctx: r.RequestContext) -> r.JsonDict:
        flow = self._flows.pop(r.require_str(p, "flowId"))
        code = r.require_str(p, "code").strip()
        sdk_adapter.complete_oauth_flow(flow, code)
        return {"ok": True}

    def auth_logout(self, _p: r.JsonDict, _ctx: r.RequestContext) -> r.JsonDict:
        sdk_adapter.clear_oauth_state()
        self._flows.clear()
        return {"ok": True}

    def sessions_list(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        return {"sessions": [s.to_dict() for s in runner.list_sessions(query_timeout=qt, cancel_event=ctx.cancelled)]}

    def sessions_create(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        name = r.require_str(p, "session")
        gpu = r.optional_str(p, "gpu")
        at = r.require_float(p, "assignTimeout", min_value=0.1)
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        runner.create_session(
            name,
            assign_timeout=at,
            gpu=gpu,
            retries=r.optional_int_none(p, "retries", min_value=0),
            retry_delay_s=r.optional_float_none(p, "retryDelayS", min_value=0.0),
            cancel_event=ctx.cancelled,
            on_output=lambda ln: ctx.output(ln, stream="stdout"),
            on_heartbeat=lambda: ctx.progress("assign", 0, 0, "waiting for Colab runtime assignment..."),
        )
        var = "GPU" if (gpu and gpu.upper() != "CPU") else "DEFAULT"
        fb = runner.SessionInfo(name, "", (gpu or "CPU").upper(), "STANDARD", var)
        matched = next(
            (s for s in runner.list_sessions(query_timeout=qt, cancel_event=ctx.cancelled) if s.name == name), fb
        )
        ctx.log("info", "colab.session.created", {"session": matched.name, "hardware": matched.hardware})
        return {"session": matched.to_dict()}

    def sessions_stop(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        name = r.optional_str(p, "session")
        ep = r.optional_str(p, "endpoint")
        if name is None and ep is None:
            raise _bad("Either 'session' or 'endpoint' must be provided.")
        vt = r.require_float(p, "verifyTimeoutS", min_value=0.1)
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        tracked = r.optional_bool(p, "isTracked", name is not None)
        runner.stop_session_verified(
            name=name or runner.UNTRACKED_SESSION_NAME,
            endpoint=ep,
            is_tracked=tracked,
            verify_timeout_s=vt,
            query_timeout=qt,
            cancel_event=ctx.cancelled,
        )
        return {"stopped": True}

    def sessions_usage(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        return runner.get_usage(query_timeout=qt, cancel_event=ctx.cancelled).to_dict()

    def drive_check(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        drive_root = _remote_posix(r.require_str(p, "driveRoot"), "driveRoot")
        mounted = runner.check_drive_mounted(
            r.require_str(p, "session"),
            drive_root,
            query_timeout=qt,
            cancel_event=ctx.cancelled,
        )
        return {"mounted": mounted}

    def drive_mount(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        drive_root = _remote_posix(r.require_str(p, "driveRoot"), "driveRoot")
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        pt = r.optional_float_none(p, "promptTimeoutS", min_value=0.1) or 300.0
        seq = 0

        def _prompt(msg: str, url: str | None) -> str:
            nonlocal seq
            seq += 1
            return ctx.prompt(
                f"colab_drivemount_auth:{ctx.request_id}:{seq}",
                title="Google Drive Authorization",
                message=msg,
                secret=False,
                confirm_only=True,
                url=url,
                timeout_s=pt,
            )

        runner.mount_drive(
            session,
            drive_root,
            query_timeout=qt,
            prompt_handler=_prompt,
            on_output=lambda ln: ctx.output(ln, stream="stdout"),
            cancel_event=ctx.cancelled,
        )
        return {"mounted": True}

    def exec_script(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        st = r.optional_bool(p, "stream", True)
        qt = r.optional_float_none(p, "queryTimeout", min_value=0.1)
        tm = r.optional_float(p, "timeoutS", 0.0)
        mr = r.optional_int(p, "maxRetries", 2)

        def _out_cb(ln: str) -> None:
            ctx.output(ln, stream="stdout")

        rc, out = runner.exec_script(
            r.require_str(p, "session"),
            r.require_str(p, "script"),
            timeout=tm,
            query_timeout=qt,
            env=_parse_str_dict(p.get("env"), "env"),
            max_retries=mr,
            stream=st,
            on_output=_out_cb if st else None,
            on_heartbeat=lambda: ctx.progress("exec", 0, 0),
            cancel_event=ctx.cancelled,
        )
        return {"exitCode": rc, "output": out}

    def stage_models(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        profile = r.require_str(p, "profile")
        drive_root = _remote_posix(r.require_str(p, "driveRoot"), "driveRoot")
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        include_loras = r.optional_bool(p, "includeDriveLoras", False)
        remote_port = r.optional_int_none(p, "remotePort", min_value=1, max_value=65535) or 8188
        stream = r.optional_bool(p, "stream", True)
        force_setup = r.optional_bool(p, "forceSetup", False)
        raw_pi = r.optional_str(p, "promptIdeDir")
        prompt_ide_dir = Path(raw_pi) if raw_pi else None
        models = _parse_obj_dict_list(p.get("models"), "models")
        raw_tuning = p.get("tuning")
        tuning: dict[str, object] | None = None
        if raw_tuning is not None:
            if not isinstance(raw_tuning, dict):
                raise _bad("Parameter 'tuning' must be an object.")
            tuning = {str(k): v for k, v in cast("dict[object, object]", raw_tuning).items()}
        return cloud_comfy.stage_models(
            session,
            profile=profile,
            include_drive_loras=include_loras,
            drive_root=drive_root,
            models=models,
            remote_port=remote_port,
            tuning=tuning,
            force_setup=force_setup,
            prompt_ide_dir=prompt_ide_dir,
            query_timeout=qt,
            stream=stream,
            on_output=(lambda ln: ctx.output(ln, stream="stdout")) if stream else None,
            cancel_event=ctx.cancelled,
        )

    def sync_share_url(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        share_url = r.require_str(p, "shareUrl")
        drive_root = _remote_posix(r.require_str(p, "driveRoot"), "driveRoot")
        dest_subdir = PurePosixPath(
            (r.optional_str(p, "destSubdir") or "models/loras").replace("\\", "/").strip("/")
        ).as_posix()
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        stream = r.optional_bool(p, "stream", True)
        return cloud_comfy.sync_share_url(
            session,
            share_url=share_url,
            drive_root=drive_root,
            dest_subdir=dest_subdir,
            query_timeout=qt,
            stream=stream,
            on_output=(lambda ln: ctx.output(ln, stream="stdout")) if stream else None,
            cancel_event=ctx.cancelled,
        )

    def lora_readiness(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        project_name = r.require_str(p, "projectName")
        base_model = r.require_str(p, "baseModel")
        drive_root = _remote_posix(r.require_str(p, "driveRoot"), "driveRoot")
        raw_lora_root = r.optional_str(p, "loraRoot")
        lora_root = (
            _remote_posix(raw_lora_root, "loraRoot")
            if raw_lora_root
            else (PurePosixPath(drive_root) / "LoRA_Projects").as_posix()
        )
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        return cloud_lora.lora_readiness(
            session,
            project_name=project_name,
            base_model=base_model,
            drive_root=drive_root,
            lora_root=lora_root,
            query_timeout=qt,
            cancel_event=ctx.cancelled,
        )

    def lora_fetch_models(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        project_name = r.require_str(p, "projectName")
        drive_root = _remote_posix(r.require_str(p, "driveRoot"), "driveRoot")
        raw_models = p.get("models")
        if not isinstance(raw_models, list) or not raw_models:
            raise _bad("Parameter 'models' must be a non-empty list.")
        verify_sha = r.optional_bool(p, "verifyExistingSha256", False)
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        stream = r.optional_bool(p, "stream", True)
        return cloud_lora.lora_fetch_models(
            session,
            project_name=project_name,
            drive_root=drive_root,
            models=cast("list[object]", raw_models),
            verify_existing_sha256=verify_sha,
            query_timeout=qt,
            stream=stream,
            on_output=(lambda ln: ctx.output(ln, stream="stdout")) if stream else None,
            cancel_event=ctx.cancelled,
        )

    def lora_train_start(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        project_name = r.require_str(p, "projectName")
        base_model = r.require_str(p, "baseModel")
        archive_path = _remote_posix(r.require_str(p, "archivePath"), "archivePath")
        drive_root = _remote_posix(r.require_str(p, "driveRoot"), "driveRoot")
        lora_root = _remote_posix(r.require_str(p, "loraRoot"), "loraRoot")
        part_paths = [_remote_posix(x, "partPaths") for x in _parse_str_list(p.get("partPaths"), "partPaths")]
        resume = r.optional_bool(p, "resume", False)
        min_free_vram = r.require_int(p, "minFreeVramMib", min_value=1)
        steps_per_epoch = r.optional_int_none(p, "stepsPerEpoch", min_value=1)
        max_train_epochs = r.optional_int_none(p, "maxTrainEpochs", min_value=1)
        total_steps = r.optional_int_none(p, "totalSteps", min_value=1)
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        stream = r.optional_bool(p, "stream", True)
        return cloud_lora.lora_train_start(
            session,
            project_name=project_name,
            base_model=base_model,
            archive_path=archive_path,
            part_paths=part_paths,
            drive_root=drive_root,
            lora_root=lora_root,
            resume=resume,
            min_free_vram_mib=min_free_vram,
            steps_per_epoch=steps_per_epoch,
            max_train_epochs=max_train_epochs,
            total_steps=total_steps,
            model_url=r.optional_str(p, "modelUrl"),
            model_sha256=r.optional_str(p, "modelSha256"),
            query_timeout=qt,
            stream=stream,
            on_output=(lambda ln: ctx.output(ln, stream="stdout")) if stream else None,
            cancel_event=ctx.cancelled,
        )

    def lora_train_sync(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        project_name = r.require_str(p, "projectName")
        lora_root = _remote_posix(r.require_str(p, "loraRoot"), "loraRoot")
        raw_drive_root = r.optional_str(p, "driveRoot")
        drive_root = _remote_posix(raw_drive_root, "driveRoot") if raw_drive_root else None
        raw_ckpt = r.optional_str(p, "checkpoint")
        checkpoint: str | None = None
        if raw_ckpt and raw_ckpt != "__latest__":
            checkpoint = cloud_lora.validate_checkpoint_basename(raw_ckpt)
        tail_lines = r.require_int(p, "tailLines", min_value=1)
        qt = r.require_float(p, "queryTimeout", min_value=0.1)
        return cloud_lora.lora_train_sync(
            session,
            project_name=project_name,
            lora_root=lora_root,
            drive_root=drive_root,
            checkpoint=checkpoint,
            tail_lines=tail_lines,
            query_timeout=qt,
            cancel_event=ctx.cancelled,
        )

    def upload_chunked(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        session = r.require_str(p, "session")
        local_path = Path(r.require_str(p, "localPath"))
        if not local_path.is_file():
            raise _bad(f"Upload file not found: {local_path}")
        pkey = "partBytes" if ("uploadPartBytes" not in p and "partBytes" in p) else "uploadPartBytes"
        ssh_raw = r.optional_str(p, "sshKeyPath")
        ssh_p = Path(ssh_raw) if ssh_raw else None
        ut = r.optional_float_none(p, "uploadTimeoutS", min_value=0.1)
        ex = _parse_existing_parts(p.get("existingParts"))
        parts, used_ssh = remote_io.upload_chunked_or_ssh(
            session,
            local_path,
            part_prefix=r.require_str(p, "partPrefix"),
            upload_part_bytes=r.require_int(p, pkey, min_value=1),
            upload_timeout=ut,
            remote_tmp_path=r.require_str(p, "remoteTmpPath"),
            existing_parts=ex,
            cancel_event=ctx.cancelled,
            ssh_key_path=ssh_p,
            progress_cb=lambda idx, tot, sz: ctx.progress(
                "upload_chunk", idx, tot, f"Uploading part {idx}/{tot} ({sz} bytes)"
            ),
            log_cb=lambda msg: ctx.log("info", "colab.upload_chunked", {"session": session, "detail": msg}),
        )
        return {"partPaths": parts, "usedSshFallback": used_ssh}

    def kernel_list(self, p: r.JsonDict, _ctx: r.RequestContext) -> r.JsonDict:
        ks = kernel.list_kernels(
            r.require_str(p, "session"), query_timeout=r.require_float(p, "queryTimeout", min_value=0.1)
        )
        return {
            "kernels": [
                {
                    "id": str(k.get("id") or ""),
                    "name": str(k.get("name") or ""),
                    "executionState": str(k.get("execution_state") or k.get("executionState") or "unknown"),
                }
                for k in ks
            ]
        }

    def kernel_delete(self, p: r.JsonDict, _ctx: r.RequestContext) -> r.JsonDict:
        kernel.delete_kernel(
            r.require_str(p, "session"),
            r.require_str(p, "kernelId"),
            query_timeout=r.require_float(p, "queryTimeout", min_value=0.1),
        )
        return {"deleted": True}

    def kernel_start_bg(self, p: r.JsonDict, _ctx: r.RequestContext) -> r.JsonDict:
        kid, out = kernel.start_background_kernel_job(
            r.require_str(p, "session"),
            r.require_str(p, "code"),
            ready_marker=r.require_str(p, "readyMarker"),
            env=_parse_str_dict(p.get("env"), "env"),
            ready_timeout_s=r.require_float(p, "readyTimeoutS", min_value=0.1),
        )
        return {"kernelId": kid, "output": out}

    def vision_batch(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        raw_items = p.get("items")
        raw_specs = p.get("modelSpecs")
        if not isinstance(raw_items, list) or not isinstance(raw_specs, dict):
            raise _bad("Parameters 'items' (list) and 'modelSpecs' (object) are required.")
        items = _parse_vision_items(cast("list[object]", raw_items))
        specs = _parse_vision_model_specs(cast("dict[object, object]", raw_specs))
        wp = r.optional_bool(p, "withPalette", False)
        out_dir = r.optional_str(p, "outputMaskDir")
        th = (
            r.require_float(p, "threshold", min_value=0.0, max_value=1.0)
            if wp
            else r.optional_float_none(p, "threshold", min_value=0.0, max_value=1.0)
        )
        cc = (
            r.require_int(p, "colorCount", min_value=1, max_value=32)
            if wp
            else r.optional_int_none(p, "colorCount", min_value=1, max_value=32)
        )
        sess, res = cloud_vision.run_colab_vision_batch(
            items,
            model_specs=specs,
            raw_threshold=r.require_float(p, "rawThreshold", min_value=0.0, max_value=1.0),
            general_threshold=r.require_float(p, "generalThreshold", min_value=0.0, max_value=1.0),
            query_timeout=r.require_float(p, "queryTimeout", min_value=0.1),
            exec_timeout=r.optional_float_none(p, "execTimeoutS", min_value=0.1) or 300.0,
            session_name=r.optional_str(p, "session"),
            input_side=r.optional_int_none(p, "inputSide", min_value=1),
            num_classes=r.optional_int_none(p, "numClasses", min_value=1),
            u2net_input_side=r.optional_int_none(p, "u2netInputSide", min_value=1),
            with_palette=wp,
            threshold=th,
            color_count=cc,
            use_subject_mask=r.optional_bool(p, "useSubjectMask", True),
            output_mask_dir=Path(out_dir) if out_dir else None,
            cancel_event=ctx.cancelled,
            on_output=lambda ln: ctx.output(ln, stream="milestone"),
            on_log=lambda ev, f: ctx.log("info", ev, f),
        )
        return {"session": sess, "results": res}

    def clear_ssh_sessions(self, p: r.JsonDict, ctx: r.RequestContext) -> r.JsonDict:
        cleared = remote_io.clear_remote_ssh_sessions(
            r.require_str(p, "session"),
            query_timeout=r.require_float(p, "queryTimeout", min_value=0.1),
            cancel_event=ctx.cancelled,
        )
        return {"cleared": cleared}


def build_colab_server(*, stdin: IO[bytes] | None = None, stdout: IO[bytes] | None = None) -> r.JsonRpcServer:
    flows = _OAuthFlowStore()
    handlers = _ColabRpcHandlers(flows)
    server = r.JsonRpcServer(stdin=stdin, stdout=stdout, on_shutdown=flows.clear)
    routes: tuple[tuple[str, r.RpcHandler], ...] = (
        ("colab.auth.status", handlers.auth_status),
        ("colab.auth.start", handlers.auth_start),
        ("colab.auth.complete", handlers.auth_complete),
        ("colab.auth.logout", handlers.auth_logout),
        ("colab.sessions.list", handlers.sessions_list),
        ("colab.sessions.create", handlers.sessions_create),
        ("colab.sessions.stop", handlers.sessions_stop),
        ("colab.sessions.usage", handlers.sessions_usage),
        ("colab.drive.check", handlers.drive_check),
        ("colab.drive.mount", handlers.drive_mount),
        ("colab.exec", handlers.exec_script),
        ("colab.stage_models", handlers.stage_models),
        ("colab.sync_share_url", handlers.sync_share_url),
        ("colab.lora.readiness", handlers.lora_readiness),
        ("colab.lora.fetch_models", handlers.lora_fetch_models),
        ("colab.lora.train_start", handlers.lora_train_start),
        ("colab.lora.train_sync", handlers.lora_train_sync),
        ("colab.upload_chunked", handlers.upload_chunked),
        ("colab.kernel.list", handlers.kernel_list),
        ("colab.kernel.delete", handlers.kernel_delete),
        ("colab.kernel.start_bg", handlers.kernel_start_bg),
        ("colab.vision_batch", handlers.vision_batch),
        ("colab.clear_ssh_sessions", handlers.clear_ssh_sessions),
    )
    for method, handler in routes:
        server.register(method, _wrap_colab_handler(handler))
    return server


def main() -> int:
    return build_colab_server().serve_forever(protect_stdio=True)


if __name__ == "__main__":
    raise SystemExit(main())

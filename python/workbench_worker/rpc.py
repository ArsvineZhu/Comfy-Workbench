from __future__ import annotations

import contextlib
import json
import math
import os
import sys
import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import IO, Literal, cast

RpcId = str | int
JsonDict = dict[str, object]
LogLevel = Literal["debug", "info", "warn", "error"]
OutputStream = Literal["stdout", "milestone"]
WorkerErrorCode = Literal[
    "CANCELLED",
    "TIMEOUT",
    "GPU_UNAVAILABLE",
    "TOO_MANY_SESSIONS",
    "ASSIGNMENT_UNCERTAIN",
    "TRANSIENT_NETWORK",
    "INVALID_INPUT",
    "INTERNAL",
]
JSONRPC_VERSION = "2.0"
PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603
WORKER_ERROR = -32000


class WorkerRpcError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        error_code: WorkerErrorCode = "INTERNAL",
        code: int = WORKER_ERROR,
        details: Mapping[str, object] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.error_code = error_code
        self.details: dict[str, object] | None = dict(details) if details is not None else None

    def to_payload(self) -> JsonDict:
        data: JsonDict = {
            "errorCode": self.error_code,
            **({"details": self.details} if self.details is not None else {}),
        }
        return {"code": self.code, "message": self.message, "data": data}


@dataclass(frozen=True, slots=True)
class PromptReply:
    value: str
    cancelled: bool = False


class _PromptWaiter:
    def __init__(self) -> None:
        self._event = threading.Event()
        self._reply = cast("PromptReply | None", None)

    def resolve(self, reply: PromptReply) -> None:
        self._reply = reply
        self._event.set()

    def wait(self, *, cancel_event: threading.Event, timeout_s: float) -> PromptReply:
        waited = 0.0
        while not self._event.is_set():
            if cancel_event.is_set():
                raise WorkerRpcError("Request cancelled while waiting for prompt reply.", error_code="CANCELLED")
            if (rem := timeout_s - waited) <= 0:
                raise WorkerRpcError("Timed out waiting for interactive prompt reply.", error_code="TIMEOUT")
            if self._event.wait(timeout=(dt := min(0.1, rem))):
                break
            waited += dt
        if self._reply is None:
            raise WorkerRpcError("Prompt reply missing.", error_code="INTERNAL")
        if self._reply.cancelled:
            raise WorkerRpcError("Interactive prompt cancelled.", error_code="CANCELLED")
        return self._reply


class _PromptRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._waiters = dict[str, _PromptWaiter]()

    def register(self, prompt_id: str) -> _PromptWaiter:
        waiter = _PromptWaiter()
        with self._lock:
            if prompt_id in self._waiters:
                raise WorkerRpcError(
                    f"Duplicate active promptId: {prompt_id}", error_code="INVALID_INPUT", code=INVALID_PARAMS
                )
            self._waiters[prompt_id] = waiter
        return waiter

    def unregister(self, prompt_id: str) -> None:
        with self._lock:
            self._waiters.pop(prompt_id, None)

    def resolve(self, prompt_id: str, reply: PromptReply) -> bool:
        with self._lock:
            waiter = self._waiters.pop(prompt_id, None)
        if waiter is not None:
            waiter.resolve(reply)
        return waiter is not None

    def cancel_all(self) -> None:
        with self._lock:
            waiters = list(self._waiters.values())
            self._waiters.clear()
        for waiter in waiters:
            waiter.resolve(PromptReply(value="", cancelled=True))


@dataclass(slots=True)
class RequestContext:
    request_id: RpcId
    cancelled: threading.Event
    _emit: Callable[[str, JsonDict], None]
    _prompts: _PromptRegistry
    trace_id: str | None = None
    _prompt_seq: int = field(default=0, init=False)
    _prompt_lock: threading.Lock = field(default_factory=threading.Lock, init=False)

    def check_cancelled(self) -> None:
        if self.cancelled.is_set():
            raise WorkerRpcError("Request cancelled.", error_code="CANCELLED")

    def progress(self, phase: str, current: int, total: int, message: str = "", **extra: object) -> None:
        payload: JsonDict = {"id": self.request_id, "phase": phase, "current": int(current), "total": int(total)}
        if message:
            payload["message"] = message
        if self.trace_id is not None:
            payload["traceId"] = self.trace_id
        payload.update({k: v for k, v in extra.items() if v is not None})
        self._emit("$/progress", payload)

    def output(self, line: str, *, stream: OutputStream = "stdout") -> None:
        self._emit("$/output", {"id": self.request_id, "stream": stream, "line": line})

    def log(self, level: LogLevel, name: str, fields: Mapping[str, object] | None = None) -> None:
        self._emit(
            "$/log",
            {
                "id": self.request_id,
                "traceId": self.trace_id,
                "level": level,
                "name": name,
                "fields": dict(fields) if fields else {},
            },
        )

    def prompt(
        self,
        prompt_id: str,
        *,
        title: str,
        message: str,
        secret: bool = False,
        confirm_only: bool = False,
        url: str | None = None,
        timeout_s: float = 120.0,
    ) -> str:
        self.check_cancelled()
        if not (key := prompt_id.strip()):
            with self._prompt_lock:
                self._prompt_seq += 1
                key = f"{self.request_id}:prompt:{self._prompt_seq}"
        waiter = self._prompts.register(key)
        try:
            payload: JsonDict = {
                "id": self.request_id,
                "promptId": key,
                "title": title,
                "message": message,
                "secret": bool(secret),
            }
            if confirm_only:
                payload["confirmOnly"] = True
            if url:
                payload["url"] = url
            self._emit("$/prompt_request", payload)
            return waiter.wait(cancel_event=self.cancelled, timeout_s=timeout_s).value
        finally:
            self._prompts.unregister(key)


RpcHandler = Callable[[JsonDict, RequestContext], JsonDict]


def _is_valid_id(raw: object) -> bool:
    return isinstance(raw, str) or (isinstance(raw, int) and not isinstance(raw, bool))


def _as_dict(raw: object) -> JsonDict | None:
    return {str(k): v for k, v in cast("dict[object, object]", raw).items()} if isinstance(raw, dict) else None


def protect_stdio_framing() -> IO[bytes]:
    rpc_stream = os.fdopen(os.dup(1), "wb", buffering=0)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return rpc_stream


class JsonRpcServer:
    def __init__(
        self,
        *,
        stdin: IO[bytes] | None = None,
        stdout: IO[bytes] | None = None,
        single_flight: bool = False,
        on_shutdown: Callable[[], None] | None = None,
    ) -> None:
        self._stdin = stdin
        self._stdout = stdout
        self._single_flight = single_flight
        self._on_shutdown = on_shutdown
        self._handlers: dict[str, RpcHandler] = {}
        self._write_lock = threading.Lock()
        self._active_lock = threading.Lock()
        self._flight_lock = threading.Lock()
        self._threads_lock = threading.Lock()
        self._active = dict[RpcId, threading.Event]()
        self._prompts = _PromptRegistry()
        self._threads = set[threading.Thread]()

    def register(self, method: str, handler: RpcHandler) -> None:
        self._handlers[method] = handler

    def registered_methods(self) -> tuple[str, ...]:
        return tuple(self._handlers.keys())

    def _write_frame(self, payload: Mapping[str, object]) -> None:
        if self._stdout is not None:
            encoded = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            with self._write_lock:
                self._stdout.write(encoded)
                self._stdout.flush()

    def emit_notification(self, method: str, params: JsonDict) -> None:
        self._write_frame({"jsonrpc": JSONRPC_VERSION, "method": method, "params": params})

    def _write_error(self, req_id: RpcId | None, error: WorkerRpcError) -> None:
        self._write_frame({"jsonrpc": JSONRPC_VERSION, "id": req_id, "error": error.to_payload()})

    def _handle_notification(self, method: str, params: JsonDict) -> None:
        if method == "$/cancel" and _is_valid_id(target_id := params.get("id")):
            with self._active_lock:
                event = self._active.get(cast("RpcId", target_id))
            if event is not None:
                event.set()
        elif method == "$/prompt_reply" and isinstance(raw_pid := params.get("promptId"), str) and raw_pid:
            val = params.get("value")
            self._prompts.resolve(
                raw_pid, PromptReply(str(val) if val is not None else "", bool(params.get("cancelled", False)))
            )

    def _execute_request(
        self, req_id: RpcId, method: str, params: JsonDict, cancel_event: threading.Event, trace_id: str | None = None
    ) -> None:
        try:
            if (handler := self._handlers.get(method)) is None:
                self._write_error(
                    req_id,
                    WorkerRpcError(f"Unknown RPC method: {method}", error_code="INVALID_INPUT", code=METHOD_NOT_FOUND),
                )
                return
            ctx = RequestContext(req_id, cancel_event, self.emit_notification, self._prompts, trace_id)
            with self._flight_lock if self._single_flight else contextlib.nullcontext():
                ctx.check_cancelled()
                result = handler(params, ctx)
            if cancel_event.is_set():
                self._write_error(req_id, WorkerRpcError("Request cancelled.", error_code="CANCELLED"))
            else:
                self._write_frame({"jsonrpc": JSONRPC_VERSION, "id": req_id, "result": result})
        except WorkerRpcError as err:
            self._write_error(req_id, err)
        except (ValueError, FileNotFoundError) as err:
            self._write_error(req_id, WorkerRpcError(str(err), error_code="INVALID_INPUT", code=INVALID_PARAMS))
        except Exception as err:  # noqa: BLE001
            self._write_error(
                req_id, WorkerRpcError(f"{err.__class__.__name__}: {err}", error_code="INTERNAL", code=INTERNAL_ERROR)
            )
        finally:
            with self._active_lock:
                if self._active.get(req_id) is cancel_event:
                    self._active.pop(req_id, None)

    def _dispatch_line(self, raw_line: bytes) -> None:
        if not (text := raw_line.decode("utf-8", errors="replace").strip()):
            return
        try:
            parsed: object = json.loads(text)
        except json.JSONDecodeError as err:
            self._write_error(
                None, WorkerRpcError(f"Invalid JSON: {err}", error_code="INVALID_INPUT", code=PARSE_ERROR)
            )
            return
        if (msg := _as_dict(parsed)) is None or msg.get("jsonrpc") != JSONRPC_VERSION:
            self._write_error(
                None, WorkerRpcError("Expected JSON-RPC 2.0 object.", error_code="INVALID_INPUT", code=INVALID_REQUEST)
            )
            return
        method = msg.get("method")
        raw_id = msg.get("id")
        opt_id = cast("RpcId", raw_id) if _is_valid_id(raw_id) else None
        if not isinstance(method, str) or not method:
            self._write_error(
                opt_id, WorkerRpcError("Missing method name.", error_code="INVALID_INPUT", code=INVALID_REQUEST)
            )
            return
        params = {} if (raw_params := msg.get("params")) is None else _as_dict(raw_params)
        if params is None:
            self._write_error(
                opt_id, WorkerRpcError("Params must be a JSON object.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
            )
            return
        if "id" not in msg or raw_id is None:
            self._handle_notification(method, params)
            return
        if opt_id is None:
            self._write_error(
                None,
                WorkerRpcError(
                    "Request id must be a string or integer.", error_code="INVALID_INPUT", code=INVALID_REQUEST
                ),
            )
            return
        trace_id = rt.strip() if isinstance(rt := msg.get("traceId"), str) and rt.strip() else None
        cancel_event = threading.Event()
        with self._active_lock:
            if opt_id in self._active:
                self._write_error(
                    opt_id,
                    WorkerRpcError(
                        f"Duplicate in-flight request id: {opt_id}", error_code="INVALID_INPUT", code=INVALID_REQUEST
                    ),
                )
                return
            self._active[opt_id] = cancel_event

        def _runner(rid: RpcId = opt_id, p: JsonDict = params) -> None:
            try:
                self._execute_request(rid, method, p, cancel_event, trace_id)
            finally:
                with self._threads_lock:
                    self._threads.discard(threading.current_thread())

        worker = threading.Thread(target=_runner, name=f"rpc-{opt_id}", daemon=True)
        with self._threads_lock:
            self._threads.add(worker)
        worker.start()

    def serve_forever(self, *, protect_stdio: bool = True) -> int:
        own_rpc_stream = False
        if self._stdout is None:
            self._stdout = protect_stdio_framing() if protect_stdio else sys.stdout.buffer
            own_rpc_stream = protect_stdio
        in_stream = self._stdin if self._stdin is not None else sys.stdin.buffer
        interrupted = False
        try:
            while line := in_stream.readline():
                self._dispatch_line(line)
        except BaseException:
            interrupted = True
            raise
        finally:
            self._prompts.cancel_all()
            if interrupted:
                with self._active_lock:
                    for ev in self._active.values():
                        ev.set()
            with self._threads_lock:
                pending = list(self._threads)
            for thread in pending:
                thread.join(timeout=5.0)
            with self._active_lock:
                for ev in self._active.values():
                    ev.set()
            if self._on_shutdown is not None:
                self._on_shutdown()
            if own_rpc_stream and self._stdout is not None:
                self._stdout.close()
        return 0


def _bad_param(msg: str) -> WorkerRpcError:
    return WorkerRpcError(msg, error_code="INVALID_INPUT", code=INVALID_PARAMS)


def require_str(params: JsonDict, key: str) -> str:
    if isinstance(v := params.get(key), str) and v.strip():
        return v
    raise _bad_param(f"Parameter '{key}' must be a non-empty string.")


def require_bool(params: JsonDict, key: str) -> bool:
    if isinstance(v := params.get(key), bool):
        return v
    raise _bad_param(f"Parameter '{key}' is required and must be a boolean.")


def require_int(params: JsonDict, key: str, *, min_value: int | None = None, max_value: int | None = None) -> int:
    if key not in params or (v := params[key]) is None or isinstance(v, bool) or not isinstance(v, int):
        raise _bad_param(f"Parameter '{key}' must be an integer.")
    if (min_value is not None and v < min_value) or (max_value is not None and v > max_value):
        raise _bad_param(f"Parameter '{key}' out of bounds [{min_value}, {max_value}] (got {v}).")
    return v


def require_float(
    params: JsonDict, key: str, *, min_value: float | None = None, max_value: float | None = None
) -> float:
    if (
        key not in params
        or (v := params[key]) is None
        or isinstance(v, bool)
        or not isinstance(v, int | float)
        or not math.isfinite(out := float(v))
    ):
        raise _bad_param(f"Parameter '{key}' must be a finite number.")
    if (min_value is not None and out < min_value) or (max_value is not None and out > max_value):
        raise _bad_param(f"Parameter '{key}' out of bounds [{min_value}, {max_value}] (got {out}).")
    return out


def optional_str(params: JsonDict, key: str) -> str | None:
    if (v := params.get(key)) is None:
        return None
    if not isinstance(v, str):
        raise _bad_param(f"Parameter '{key}' must be a string.")
    return v.strip() or None


def optional_bool(params: JsonDict, key: str, default: bool) -> bool:
    if (v := params.get(key)) is None:
        return default
    if not isinstance(v, bool):
        raise _bad_param(f"Parameter '{key}' must be a boolean.")
    return v


def optional_int_none(
    params: JsonDict, key: str, *, min_value: int | None = None, max_value: int | None = None
) -> int | None:
    return None if params.get(key) is None else require_int(params, key, min_value=min_value, max_value=max_value)


def optional_float_none(
    params: JsonDict, key: str, *, min_value: float | None = None, max_value: float | None = None
) -> float | None:
    return None if params.get(key) is None else require_float(params, key, min_value=min_value, max_value=max_value)


def optional_int(params: JsonDict, key: str, default: int) -> int:
    return default if (val := optional_int_none(params, key)) is None else val


def optional_float(params: JsonDict, key: str, default: float) -> float:
    return default if (val := optional_float_none(params, key)) is None else val

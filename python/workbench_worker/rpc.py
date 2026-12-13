"""NDJSON JSON-RPC 2.0 stdio runtime with stdout-fd framing protection and cooperative cancellation."""

from __future__ import annotations

import json
import os
import sys
import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import IO, Literal, cast

RpcId = str | int
JsonDict = dict[str, object]
LogLevel = Literal["debug", "info", "warn", "error"]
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
    """Structured JSON-RPC error surfaced to the Rust supervisor."""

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
        self.error_code: WorkerErrorCode = error_code
        self.details: dict[str, object] | None = dict(details) if details is not None else None

    def to_payload(self) -> JsonDict:
        data: JsonDict = {"errorCode": self.error_code}
        if self.details is not None:
            data["details"] = self.details
        return {"code": self.code, "message": self.message, "data": data}


@dataclass(frozen=True, slots=True)
class PromptReply:
    reply: str
    cancelled: bool = False


class _PromptWaiter:
    def __init__(self) -> None:
        self._event = threading.Event()
        self._reply: PromptReply | None = None

    def resolve(self, reply: PromptReply) -> None:
        self._reply = reply
        self._event.set()

    def wait(self, *, cancel_event: threading.Event, timeout_s: float) -> PromptReply:
        deadline = timeout_s
        step = 0.1
        waited = 0.0
        while not self._event.is_set():
            if cancel_event.is_set():
                raise WorkerRpcError("Request cancelled while waiting for prompt reply.", error_code="CANCELLED")
            remaining = deadline - waited
            if remaining <= 0:
                raise WorkerRpcError("Timed out waiting for interactive prompt reply.", error_code="TIMEOUT")
            slice_s = min(step, remaining)
            if self._event.wait(timeout=slice_s):
                break
            waited += slice_s
        if self._reply is None:
            raise WorkerRpcError("Prompt reply missing.", error_code="INTERNAL")
        if self._reply.cancelled:
            raise WorkerRpcError("Interactive prompt cancelled.", error_code="CANCELLED")
        return self._reply


class _PromptRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._waiters: dict[str, _PromptWaiter] = {}

    def register(self, prompt_id: str) -> _PromptWaiter:
        waiter = _PromptWaiter()
        with self._lock:
            self._waiters[prompt_id] = waiter
        return waiter

    def unregister(self, prompt_id: str) -> None:
        with self._lock:
            self._waiters.pop(prompt_id, None)

    def resolve(self, prompt_id: str, reply: PromptReply) -> bool:
        with self._lock:
            waiter = self._waiters.pop(prompt_id, None)
        if waiter is None:
            return False
        waiter.resolve(reply)
        return True

    def cancel_all(self) -> None:
        with self._lock:
            waiters = list(self._waiters.values())
            self._waiters.clear()
        for waiter in waiters:
            waiter.resolve(PromptReply(reply="", cancelled=True))


@dataclass(slots=True)
class RequestContext:
    """Per-request context providing cancellation, progress, log, and interactive prompt bridges."""

    request_id: RpcId
    cancelled: threading.Event
    _emit: Callable[[str, JsonDict], None]
    _prompts: _PromptRegistry
    trace_id: str | None = None
    _prompt_seq: int = field(default=0, init=False)

    def check_cancelled(self) -> None:
        if self.cancelled.is_set():
            raise WorkerRpcError("Request cancelled.", error_code="CANCELLED")

    def progress(self, stage: str, current: int, total: int, message: str = "") -> None:
        payload: JsonDict = {
            "requestId": self.request_id,
            "stage": stage,
            "current": int(current),
            "total": int(total),
            "message": message,
        }
        if self.trace_id is not None:
            payload["traceId"] = self.trace_id
        self._emit("$/progress", payload)

    def log(self, level: LogLevel, message: str) -> None:
        payload: JsonDict = {
            "requestId": self.request_id,
            "level": level,
            "message": message,
        }
        if self.trace_id is not None:
            payload["traceId"] = self.trace_id
        self._emit("$/log", payload)

    def prompt(
        self,
        prompt_id: str,
        kind: str,
        prompt: str,
        url: str | None = None,
        timeout_s: float = 120.0,
    ) -> str:
        self.check_cancelled()
        key = prompt_id.strip()
        if not key:
            self._prompt_seq += 1
            key = f"{self.request_id}:prompt:{self._prompt_seq}"
        waiter = self._prompts.register(key)
        try:
            self._emit(
                "$/prompt_request",
                {
                    "requestId": self.request_id,
                    "promptId": key,
                    "kind": kind,
                    "prompt": prompt,
                    "url": url,
                },
            )
            result = waiter.wait(cancel_event=self.cancelled, timeout_s=timeout_s)
            return result.reply
        finally:
            self._prompts.unregister(key)


RpcHandler = Callable[[JsonDict, RequestContext], JsonDict]


def _is_valid_id(raw: object) -> bool:
    return isinstance(raw, str) or (isinstance(raw, int) and not isinstance(raw, bool))


def _as_dict(raw: object) -> JsonDict | None:
    if not isinstance(raw, dict):
        return None
    return {str(k): v for k, v in cast(dict[object, object], raw).items()}


def protect_stdio_framing() -> IO[bytes]:
    """Duplicate fd 1 for exclusive JSON-RPC output and redirect `sys.stdout` to `sys.stderr`."""
    rpc_fd = os.dup(1)
    rpc_stream = os.fdopen(rpc_fd, "wb", buffering=0)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return rpc_stream


class JsonRpcServer:
    """Thread-safe NDJSON JSON-RPC 2.0 server over stdio or injected byte streams."""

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
        self._active: dict[RpcId, threading.Event] = {}
        self._prompts = _PromptRegistry()
        self._flight_lock = threading.Lock()
        self._threads: set[threading.Thread] = set()
        self._threads_lock = threading.Lock()

    def register(self, method: str, handler: RpcHandler) -> None:
        self._handlers[method] = handler

    def registered_methods(self) -> tuple[str, ...]:
        return tuple(self._handlers.keys())

    def _write_frame(self, payload: Mapping[str, object]) -> None:
        stream = self._stdout
        if stream is None:
            return
        encoded = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        with self._write_lock:
            stream.write(encoded)
            stream.flush()

    def emit_notification(self, method: str, params: JsonDict) -> None:
        self._write_frame({"jsonrpc": JSONRPC_VERSION, "method": method, "params": params})

    def _write_result(self, req_id: RpcId, result: JsonDict) -> None:
        self._write_frame({"jsonrpc": JSONRPC_VERSION, "id": req_id, "result": result})

    def _write_error(self, req_id: RpcId | None, error: WorkerRpcError) -> None:
        self._write_frame({"jsonrpc": JSONRPC_VERSION, "id": req_id, "error": error.to_payload()})

    def _handle_notification(self, method: str, params: JsonDict) -> None:
        if method == "$/cancel":
            target_id = params.get("id")
            if _is_valid_id(target_id):
                with self._active_lock:
                    event = self._active.get(cast(RpcId, target_id))
                if event is not None:
                    event.set()
            return
        if method == "$/prompt_reply":
            raw_pid = params.get("promptId")
            if isinstance(raw_pid, str) and raw_pid:
                reply_text = str(params.get("reply") or "")
                cancelled = bool(params.get("cancelled", False))
                self._prompts.resolve(raw_pid, PromptReply(reply=reply_text, cancelled=cancelled))

    def _execute_request(
        self,
        req_id: RpcId,
        method: str,
        params: JsonDict,
        cancel_event: threading.Event,
        trace_id: str | None = None,
    ) -> None:
        try:
            handler = self._handlers.get(method)
            if handler is None:
                self._write_error(
                    req_id,
                    WorkerRpcError(
                        f"Unknown RPC method: {method}",
                        error_code="INVALID_INPUT",
                        code=METHOD_NOT_FOUND,
                    ),
                )
                return
            ctx = RequestContext(
                request_id=req_id,
                cancelled=cancel_event,
                _emit=self.emit_notification,
                _prompts=self._prompts,
                trace_id=trace_id,
            )
            if self._single_flight:
                with self._flight_lock:
                    ctx.check_cancelled()
                    result = handler(params, ctx)
            else:
                ctx.check_cancelled()
                result = handler(params, ctx)
            if cancel_event.is_set():
                self._write_error(req_id, WorkerRpcError("Request cancelled.", error_code="CANCELLED"))
                return
            self._write_result(req_id, result)
        except WorkerRpcError as err:
            self._write_error(req_id, err)
        except ValueError as err:
            self._write_error(
                req_id,
                WorkerRpcError(str(err), error_code="INVALID_INPUT", code=INVALID_PARAMS),
            )
        except FileNotFoundError as err:
            self._write_error(
                req_id,
                WorkerRpcError(str(err), error_code="INVALID_INPUT", code=INVALID_PARAMS),
            )
        except Exception as err:  # noqa: BLE001 - worker boundary converts unexpected exceptions to RPC errors
            self._write_error(
                req_id,
                WorkerRpcError(f"{err.__class__.__name__}: {err}", error_code="INTERNAL", code=INTERNAL_ERROR),
            )
        finally:
            with self._active_lock:
                self._active.pop(req_id, None)

    def _dispatch_line(self, raw_line: bytes) -> None:
        text = raw_line.decode("utf-8", errors="replace").strip()
        if not text:
            return
        try:
            parsed: object = json.loads(text)
        except json.JSONDecodeError as err:
            self._write_error(
                None,
                WorkerRpcError(f"Invalid JSON: {err}", error_code="INVALID_INPUT", code=PARSE_ERROR),
            )
            return

        msg = _as_dict(parsed)
        if msg is None or msg.get("jsonrpc") != JSONRPC_VERSION:
            self._write_error(
                None,
                WorkerRpcError("Expected JSON-RPC 2.0 object.", error_code="INVALID_INPUT", code=INVALID_REQUEST),
            )
            return

        method = msg.get("method")
        if not isinstance(method, str) or not method:
            raw_id = msg.get("id")
            req_id = cast(RpcId, raw_id) if _is_valid_id(raw_id) else None
            self._write_error(
                req_id,
                WorkerRpcError("Missing method name.", error_code="INVALID_INPUT", code=INVALID_REQUEST),
            )
            return

        raw_params = msg.get("params")
        if raw_params is None:
            params: JsonDict = {}
        else:
            parsed_params = _as_dict(raw_params)
            if parsed_params is None:
                raw_id = msg.get("id")
                req_id = cast(RpcId, raw_id) if _is_valid_id(raw_id) else None
                self._write_error(
                    req_id,
                    WorkerRpcError("Params must be a JSON object.", error_code="INVALID_INPUT", code=INVALID_PARAMS),
                )
                return
            params = parsed_params

        if "id" not in msg or msg["id"] is None:
            self._handle_notification(method, params)
            return

        raw_id = msg["id"]
        if not _is_valid_id(raw_id):
            self._write_error(
                None,
                WorkerRpcError(
                    "Request id must be a string or integer.", error_code="INVALID_INPUT", code=INVALID_REQUEST
                ),
            )
            return

        req_id = cast(RpcId, raw_id)
        raw_trace = msg.get("traceId")
        trace_id = raw_trace.strip() if isinstance(raw_trace, str) and raw_trace.strip() else None
        cancel_event = threading.Event()
        with self._active_lock:
            self._active[req_id] = cancel_event

        def _runner() -> None:
            try:
                self._execute_request(req_id, method, params, cancel_event, trace_id)
            finally:
                with self._threads_lock:
                    self._threads.discard(threading.current_thread())

        worker = threading.Thread(target=_runner, name=f"rpc-{req_id}", daemon=True)
        with self._threads_lock:
            self._threads.add(worker)
        worker.start()

    def serve_forever(self, *, protect_stdio: bool = True) -> int:
        """Read NDJSON frames until stdin closes, wait for active requests, and shut down cleanly."""
        own_rpc_stream = False
        if self._stdout is None:
            if protect_stdio:
                self._stdout = protect_stdio_framing()
                own_rpc_stream = True
            else:
                self._stdout = sys.stdout.buffer
        in_stream = self._stdin if self._stdin is not None else sys.stdin.buffer

        interrupted = False
        try:
            while True:
                line = in_stream.readline()
                if not line:
                    break
                self._dispatch_line(line)
        except BaseException:
            interrupted = True
            raise
        finally:
            self._prompts.cancel_all()
            if interrupted:
                with self._active_lock:
                    for event in self._active.values():
                        event.set()
            with self._threads_lock:
                pending = list(self._threads)
            for thread in pending:
                thread.join(timeout=5.0)
            with self._active_lock:
                for event in self._active.values():
                    event.set()
            if self._on_shutdown is not None:
                self._on_shutdown()
            if own_rpc_stream and self._stdout is not None:
                self._stdout.close()
        return 0


def require_str(params: JsonDict, key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not value.strip():
        raise WorkerRpcError(
            f"Parameter '{key}' must be a non-empty string.", error_code="INVALID_INPUT", code=INVALID_PARAMS
        )
    return value


def optional_str(params: JsonDict, key: str) -> str | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise WorkerRpcError(f"Parameter '{key}' must be a string.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    stripped = value.strip()
    return stripped or None


def optional_bool(params: JsonDict, key: str, default: bool) -> bool:
    value = params.get(key)
    if value is None:
        return default
    if not isinstance(value, bool):
        raise WorkerRpcError(f"Parameter '{key}' must be a boolean.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return value


def optional_int(params: JsonDict, key: str, default: int) -> int:
    value = params.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise WorkerRpcError(f"Parameter '{key}' must be an integer.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return value


def optional_float(params: JsonDict, key: str, default: float) -> float:
    value = params.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise WorkerRpcError(f"Parameter '{key}' must be a number.", error_code="INVALID_INPUT", code=INVALID_PARAMS)
    return float(value)

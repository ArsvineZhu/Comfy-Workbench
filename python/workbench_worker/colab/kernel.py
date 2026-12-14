"""Remote Jupyter kernel inspection and detached busy-kernel execution on Colab."""

from __future__ import annotations

import json
import queue
import re
import time
import urllib.error
import urllib.request
from operator import attrgetter
from typing import Protocol, cast
from urllib.parse import quote

from .sdk_adapter import ColabCliError, ColabSessionRecord, create_remote_runtime, resolve_session

_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_KERNEL_GONE = frozenset({"dead", "restarting"})
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


class _KernelConnEvent(Protocol):
    def is_set(self) -> bool: ...
    def wait(self, timeout: float | None = None) -> bool: ...


class _KernelWsClient(Protocol):
    connection_ready: _KernelConnEvent

    def execute(self, code: str, allow_stdin: bool = False) -> str: ...
    def get_iopub_msg(self, timeout: float | None = None) -> dict[str, object]: ...


def _as_table(raw: object) -> dict[str, object] | None:
    if not isinstance(raw, dict):
        return None
    return {str(k): v for k, v in cast("dict[object, object]", raw).items()}


def _kernel_api_request(
    record: ColabSessionRecord,
    path: str,
    *,
    query_timeout: float,
    method: str = "GET",
    allow_404: bool = False,
) -> bytes:
    url = f"{record.url.rstrip('/')}{path}?colab-runtime-proxy-token={quote(record.token, safe='')}"
    headers = {
        "Accept": "application/json",
        "User-Agent": _GOOGLE_AGENT_UA,
        "X-Colab-Client-Agent": "colab-cli",
        "X-Colab-Runtime-Proxy-Token": record.token,
    }
    try:
        req = urllib.request.Request(url, method=method, headers=headers)
        with urllib.request.urlopen(req, timeout=query_timeout) as resp:
            return cast("bytes", resp.read())
    except urllib.error.HTTPError as exc:
        with exc:
            if allow_404 and exc.code == 404:
                return b""
            raise ColabCliError(f"Colab kernel API {method} {path} failed (HTTP {exc.code}): {exc.reason}") from exc
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise ColabCliError(f"Colab kernel API {method} {path} failed: {exc}") from exc


def list_kernels(session_name: str, *, query_timeout: float) -> list[dict[str, object]]:
    """Return active Jupyter kernels on the remote Colab runtime."""
    raw = _kernel_api_request(resolve_session(session_name), "/api/kernels", query_timeout=query_timeout)
    try:
        parsed: object = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ColabCliError(f"Invalid /api/kernels response for '{session_name}': {exc}") from exc
    if not isinstance(parsed, list):
        raise ColabCliError(f"Unexpected /api/kernels payload for '{session_name}'.")
    out: list[dict[str, object]] = []
    for item in cast("list[object]", parsed):
        table = _as_table(item)
        if table is not None:
            out.append(table)
    return out


def delete_kernel(session_name: str, kernel_id: str, *, query_timeout: float) -> None:
    """Shut down a remote Jupyter kernel, ignoring missing kernels."""
    cleaned = kernel_id.strip()
    if cleaned:
        _kernel_api_request(
            resolve_session(session_name),
            f"/api/kernels/{quote(cleaned, safe='')}",
            query_timeout=query_timeout,
            method="DELETE",
            allow_404=True,
        )


def start_background_kernel_job(
    session_name: str,
    code: str,
    *,
    ready_marker: str,
    ready_timeout_s: float,
    env: dict[str, str] | None = None,
) -> tuple[str, str]:
    """Start code on a dedicated Colab Jupyter kernel and detach without shutting it down."""
    prelude = ""
    if env:
        bad_key = next((k for k in env if not _ENV_KEY_RE.fullmatch(k)), None)
        if bad_key is not None:
            raise ColabCliError(f"Invalid environment variable name: {bad_key!r}")
        prelude = "import os\n" + "".join(f"os.environ[{k!r}] = {v!r}\n" for k, v in env.items())

    runtime = create_remote_runtime(session_name)
    started_ok = False
    try:
        ws = cast("_KernelWsClient", attrgetter("_manager.client")(runtime.kernel_client))
        kernel_id = runtime.kernel_id
        if not kernel_id:
            raise ColabCliError(f"Colab runtime did not return a kernel id for '{session_name}'.")
        if not ws.connection_ready.wait(timeout=ready_timeout_s):
            raise ColabCliError(f"Timed out waiting for WebSocket handshake on kernel '{kernel_id}'.")
        msg_id = ws.execute(prelude + code, allow_stdin=False)
        deadline = time.monotonic() + ready_timeout_s
        chunks: list[str] = []
        while True:
            if not ws.connection_ready.is_set():
                raise ColabCliError(f"Kernel WebSocket connection lost while launching on '{session_name}'.")
            left = deadline - time.monotonic()
            if left <= 0:
                raise ColabCliError(f"Timed out waiting for '{ready_marker}' on kernel '{kernel_id}'.")
            try:
                msg = ws.get_iopub_msg(timeout=min(1.0, left))
            except queue.Empty:
                continue
            hdr = _as_table(msg.get("header")) or {}
            content = _as_table(msg.get("content")) or {}
            msg_type = hdr.get("msg_type")
            if msg_type == "status" and content.get("execution_state") in _KERNEL_GONE:
                raise ColabCliError(f"Kernel {content.get('execution_state')} before '{ready_marker}'.")
            if (_as_table(msg.get("parent_header")) or {}).get("msg_id") != msg_id:
                continue
            if msg_type == "stream" and isinstance(content.get("text"), str):
                chunks.append(cast("str", content["text"]))
                joined = "".join(chunks)
                if ready_marker in joined:
                    started_ok = True
                    return kernel_id, joined
            elif msg_type == "error":
                tb = content.get("traceback")
                err = f"{content.get('ename', 'Error')}: {content.get('evalue', '')}"
                detail = "".join(str(x) for x in cast("list[object]", tb)) if isinstance(tb, list) else err
                raise ColabCliError(f"Background kernel launch failed:\n{detail.strip()}")
            elif msg_type == "status" and content.get("execution_state") == "idle":
                raise ColabCliError(f"Background kernel exited before '{ready_marker}':\n{''.join(chunks).strip()}")
    finally:
        runtime.stop(shutdown_kernel=not started_ok)

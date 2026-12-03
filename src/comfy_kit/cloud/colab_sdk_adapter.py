"""Lazy integration adapter over `google-colab-cli` internals."""

from __future__ import annotations

import codecs
import json
import os
import pathlib
import queue
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import datetime
from importlib import import_module
from operator import attrgetter
from typing import Protocol, cast
from urllib.parse import quote, urljoin

from comfy_kit.host_tools import child_session, stop_child


class ColabCliError(RuntimeError):
    """Raised when a `colab` CLI or SDK operation fails unexpectedly."""


class _ColabClient(Protocol):
    colab_domain: str

    def unassign(self, endpoint: str) -> object: ...


class _ColabSessionRecord(Protocol):
    name: str
    endpoint: str
    url: str
    token: str


class _ColabProxyInfo(Protocol):
    token: str
    url: str

    def expires_at(self) -> datetime: ...


class _ColabAssignment(Protocol):
    endpoint: str
    runtime_proxy_info: _ColabProxyInfo


class _ColabSessionStore(Protocol):
    def get(self, name: str) -> _ColabSessionRecord | None: ...

    def add(self, state: _ColabSessionRecord) -> None: ...


class _ColabRuntimeState(Protocol):
    @property
    def store(self) -> _ColabSessionStore: ...

    def sync_sessions(self) -> tuple[dict[str, _ColabSessionRecord], list[_ColabAssignment]]: ...

    def get_session(self, name: str, ignore_missing_session: bool = False) -> _ColabSessionRecord | None: ...


class _KernelConnEvent(Protocol):
    def is_set(self) -> bool: ...

    def wait(self, timeout: float | None = None) -> bool: ...


class _KernelWsClient(Protocol):
    connection_ready: _KernelConnEvent

    def execute(self, code: str, allow_stdin: bool = False) -> str: ...

    def get_iopub_msg(self, timeout: float | None = None) -> dict[str, object]: ...


class _ColabRuntimeObj(Protocol):
    kernel_id: str | None

    @property
    def kernel_client(self) -> object: ...

    def stop(self, shutdown_kernel: bool = False) -> None: ...


class _ColabStateModule(Protocol):
    SessionState: Callable[..., _ColabSessionRecord]


class _ColabIssueRequest(Protocol):
    def __call__(
        self,
        endpoint: str,
        *,
        method: str = "GET",
        headers: dict[str, str] | None = None,
        schema: object = None,
        data: bytes | None = None,
    ) -> object: ...


class _ColabClientModule(Protocol):
    Client: Callable[[object, object], _ColabClient]
    Prod: Callable[[], object]
    TUN_ENDPOINT: str
    GetUnassignRequest: type
    COLAB_XSRF_TOKEN_HEADER: dict[str, str]


class _ColabAuthModule(Protocol):
    def get_credentials(self, config_path: str) -> object: ...


def track_endpoint(endpoint: str, *, variant: str, hardware: str, shape: str) -> str:
    """Register an untracked Colab assignment in the local `colab_cli` session store."""
    try:
        state = cast(_ColabRuntimeState, import_module("colab_cli.common").state)
        records = cast(_ColabStateModule, import_module("colab_cli.state"))
    except ImportError as exc:
        raise ColabCliError(
            "Connecting to a browser-created Colab runtime requires the cloud extra. "
            "Run `uv run --extra cloud comfy-cloud tunnel` from the Kit checkout."
        ) from exc

    tracked, assignments = state.sync_sessions()
    for record in tracked.values():
        if record.endpoint == endpoint:
            return record.name
    assignment = next((entry for entry in assignments if entry.endpoint == endpoint), None)
    if assignment is None:
        raise ColabCliError(f"Colab runtime '{endpoint}' is no longer active.")

    # The endpoint is unique across active assignments and does not reserve a Kit session name.
    existing = state.store.get(endpoint)
    if existing is not None:
        if existing.endpoint == endpoint:
            return existing.name
        raise ColabCliError(f"Colab session name '{endpoint}' is already in use.")
    proxy = assignment.runtime_proxy_info
    state.store.add(
        records.SessionState(
            name=endpoint,
            endpoint=assignment.endpoint,
            token=proxy.token,
            url=proxy.url,
            token_expires_at=proxy.expires_at(),
            variant=variant,
            accelerator=hardware,
            machine_shape=shape.upper(),
        )
    )
    print(f"[comfy-cloud] Registered existing Colab runtime as '{endpoint}'.", flush=True)
    return endpoint


def _build_colab_client() -> tuple[_ColabClient, _ColabClientModule]:
    """Build a google-colab-cli API client reusing the CLI's own stored OAuth credentials."""
    try:
        auth = cast(_ColabAuthModule, import_module("colab_cli.auth"))
        module = cast(_ColabClientModule, import_module("colab_cli.client"))
    except ImportError as exc:
        raise ColabCliError(
            "Stopping a session by endpoint requires the cloud extra. "
            "Run `uv run --extra cloud comfy-cloud down` or stop the session in the Colab web UI."
        ) from exc
    config_path = pathlib.Path.home() / ".colab-cli-oauth-config.json"
    return module.Client(module.Prod(), auth.get_credentials(str(config_path))), module


def unassign_endpoint(endpoint: str) -> None:
    """Terminate a Colab assignment server-side by endpoint."""
    client, module = _build_colab_client()
    try:
        client.unassign(endpoint)
        return
    except Exception as exc:
        if "Length Required" not in str(exc):
            raise ColabCliError(f"Failed to unassign endpoint {endpoint}: {exc}") from exc

    # Some proxies reject empty-body POSTs with HTTP 411; repeat with an explicit empty JSON body.
    try:
        url = urljoin(client.colab_domain, f"{module.TUN_ENDPOINT}/unassign/{endpoint}")
        issue_request = cast(_ColabIssueRequest, attrgetter("_issue_request")(client))
        response = issue_request(url, schema=module.GetUnassignRequest)
        token = getattr(response, "token", None)
        if not isinstance(token, str):
            raise ColabCliError("Colab did not return an unassign token.")
        headers = {module.COLAB_XSRF_TOKEN_HEADER["key"]: token}
        issue_request(url, method="POST", headers=headers, data=b"{}")
    except Exception as exc:
        raise ColabCliError(f"Failed to unassign endpoint {endpoint}: {exc}") from exc


InteractivePromptHandler = Callable[[str, str | None], str]
_PROMPT_HANDLER_LOCAL = threading.local()
_URL_RE = re.compile(r"https://[^\s\"'<>]+")


def set_interactive_prompt_handler(handler: InteractivePromptHandler | None) -> InteractivePromptHandler | None:
    prev = cast(InteractivePromptHandler | None, getattr(_PROMPT_HANDLER_LOCAL, "handler", None))
    _PROMPT_HANDLER_LOCAL.handler = handler
    return prev


def get_interactive_prompt_handler() -> InteractivePromptHandler | None:
    return cast(InteractivePromptHandler | None, getattr(_PROMPT_HANDLER_LOCAL, "handler", None))


def run_drivemount_interactive(
    exe: str,
    session: str,
    handler: InteractivePromptHandler,
    *,
    env: dict[str, str] | None = None,
) -> int:
    """Run `colab drivemount` streaming output and forwarding interactive confirmation replies."""
    import sys

    proc = subprocess.Popen(
        [exe, "drivemount", "-s", session],
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
        **child_session(),
    )
    if proc.stdout is None or proc.stdin is None:
        stop_child(proc)
        raise ColabCliError("Failed to open pipes for interactive drivemount.")

    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    tail = ""
    last_url: str | None = None
    fd = proc.stdout.fileno()
    try:
        while True:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            text = decoder.decode(chunk, final=False)
            if text:
                sys.stdout.write(text)
                sys.stdout.flush()
                tail = (tail + text)[-4096:]
                urls = _URL_RE.findall(tail)
                if urls:
                    last_url = urls[-1]
                if "Press Enter" in tail:
                    tail = ""
                    reply = handler("Google Drive access confirmation needed.", last_url)
                    payload = (reply.rstrip("\r\n") + "\n").encode("utf-8")
                    proc.stdin.write(payload)
                    proc.stdin.flush()
        rem = decoder.decode(b"", final=True)
        if rem:
            sys.stdout.write(rem)
            sys.stdout.flush()
        return proc.wait(timeout=30.0)
    except Exception:
        stop_child(proc)
        raise


_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_KERNEL_GONE = frozenset({"dead", "restarting"})


def _as_dict(value: object) -> dict[object, object]:
    return cast(dict[object, object], value) if isinstance(value, dict) else {}


def _resolve_session(session_name: str) -> _ColabSessionRecord:
    try:
        state = cast(_ColabRuntimeState, import_module("colab_cli.common").state)
    except ImportError as exc:
        raise ColabCliError("Active Colab kernel operations require the cloud extra.") from exc
    record = state.get_session(session_name, ignore_missing_session=True)
    if record is None:
        raise ColabCliError(f"Colab session '{session_name}' is not active or tracked.")
    return record


def _kernel_api_request(
    record: _ColabSessionRecord, path: str, *, method: str = "GET", allow_404: bool = False
) -> bytes:
    url = f"{record.url.rstrip('/')}{path}?colab-runtime-proxy-token={quote(record.token, safe='')}"
    headers = {
        "Accept": "application/json",
        "X-Colab-Client-Agent": "colab-cli",
        "X-Colab-Runtime-Proxy-Token": record.token,
    }
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method, headers=headers), timeout=15.0) as resp:
            return cast(bytes, resp.read())
    except urllib.error.HTTPError as exc:
        if allow_404 and exc.code == 404:
            return b""
        raise ColabCliError(f"Colab kernel API {method} {path} failed (HTTP {exc.code}): {exc.reason}") from exc
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise ColabCliError(f"Colab kernel API {method} {path} failed: {exc}") from exc


def list_kernels(session_name: str) -> list[dict[str, object]]:
    """Return active Jupyter kernels on the remote Colab runtime."""
    raw = _kernel_api_request(_resolve_session(session_name), "/api/kernels")
    try:
        parsed: object = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ColabCliError(f"Invalid /api/kernels response for '{session_name}': {exc}") from exc
    if not isinstance(parsed, list):
        raise ColabCliError(f"Unexpected /api/kernels payload for '{session_name}'.")
    items = cast(list[object], parsed)
    return [{str(k): v for k, v in table.items()} for x in items for table in (_as_dict(x),) if isinstance(x, dict)]


def delete_kernel(session_name: str, kernel_id: str) -> None:
    """Shut down a remote Jupyter kernel, ignoring missing kernels."""
    cleaned = kernel_id.strip()
    if cleaned:
        path = f"/api/kernels/{quote(cleaned, safe='')}"
        _kernel_api_request(_resolve_session(session_name), path, method="DELETE", allow_404=True)


def start_background_kernel_job(
    session_name: str,
    code: str,
    *,
    ready_marker: str,
    env: dict[str, str] | None = None,
    ready_timeout_s: float = 30.0,
) -> tuple[str, str]:
    """Start code on a dedicated Colab Jupyter kernel and detach without shutting it down."""
    record = _resolve_session(session_name)
    try:
        runtime_cls = cast(Callable[..., _ColabRuntimeObj], import_module("colab_cli.runtime").ColabRuntime)
    except (ImportError, AttributeError) as exc:
        raise ColabCliError("Active Colab kernel execution requires the cloud extra.") from exc

    prelude = ""
    if env:
        bad_key = next((k for k in env if not _ENV_KEY_RE.fullmatch(k)), None)
        if bad_key is not None:
            raise ColabCliError(f"Invalid environment variable name: {bad_key!r}")
        prelude = "import os\n" + "".join(f"os.environ[{k!r}] = {v!r}\n" for k, v in env.items())

    runtime = runtime_cls(record.url, record.token, kernel_id=None, session_id=None)
    started_ok = False
    try:
        ws = cast(_KernelWsClient, attrgetter("_manager.client")(runtime.kernel_client))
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
            hdr, content = _as_dict(msg.get("header")), _as_dict(msg.get("content"))
            msg_type = hdr.get("msg_type")
            if msg_type == "status" and content.get("execution_state") in _KERNEL_GONE:
                raise ColabCliError(f"Kernel {content.get('execution_state')} before '{ready_marker}'.")
            if _as_dict(msg.get("parent_header")).get("msg_id") != msg_id:
                continue
            if msg_type == "stream" and isinstance(content.get("text"), str):
                chunks.append(cast(str, content["text"]))
                joined = "".join(chunks)
                if ready_marker in joined:
                    started_ok = True
                    return kernel_id, joined
            elif msg_type == "error":
                tb = content.get("traceback")
                err = f"{content.get('ename', 'Error')}: {content.get('evalue', '')}"
                detail = "".join(str(x) for x in cast(list[object], tb)) if isinstance(tb, list) else err
                raise ColabCliError(f"Background kernel launch failed:\n{detail.strip()}")
            elif msg_type == "status" and content.get("execution_state") == "idle":
                raise ColabCliError(f"Background kernel exited before '{ready_marker}':\n{''.join(chunks).strip()}")
    finally:
        runtime.stop(shutdown_kernel=not started_ok)

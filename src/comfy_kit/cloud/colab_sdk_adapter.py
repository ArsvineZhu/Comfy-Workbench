"""Lazy integration adapter over `google-colab-cli` internals."""

from __future__ import annotations

import codecs
import os
import pathlib
import re
import subprocess
import threading
from collections.abc import Callable
from datetime import datetime
from importlib import import_module
from operator import attrgetter
from typing import Protocol, cast
from urllib.parse import urljoin

from comfy_kit.host_tools import child_session, stop_child


class ColabCliError(RuntimeError):
    """Raised when a `colab` CLI or SDK operation fails unexpectedly."""


class _ColabClient(Protocol):
    colab_domain: str

    def unassign(self, endpoint: str) -> object: ...


class _ColabSessionRecord(Protocol):
    name: str
    endpoint: str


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


class _ColabStateModule(Protocol):
    def SessionState(
        self,
        *,
        name: str,
        endpoint: str,
        token: str,
        url: str,
        token_expires_at: datetime,
        variant: str,
        accelerator: str,
        machine_shape: str,
    ) -> _ColabSessionRecord: ...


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

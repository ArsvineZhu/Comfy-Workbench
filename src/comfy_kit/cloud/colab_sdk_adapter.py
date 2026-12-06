"""Lazy integration adapter over `google-colab-cli` internals."""

from __future__ import annotations

import codecs
import contextlib
import json
import os
import pathlib
import re
import subprocess
import sys
import threading
from collections.abc import Callable
from datetime import datetime
from importlib import import_module, resources
from operator import attrgetter
from typing import Any, Protocol, cast
from urllib.parse import urljoin

from comfy_kit.host_tools import child_session, stop_child


class ColabCliError(RuntimeError):
    """Raised when a `colab` CLI or SDK operation fails unexpectedly."""


class _ColabClient(Protocol):
    colab_domain: str

    def unassign(self, endpoint: str) -> object: ...


class ColabSessionRecord(Protocol):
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
    def get(self, name: str) -> ColabSessionRecord | None: ...
    def add(self, state: ColabSessionRecord) -> None: ...


class _ColabRuntimeState(Protocol):
    @property
    def store(self) -> _ColabSessionStore: ...
    def sync_sessions(self) -> tuple[dict[str, ColabSessionRecord], list[_ColabAssignment]]: ...
    def get_session(self, name: str, ignore_missing_session: bool = False) -> ColabSessionRecord | None: ...


class _ColabRuntimeObj(Protocol):
    kernel_id: str | None

    @property
    def kernel_client(self) -> object: ...
    def stop(self, shutdown_kernel: bool = False) -> None: ...


class _ColabStateModule(Protocol):
    SessionState: Callable[..., ColabSessionRecord]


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
    PUBLIC_SCOPES: object
    REMOTE_REDIRECT_URI: str
    LEGACY_TOKEN_PATH: str | pathlib.Path

    def get_credentials(self, config_path: str) -> object: ...
    def clear_oauth_token(self) -> bool: ...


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


def _auth_module() -> _ColabAuthModule:
    return cast(_ColabAuthModule, import_module("colab_cli.auth"))


def _load_oauth_client_config() -> dict[str, Any]:
    explicit = pathlib.Path.home() / ".colab-cli-oauth-config.json"
    if explicit.is_file():
        loaded: object = json.loads(explicit.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            return cast(dict[str, Any], loaded)
    config_res = resources.files("colab_cli").joinpath("oauth_config.json")
    if config_res.is_file():
        loaded_res: object = json.loads(config_res.read_text(encoding="utf-8"))
        if isinstance(loaded_res, dict):
            return cast(dict[str, Any], loaded_res)
    raise FileNotFoundError("Google Colab OAuth client config not found.")


def get_oauth_status() -> dict[str, Any]:
    try:
        auth = _auth_module()
    except ImportError:
        return {"authenticated": False, "source": "unavailable", "detail": "google-colab-cli is not installed."}
    try:
        token_raw = cast(Callable[[], str | None], attrgetter("_get_token_from_keyring")(auth))()
    except Exception as exc:  # noqa: BLE001 - OS keyring backend raises backend-specific errors
        return {"authenticated": False, "source": "keyring_error", "detail": str(exc)}
    if token_raw:
        with contextlib.suppress(ValueError):
            data: object = json.loads(token_raw)
            if isinstance(data, dict):
                mapping = cast(dict[str, Any], data)
                if mapping.get("refresh_token") or mapping.get("token"):
                    return {"authenticated": True, "source": "keyring", "detail": ""}
    if pathlib.Path(str(auth.LEGACY_TOKEN_PATH)).is_file():
        return {"authenticated": True, "source": "legacy_file", "detail": ""}
    return {"authenticated": False, "source": "none", "detail": ""}


def start_oauth_flow() -> tuple[Any, str]:
    auth = _auth_module()
    oauthlib_flow = import_module("google_auth_oauthlib.flow")
    flow = oauthlib_flow.InstalledAppFlow.from_client_config(_load_oauth_client_config(), auth.PUBLIC_SCOPES)
    flow.redirect_uri = auth.REMOTE_REDIRECT_URI
    auth_url, _ = flow.authorization_url(prompt="consent", token_usage="remote")  # noqa: S106 - OAuth parameter
    return flow, str(auth_url)


def complete_oauth_flow(flow: Any, code: str) -> None:
    auth = _auth_module()
    flow.fetch_token(code=code)
    cast(Callable[[str], None], attrgetter("_save_token_to_keyring")(auth))(str(flow.credentials.to_json()))
    cast(Callable[[], None], attrgetter("_remove_legacy_token")(auth))()


def clear_oauth_state() -> None:
    auth = _auth_module()
    with contextlib.suppress(Exception):
        auth.clear_oauth_token()
    cfg_sessions = pathlib.Path.home() / ".config" / "colab-cli" / "sessions.json"
    if cfg_sessions.is_file():
        cfg_sessions.unlink(missing_ok=True)


def _build_colab_client() -> tuple[_ColabClient, _ColabClientModule]:
    try:
        auth = _auth_module()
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


def resolve_session(session_name: str) -> ColabSessionRecord:
    try:
        state = cast(_ColabRuntimeState, import_module("colab_cli.common").state)
    except ImportError as exc:
        raise ColabCliError("Active Colab kernel operations require the cloud extra.") from exc
    record = state.get_session(session_name, ignore_missing_session=True)
    if record is None:
        raise ColabCliError(f"Colab session '{session_name}' is not active or tracked.")
    return record


def find_tracked_session_name(names: tuple[str, ...]) -> str | None:
    """Look up known session names in the local store without contacting Colab."""
    try:
        state = cast(_ColabRuntimeState, import_module("colab_cli.common").state)
    except ImportError:
        return None
    store = state.store
    return next((name for name in names if store.get(name) is not None), None)


def create_remote_runtime(session_name: str) -> _ColabRuntimeObj:
    record = resolve_session(session_name)
    try:
        runtime_cls = cast(Callable[..., _ColabRuntimeObj], import_module("colab_cli.runtime").ColabRuntime)
    except (ImportError, AttributeError) as exc:
        raise ColabCliError("Active Colab kernel execution requires the cloud extra.") from exc
    return runtime_cls(record.url, record.token, kernel_id=None, session_id=None)


if __name__ == "__main__":
    # The portable Windows launcher invokes the installed CLI using its bundled Python.
    cli_main = cast(Callable[[], int | None], import_module("colab_cli.cli").main)
    raise SystemExit(cli_main())

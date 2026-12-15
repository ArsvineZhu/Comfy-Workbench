from __future__ import annotations

import codecs
import contextlib
import importlib.util
import json
import os
import pathlib
import re
import subprocess
import sys
import threading
from collections.abc import Callable
from importlib import import_module, resources
from operator import attrgetter
from typing import IO, Any, Protocol, cast
from urllib.parse import urljoin

from workbench_worker.process_utils import child_session, stop_child
from workbench_worker.rpc import WorkerErrorCode


class ColabCliError(RuntimeError):
    error_code: WorkerErrorCode = "INTERNAL"

    def __init__(self, message: str, *, error_code: WorkerErrorCode | None = None) -> None:
        super().__init__(message)
        if error_code is not None:
            self.error_code = error_code


class _ColabClient(Protocol):
    colab_domain: str

    def unassign(self, endpoint: str) -> object: ...


class ColabSessionRecord(Protocol):
    name: str
    endpoint: str
    url: str
    token: str


class _ColabRuntimeState(Protocol):
    def get_session(self, name: str, ignore_missing_session: bool = False) -> ColabSessionRecord | None: ...


class _ColabRuntimeObj(Protocol):
    kernel_id: str | None

    @property
    def kernel_client(self) -> object: ...
    def stop(self, shutdown_kernel: bool = False) -> None: ...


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


InteractivePromptHandler = Callable[[str, str | None], str]
_URL_RE = re.compile(r"https://[^\s\"'<>]+")


def _auth_module() -> _ColabAuthModule:
    return cast(_ColabAuthModule, import_module("colab_cli.auth"))


def _load_oauth_client_config() -> dict[str, Any]:
    cands = (
        pathlib.Path.home() / ".colab-cli-oauth-config.json",
        resources.files("colab_cli").joinpath("oauth_config.json"),
    )
    for src in cands:
        if src.is_file() and isinstance(loaded := json.loads(src.read_text(encoding="utf-8")), dict):
            return cast(dict[str, Any], loaded)
    raise FileNotFoundError("Google Colab OAuth client config not found.")


def get_oauth_status() -> dict[str, object]:
    try:
        auth = _auth_module()
    except ImportError:
        return {"authenticated": False, "error": "google-colab-cli is not installed."}
    try:
        token_raw = cast(Callable[[], str | None], attrgetter("_get_token_from_keyring")(auth))()
    except Exception as exc:  # noqa: BLE001
        return {"authenticated": False, "error": str(exc)}
    if token_raw:
        with contextlib.suppress(ValueError):
            if isinstance(data := json.loads(token_raw), dict):
                m = cast(dict[str, object], data)
                if m.get("refresh_token") or m.get("token"):
                    acc = m.get("account")
                    extra = {"account": acc} if isinstance(acc, str) and acc else {}
                    return {"authenticated": True, "credentialsPath": "keyring", **extra}
    if (legacy_path := pathlib.Path(str(auth.LEGACY_TOKEN_PATH))).is_file():
        return {"authenticated": True, "credentialsPath": str(legacy_path)}
    return {"authenticated": False}


def start_oauth_flow() -> tuple[Any, str]:
    auth = _auth_module()
    oauthlib = import_module("google_auth_oauthlib.flow")
    flow = oauthlib.InstalledAppFlow.from_client_config(_load_oauth_client_config(), auth.PUBLIC_SCOPES)
    flow.redirect_uri = auth.REMOTE_REDIRECT_URI
    auth_url, _ = flow.authorization_url(prompt="consent", token_usage="remote")  # noqa: S106
    return flow, str(auth_url)


def complete_oauth_flow(flow: Any, code: str) -> None:
    auth = _auth_module()
    flow.fetch_token(code=code)
    cast(Callable[[str], None], attrgetter("_save_token_to_keyring")(auth))(str(flow.credentials.to_json()))
    cast(Callable[[], None], attrgetter("_remove_legacy_token")(auth))()


def clear_oauth_state() -> None:
    with contextlib.suppress(Exception):
        _auth_module().clear_oauth_token()
    (pathlib.Path.home() / ".config/colab-cli/sessions.json").unlink(missing_ok=True)


def unassign_endpoint(endpoint: str) -> None:
    try:
        auth = _auth_module()
        mod = cast(_ColabClientModule, import_module("colab_cli.client"))
    except ImportError as exc:
        raise ColabCliError("Stopping a session by endpoint requires the colab extra (`google-colab-cli`).") from exc
    client = mod.Client(mod.Prod(), auth.get_credentials(str(pathlib.Path.home() / ".colab-cli-oauth-config.json")))
    try:
        client.unassign(endpoint)
        return
    except Exception as exc:
        if "Length Required" not in str(exc):
            raise ColabCliError(f"Failed to unassign endpoint {endpoint}: {exc}") from exc
    try:
        url = urljoin(client.colab_domain, f"{mod.TUN_ENDPOINT}/unassign/{endpoint}")
        issue = cast(_ColabIssueRequest, attrgetter("_issue_request")(client))
        if not isinstance(tok := getattr(issue(url, schema=mod.GetUnassignRequest), "token", None), str):
            raise ColabCliError("Colab did not return an unassign token.")
        issue(url, method="POST", headers={mod.COLAB_XSRF_TOKEN_HEADER["key"]: tok}, data=b"{}")
    except Exception as exc:
        raise ColabCliError(f"Failed to unassign endpoint {endpoint}: {exc}") from exc


def _cancelled_error(message: str) -> ColabCliError:
    err = ColabCliError(message)
    err.error_code = "CANCELLED"
    return err


def _raise_if_cancelled(cancel_event: threading.Event | None, proc: subprocess.Popen[bytes] | None = None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        if proc is not None:
            stop_child(proc)
        raise _cancelled_error("Interactive drivemount cancelled.")


def _start_cancel_watcher(proc: subprocess.Popen[bytes], cancel_event: threading.Event | None) -> threading.Event:
    done_ev = threading.Event()
    if cancel_event is not None:

        def _watch(src: threading.Event = cancel_event, done: threading.Event = done_ev) -> None:
            while not done.is_set():
                if src.is_set():
                    stop_child(proc)
                    return
                done.wait(0.05)

        threading.Thread(target=_watch, name="drivemount-cancel", daemon=True).start()
    return done_ev


def _process_drivemount_output(
    text: str,
    tail: str,
    last_url: str | None,
    *,
    stdin: IO[bytes],
    handler: InteractivePromptHandler,
    on_output: Callable[[str], None] | None,
) -> tuple[str, str | None]:
    if on_output is not None:
        on_output(text)
    tail = (tail + text)[-4096:]
    if urls := _URL_RE.findall(tail):
        last_url = urls[-1]
    if "Press Enter" in tail:
        tail = ""
        reply = handler("Google Drive access confirmation needed.", last_url)
        stdin.write((reply.rstrip("\r\n") + "\n").encode("utf-8"))
        stdin.flush()
    return tail, last_url


def run_drivemount_interactive(
    exe: str | list[str],
    session: str,
    handler: InteractivePromptHandler,
    *,
    env: dict[str, str] | None = None,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> int:
    _raise_if_cancelled(cancel_event)
    prefix = [exe] if isinstance(exe, str) else list(exe)
    if (
        len(prefix) == 1
        and (prefix[0].lower().endswith((".cmd", ".bat")) or prefix[0] == "colab")
        and importlib.util.find_spec("colab_cli") is not None
    ):
        prefix = [sys.executable, "-u", "-c", "import sys; from colab_cli.cli import main; sys.exit(main())"]
    proc = subprocess.Popen(
        [*prefix, "drivemount", "-s", session],
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
        **child_session(hide_window=True),
    )
    if proc.stdout is None or proc.stdin is None:
        stop_child(proc)
        raise ColabCliError("Failed to open pipes for interactive drivemount.")
    stdin = proc.stdin
    stdout = proc.stdout
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    tail = ""
    last_url = cast("str | None", None)
    fd = stdout.fileno()
    done_ev = _start_cancel_watcher(proc, cancel_event)
    try:
        while True:
            _raise_if_cancelled(cancel_event, proc)
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                _raise_if_cancelled(cancel_event)
                raise
            if not chunk:
                _raise_if_cancelled(cancel_event)
                break
            if text := decoder.decode(chunk, final=False):
                tail, last_url = _process_drivemount_output(
                    text, tail, last_url, stdin=stdin, handler=handler, on_output=on_output
                )
        if (rem := decoder.decode(b"", final=True)) and on_output is not None:
            on_output(rem)
        return proc.wait(timeout=30.0)
    except Exception:
        stop_child(proc)
        raise
    finally:
        done_ev.set()
        for pipe in (stdin, stdout):
            with contextlib.suppress(OSError):
                pipe.close()


def resolve_session(session_name: str) -> ColabSessionRecord:
    try:
        state = cast(_ColabRuntimeState, import_module("colab_cli.common").state)
    except ImportError as exc:
        raise ColabCliError("Active Colab kernel operations require the colab extra.") from exc
    if (rec := state.get_session(session_name, ignore_missing_session=True)) is None:
        raise ColabCliError(f"Colab session '{session_name}' is not active or tracked.")
    return rec


def create_remote_runtime(session_name: str) -> _ColabRuntimeObj:
    rec = resolve_session(session_name)
    try:
        rt_cls = cast(Callable[..., _ColabRuntimeObj], import_module("colab_cli.runtime").ColabRuntime)
    except (ImportError, AttributeError) as exc:
        raise ColabCliError("Active Colab kernel execution requires the colab extra.") from exc
    return rt_cls(rec.url, rec.token, kernel_id=None, session_id=None)

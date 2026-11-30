"""Subprocess wrapper and self-healing helpers for `google-colab-cli` (`colab`)."""

from __future__ import annotations

import contextlib
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from importlib import import_module
from operator import attrgetter
from typing import Protocol, cast
from urllib.parse import urljoin

from comfy_kit.host_tools import child_session, find_tool, stop_child


class ColabCliError(RuntimeError):
    """Raised when a `colab` CLI operation fails unexpectedly."""


class GpuUnavailableError(ColabCliError):
    """Raised when Colab rejects GPU provisioning with 503 Service Unavailable."""


class TooManySessionsError(ColabCliError):
    """Raised when Colab rejects provisioning because max active sessions are in use."""


UNTRACKED_SESSION_NAME = "?"


@dataclass(frozen=True)
class SessionInfo:
    name: str
    endpoint: str
    hardware: str
    shape: str
    variant: str

    @property
    def is_tracked(self) -> bool:
        """Whether this assignment has a name in the local Colab CLI store."""
        return self.name != UNTRACKED_SESSION_NAME


@dataclass(frozen=True)
class UsageInfo:
    balance: float
    rate_hourly: float
    active_assignments: int


_SESSION_RE = re.compile(
    r"^\[(?P<name>[^\]]+)\]\s+(?P<endpoint>\S+)\s+\|\s+Hardware:\s+(?P<hardware>[^|]+)\|\s+"
    r"Shape:\s+(?P<shape>[^|]+)\|\s+Variant:\s+(?P<variant>.+)$"
)
_BALANCE_RE = re.compile(r"Current balance:\s*([0-9]+(?:\.[0-9]+)?)\s*compute units")
_RATE_RE = re.compile(r"Usage rate:\s*([0-9]+(?:\.[0-9]+)?)/hr")
_ASSIGN_RE = re.compile(r"Active assignments:\s*(\d+)")

_TRANSIENT_MARKERS: tuple[str, ...] = (
    "RuntimeError: Connection was lost.",
    "SSLError",
    "SSLEOFError",
    "UNEXPECTED_EOF_WHILE_READING",
    "ReadTimeout",
    "ConnectTimeout",
    "Read timed out",
    "ConnectionError",
    "RemoteDisconnected",
    "ConnectionResetError",
    "ProtocolError",
    "ChunkedEncodingError",
    "ProxyError",
)


def is_transient_transport_error(output: str) -> bool:
    """Return True when CLI output indicates a retryable network, SSL, or socket glitch."""
    return any(marker in output for marker in _TRANSIENT_MARKERS)


def find_colab_exe() -> str:
    found = find_tool("colab")
    if found:
        return found
    raise ColabCliError("Install google-colab-cli with uv tool install google-colab-cli or add colab to PATH.")


def _base_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PYTHONUTF8", "1")
    if extra:
        env.update(extra)
    return env


def _run_capture(
    args: list[str],
    extra_env: dict[str, str] | None = None,
    *,
    retries: int = 0,
    timeout: float | None = None,
) -> subprocess.CompletedProcess[str]:
    exe = find_colab_exe()
    total_attempts = max(1, retries + 1)
    for attempt in range(total_attempts):
        try:
            res = subprocess.run(
                [exe, *args],
                env=_base_env(extra_env),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired:
            if attempt + 1 >= total_attempts:
                return subprocess.CompletedProcess([exe, *args], 124, "", f"ReadTimeout: timed out after {timeout}s")
            time.sleep(min(2.0 * (attempt + 1), 6.0))
            continue
        if res.returncode == 0 or attempt + 1 >= total_attempts:
            return res
        combined = (res.stdout or "") + "\n" + (res.stderr or "")
        if not is_transient_transport_error(combined):
            return res
        time.sleep(min(2.0 * (attempt + 1), 6.0))
    return subprocess.CompletedProcess([exe, *args], 1, "", "")


def parse_sessions(output: str) -> list[SessionInfo]:
    sessions: list[SessionInfo] = []
    for raw_line in output.splitlines():
        line = raw_line.strip()
        m = _SESSION_RE.match(line)
        if m:
            sessions.append(
                SessionInfo(
                    name=m.group("name").strip(),
                    endpoint=m.group("endpoint").strip(),
                    hardware=m.group("hardware").strip(),
                    shape=m.group("shape").strip(),
                    variant=m.group("variant").strip(),
                )
            )
    return sessions


def parse_usage(output: str) -> UsageInfo:
    b = _BALANCE_RE.search(output)
    r = _RATE_RE.search(output)
    a = _ASSIGN_RE.search(output)
    if not (b and r and a):
        raise ColabCliError(f"Unexpected `colab usage` output:\n{output}")
    return UsageInfo(
        balance=float(b.group(1)),
        rate_hourly=float(r.group(1)),
        active_assignments=int(a.group(1)),
    )


def list_sessions() -> list[SessionInfo]:
    res = _run_capture(["sessions"], retries=2)
    combined = (res.stdout or "") + "\n" + (res.stderr or "")
    if res.returncode != 0:
        raise ColabCliError(f"`colab sessions` failed (exit {res.returncode}): {combined.strip()}")
    return parse_sessions(combined)


def get_usage() -> UsageInfo:
    res = _run_capture(["usage"], retries=2)
    combined = (res.stdout or "") + "\n" + (res.stderr or "")
    if res.returncode != 0:
        raise ColabCliError(f"`colab usage` failed (exit {res.returncode}): {combined.strip()}")
    return parse_usage(combined)


def get_session_status(name: str) -> str:
    res = _run_capture(["status", "-s", name], retries=2)
    return ((res.stdout or "") + "\n" + (res.stderr or "")).strip()


def create_session(name: str, gpu: str | None = None, retries: int | None = None) -> None:
    args = ["new", "-s", name]
    if gpu and gpu.upper() != "CPU":
        args.extend(["--gpu", gpu.upper()])
    extra = {"COLAB_CLI_ASSIGN_RETRIES": str(retries)} if retries is not None else None
    res = _run_capture(args, extra_env=extra)
    combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
    if res.returncode == 0:
        return
    if "Service Unavailable" in combined or "503" in combined:
        raise GpuUnavailableError(f"GPU {gpu or 'CPU'} currently unavailable (503 Service Unavailable).")
    if "TooManyAssignments" in combined or "412" in combined:
        raise TooManySessionsError("Colab active assignment limit reached (HTTP 412).")
    raise ColabCliError(f"`colab {' '.join(args)}` failed (exit {res.returncode}):\n{combined}")


def stop_session(name: str) -> None:
    res = _run_capture(["stop", "-s", name], retries=2)
    if res.returncode != 0:
        combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        raise ColabCliError(f"`colab stop -s {name}` failed (exit {res.returncode}):\n{combined}")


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


def track_session(session: SessionInfo) -> str:
    """Make a running Colab assignment available to the local SSH proxy."""
    if session.is_tracked:
        return session.name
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
        if record.endpoint == session.endpoint:
            return record.name
    assignment = next((entry for entry in assignments if entry.endpoint == session.endpoint), None)
    if assignment is None:
        raise ColabCliError(f"Colab runtime '{session.endpoint}' is no longer active.")

    # The endpoint is unique across active assignments and does not reserve a Kit session name.
    name = session.endpoint
    existing = state.store.get(name)
    if existing is not None:
        if existing.endpoint == session.endpoint:
            return existing.name
        raise ColabCliError(f"Colab session name '{name}' is already in use.")
    proxy = assignment.runtime_proxy_info
    state.store.add(
        records.SessionState(
            name=name,
            endpoint=assignment.endpoint,
            token=proxy.token,
            url=proxy.url,
            token_expires_at=proxy.expires_at(),
            variant=session.variant,
            accelerator=session.hardware,
            machine_shape=session.shape.upper(),
        )
    )
    print(f"[comfy-cloud] Registered existing Colab runtime as '{name}'.", flush=True)
    return name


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


def _build_colab_client() -> tuple[_ColabClient, _ColabClientModule]:
    """Build a google-colab-cli API client reusing the CLI's own stored OAuth credentials.

    The import is lazy and local: comfy-kit treats `colab` as an external tool, so a
    missing/incompatible Python package must degrade to a clear error, not an import crash.
    """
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
    """Terminate a Colab assignment server-side by endpoint.

    This is the backend operation `colab stop` performs for sessions it tracks
    locally; calling it directly also works for sessions created elsewhere
    (web UI, another machine) that the local CLI cannot resolve by name.
    """
    client, module = _build_colab_client()
    try:
        client.unassign(endpoint)
        return
    except Exception as exc:
        if "Length Required" not in str(exc):
            raise ColabCliError(f"Failed to unassign endpoint {endpoint}: {exc}") from exc

    # Some proxies mangle empty-body POSTs and the backend answers HTTP 411
    # "Length Required". Repeat the same two-step unassign with an explicit body.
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


def wait_until_gone(endpoint: str, *, timeout_s: float = 45.0, poll_s: float = 3.0) -> bool:
    """Poll the assignment list until `endpoint` disappears (or the deadline passes)."""
    deadline = time.monotonic() + timeout_s
    while True:
        if all(s.endpoint != endpoint for s in list_sessions()):
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(poll_s)


def stop_session_info(session: SessionInfo, *, verify_timeout_s: float = 45.0) -> None:
    """Stop a session and verify it is actually gone before returning.

    `colab stop` exits 0 even when it cannot find the session locally, so its exit
    code is never trusted here: tracked sessions are stopped by name first and the
    result is verified against the server-side assignment list; anything still
    present afterwards (and every untracked session) is unassigned by endpoint.
    Raises ColabCliError if the session is still active at the end.
    """
    if session.is_tracked:
        # Verify the server-side state even if the local stop command fails.
        with contextlib.suppress(ColabCliError):
            stop_session(session.name)
        if wait_until_gone(session.endpoint, timeout_s=10.0):
            return
    unassign_endpoint(session.endpoint)
    if not wait_until_gone(session.endpoint, timeout_s=verify_timeout_s):
        raise ColabCliError(f"Session '{session.name}' ({session.endpoint}) is still active after stop attempts.")


def restart_kernel(name: str) -> None:
    """Restart a Colab session's Jupyter kernel cleanly with a bounded timeout."""
    res = _run_capture(["restart-kernel", "-s", name], retries=1, timeout=30.0)
    if res.returncode != 0:
        combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        raise ColabCliError(f"`colab restart-kernel -s {name}` failed (exit {res.returncode}):\n{combined}")


def upload_file(name: str, local_path: pathlib.Path, remote_path: str, *, max_retries: int = 2) -> None:
    """Upload a local file to a Colab session via `colab upload` with transient transport retries."""
    res = _run_capture(["upload", "-s", name, str(local_path), remote_path], retries=max_retries)
    if res.returncode != 0:
        combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        raise ColabCliError(f"`colab upload -s {name} -> {remote_path}` failed (exit {res.returncode}):\n{combined}")


def check_drive_mounted(name: str, drive_root: str) -> bool:
    probe = (
        "import os, sys\n"
        f"ok = os.path.isdir({drive_root!r})\n"
        "print('DRIVE_MOUNTED_OK' if ok else 'DRIVE_MOUNTED_NO')\n"
        "if not ok: sys.exit(2)\n"
    )
    rc, out = exec_script(name, probe, timeout=30, max_retries=0, stream=False)
    return rc == 0 and "DRIVE_MOUNTED_OK" in out


def mount_drive(name: str, drive_root: str) -> None:
    """Mount Google Drive interactively and auto-heal Colab's 120s DriveFS timeout pitfall."""
    exe = find_colab_exe()
    for attempt in range(2):
        res = subprocess.run([exe, "drivemount", "-s", name], env=_base_env(), check=False)
        if check_drive_mounted(name, drive_root):
            return
        if attempt == 0:
            print(
                "[comfy-cloud] Drive mount check failed after authorization (often caused by 120s DriveFS timeout); "
                "retrying drivemount once...",
                flush=True,
            )
            time.sleep(1.0)
        else:
            raise ColabCliError(
                f"Google Drive still not visible at {drive_root} on session '{name}' "
                f"(last drivemount exit={res.returncode})."
            )


def _stream_process(
    cmd: list[str],
    extra_env: dict[str, str] | None = None,
    *,
    stream: bool = True,
) -> tuple[int, str]:
    proc = subprocess.Popen(
        cmd,
        env=_base_env(extra_env),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        **child_session(),
    )
    if proc.stdout is None:
        raise ColabCliError("Missing stdout pipe when streaming colab CLI process.")
    lines: list[str] = []
    ws_aborted = False
    try:
        for line in proc.stdout:
            lines.append(line)
            if stream:
                sys.stdout.write(line)
                sys.stdout.flush()
            if "RuntimeError: Connection was lost." in line:
                ws_aborted = True
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    stop_child(proc)
                break
    except KeyboardInterrupt:
        stop_child(proc)
        raise
    try:
        rc = proc.wait(timeout=5.0)
    except subprocess.TimeoutExpired:
        stop_child(proc)
        rc = 1
    return (rc if (rc != 0 or not ws_aborted) else 1), "".join(lines)


def exec_script(
    name: str,
    script_text: str,
    *,
    timeout: float = 0,
    env: dict[str, str] | None = None,
    max_retries: int = 2,
    stream: bool = True,
) -> tuple[int, str]:
    exe = find_colab_exe()
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".py", prefix="comfy_cloud_", delete=False, encoding="utf-8"
        ) as tf:
            tf.write(script_text)
            tmp_path = tf.name

        args = [exe, "exec", "-s", name, "--timeout", str(timeout)]
        if env:
            for k, v in env.items():
                args.extend(["--env", f"{k}={v}"])
        args.extend(["-f", tmp_path])

        for attempt in range(max_retries + 1):
            rc, out = _stream_process(args, stream=stream)

            ws_lost = "RuntimeError: Connection was lost." in out
            if rc == 0 and not ws_lost:
                return 0, out
            if (ws_lost or is_transient_transport_error(out)) and attempt < max_retries:
                delay = min(2.0 * (attempt + 1), 6.0)
                reason = "WebSocket connection lost" if ws_lost else "Transient transport error"
                print(
                    f"[comfy-cloud] {reason} during colab exec; retrying in {delay:.0f}s "
                    f"(attempt {attempt + 1}/{max_retries + 1})...",
                    file=sys.stderr,
                    flush=True,
                )
                if ws_lost:
                    try:
                        status_txt = get_session_status(name)
                        if status_txt:
                            print(f"[comfy-cloud] Status: {status_txt.splitlines()[0]}", file=sys.stderr, flush=True)
                        restart_kernel(name)
                    except (ColabCliError, OSError):
                        pass
                time.sleep(delay)
                continue
            return (rc if rc != 0 else 1), out
    finally:
        if tmp_path and os.path.exists(tmp_path):
            with contextlib.suppress(OSError):
                os.unlink(tmp_path)
    return 1, ""


def ssh_run(
    name: str,
    identity: pathlib.Path,
    remote_cmd: str,
    *,
    stdin_bytes: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    exe = find_colab_exe()
    return subprocess.run(
        [exe, "ssh", "-s", name, "-i", str(identity), "--", remote_cmd],
        env=_base_env(),
        input=stdin_bytes,
        capture_output=True,
        check=False,
    )

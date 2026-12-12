"""Subprocess wrapper and self-healing helpers for `google-colab-cli` (`colab`)."""

from __future__ import annotations

import contextlib
import os
import pathlib
import re
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from workbench_worker.process_utils import find_tool, run_captured_process
from workbench_worker.rpc import WorkerErrorCode

from . import sdk_adapter


class GpuUnavailableError(sdk_adapter.ColabCliError):
    """Raised when Colab rejects GPU provisioning with 503 Service Unavailable."""

    error_code: WorkerErrorCode = "GPU_UNAVAILABLE"


class ColabTransportError(sdk_adapter.ColabCliError):
    """A timeout or transient failure communicating with Colab."""

    error_code: WorkerErrorCode = "TRANSIENT_NETWORK"


class AssignmentUncertainError(ColabTransportError):
    """The connection failed before the assignment result could be confirmed."""

    error_code: WorkerErrorCode = "ASSIGNMENT_UNCERTAIN"


class TooManySessionsError(sdk_adapter.ColabCliError):
    """Raised when Colab rejects provisioning because max active sessions are in use."""

    error_code: WorkerErrorCode = "TOO_MANY_SESSIONS"


UNTRACKED_SESSION_NAME = "?"
_QUERY_TIMEOUT_S = 20.0
_ASSIGN_TIMEOUT_S = 180.0


@dataclass(frozen=True, slots=True)
class SessionInfo:
    name: str
    endpoint: str
    hardware: str
    shape: str
    variant: str

    @property
    def is_tracked(self) -> bool:
        return self.name != UNTRACKED_SESSION_NAME

    def to_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "endpoint": self.endpoint,
            "hardware": self.hardware,
            "shape": self.shape,
            "variant": self.variant,
            "isTracked": self.is_tracked,
        }


@dataclass(frozen=True, slots=True)
class UsageInfo:
    balance: float
    rate_hourly: float
    active_assignments: int

    def to_dict(self) -> dict[str, object]:
        return {
            "balance": self.balance,
            "rateHourly": self.rate_hourly,
            "activeAssignments": self.active_assignments,
        }


_SESSION_RE = re.compile(
    r"^\[(?P<name>[^\]]+)\]\s+(?P<endpoint>\S+)\s+\|\s+Hardware:\s+(?P<hardware>[^|]+)\|\s+"
    r"Shape:\s+(?P<shape>[^|]+)\|\s+Variant:\s+(?P<variant>.+)$"
)
_BALANCE_RE = re.compile(r"Current balance:\s*([0-9]+(?:\.[0-9]+)?)\s*compute units")
_RATE_RE = re.compile(r"Usage rate:\s*([0-9]+(?:\.[0-9]+)?)/hr")
_ASSIGN_RE = re.compile(r"Active assignments:\s*(\d+)")
_HTTP_503_RE = re.compile(r"Service Unavailable|\bHTTP(?:\s+status)?\s+503\b|\b503\b\s+Server Error", re.IGNORECASE)
_HTTP_412_RE = re.compile(
    r"TooManyAssignments|\bHTTP(?:\s+status)?\s+412\b|\b412\b\s+Client Error|Precondition Failed",
    re.IGNORECASE,
)

_TRANSIENT_MARKERS = (
    "RuntimeError: Connection was lost.",
    "SSLError",
    "SSLEOFError",
    "UNEXPECTED_EOF_WHILE_READING",
    "ReadTimeout",
    "ConnectTimeout",
    "Read timed out",
    "ConnectionError",
    "Connection aborted",
    "RemoteDisconnected",
    "ConnectionResetError",
    "BrokenPipeError",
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
    raise sdk_adapter.ColabCliError("Install google-colab-cli (`uv sync --extra colab`) or add `colab` to PATH.")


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
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
) -> subprocess.CompletedProcess[str]:
    exe = find_colab_exe()
    total_attempts = max(1, retries + 1)
    for attempt in range(total_attempts):
        res = run_captured_process(
            [exe, *args],
            env=_base_env(extra_env),
            timeout=timeout,
            cancel_event=cancel_event,
            on_output=on_output,
        )
        if cancel_event is not None and cancel_event.is_set():
            err = sdk_adapter.ColabCliError("Colab command cancelled.")
            err.error_code = "CANCELLED"
            raise err
        if res.returncode in (0, 124) or attempt + 1 >= total_attempts:
            return res
        combined = (res.stdout or "") + "\n" + (res.stderr or "")
        if not is_transient_transport_error(combined):
            return res
        time.sleep(min(2.0 * (attempt + 1), 6.0))
    return subprocess.CompletedProcess([exe, *args], 1, "", "")


def _run_colab_checked(
    args: list[str],
    *,
    label: str,
    retries: int = 2,
    timeout: float | None = None,
    cancel_event: threading.Event | None = None,
) -> str:
    res = _run_capture(args, retries=retries, timeout=timeout, cancel_event=cancel_event)
    combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
    if res.returncode == 124:
        raise ColabTransportError(f"`colab {label}` timed out.")
    if res.returncode != 0:
        error_type = ColabTransportError if is_transient_transport_error(combined) else sdk_adapter.ColabCliError
        raise error_type(f"`colab {label}` failed (exit {res.returncode}):\n{combined}")
    return combined


def parse_sessions(output: str) -> list[SessionInfo]:
    sessions: list[SessionInfo] = []
    for raw_line in output.splitlines():
        m = _SESSION_RE.match(raw_line.strip())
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
        raise sdk_adapter.ColabCliError(f"Unexpected `colab usage` output:\n{output}")
    return UsageInfo(balance=float(b.group(1)), rate_hourly=float(r.group(1)), active_assignments=int(a.group(1)))


def classify_create_session_result(
    returncode: int,
    output: str,
    *,
    args: list[str],
    gpu: str | None,
) -> None:
    """Map `colab new` exit status and output onto the structured Colab error taxonomy."""
    if returncode == 0:
        return
    if returncode == 124:
        raise AssignmentUncertainError(
            f"Timed out requesting {gpu or 'CPU'} session; verify assignment state before retry."
        )
    if _HTTP_503_RE.search(output):
        raise GpuUnavailableError(f"Colab returned HTTP 503; {gpu or 'CPU'} is temporarily unavailable.")
    if _HTTP_412_RE.search(output):
        raise TooManySessionsError("Colab active session limit reached (HTTP 412).")
    if is_transient_transport_error(output):
        raise AssignmentUncertainError(
            f"Connection dropped while requesting {gpu or 'CPU'}; assignment state uncertain."
        )
    raise sdk_adapter.ColabCliError(f"`colab {' '.join(args)}` failed (exit {returncode}):\n{output}")


def list_sessions(*, cancel_event: threading.Event | None = None) -> list[SessionInfo]:
    return parse_sessions(
        _run_colab_checked(["sessions"], label="sessions", timeout=_QUERY_TIMEOUT_S, cancel_event=cancel_event)
    )


def get_usage(*, cancel_event: threading.Event | None = None) -> UsageInfo:
    return parse_usage(
        _run_colab_checked(["usage"], label="usage", timeout=_QUERY_TIMEOUT_S, cancel_event=cancel_event)
    )


def get_session_status(name: str, *, cancel_event: threading.Event | None = None) -> str:
    res = _run_capture(["status", "-s", name], retries=1, timeout=_QUERY_TIMEOUT_S, cancel_event=cancel_event)
    return ((res.stdout or "") + "\n" + (res.stderr or "")).strip()


def create_session(
    name: str,
    gpu: str | None = None,
    retries: int | None = None,
    *,
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
) -> None:
    args = ["new", "-s", name]
    if gpu and gpu.upper() != "CPU":
        args.extend(["--gpu", gpu.upper()])
    extra = {"COLAB_CLI_ASSIGN_RETRIES": str(retries)} if retries is not None else None
    res = _run_capture(args, extra_env=extra, timeout=_ASSIGN_TIMEOUT_S, cancel_event=cancel_event, on_output=on_output)
    combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
    classify_create_session_result(res.returncode, combined, args=args, gpu=gpu)


def stop_session(name: str, *, cancel_event: threading.Event | None = None) -> None:
    _ = _run_colab_checked(["stop", "-s", name], label=f"stop -s {name}", cancel_event=cancel_event)


def wait_until_gone(
    endpoint: str,
    *,
    timeout_s: float = 45.0,
    poll_s: float = 3.0,
    cancel_event: threading.Event | None = None,
) -> bool:
    deadline = time.monotonic() + timeout_s
    while True:
        if all(s.endpoint != endpoint for s in list_sessions(cancel_event=cancel_event)):
            return True
        if time.monotonic() >= deadline:
            return False
        if cancel_event is not None:
            if cancel_event.wait(poll_s):
                return False
        else:
            time.sleep(poll_s)


def stop_session_verified(
    *,
    name: str,
    endpoint: str | None = None,
    is_tracked: bool = True,
    verify_timeout_s: float = 45.0,
    cancel_event: threading.Event | None = None,
) -> None:
    """Stop a session and verify server-side removal, falling back to direct `unassign_endpoint`."""
    resolved_endpoint = endpoint
    if resolved_endpoint is None:
        sessions = list_sessions(cancel_event=cancel_event)
        matched = next((s for s in sessions if s.name == name or s.endpoint == name), None)
        if matched is None:
            if is_tracked:
                with contextlib.suppress(sdk_adapter.ColabCliError):
                    stop_session(name, cancel_event=cancel_event)
            return
        resolved_endpoint = matched.endpoint
        is_tracked = matched.is_tracked

    if is_tracked and name != UNTRACKED_SESSION_NAME:
        # `colab stop` exits 0 even when local state is stale; verify server-side deletion.
        with contextlib.suppress(sdk_adapter.ColabCliError):
            stop_session(name, cancel_event=cancel_event)
        if wait_until_gone(resolved_endpoint, timeout_s=10.0, cancel_event=cancel_event):
            return
    sdk_adapter.unassign_endpoint(resolved_endpoint)
    if not wait_until_gone(resolved_endpoint, timeout_s=verify_timeout_s, cancel_event=cancel_event):
        raise sdk_adapter.ColabCliError(f"Session '{name}' ({resolved_endpoint}) is still active after stop attempts.")


def restart_kernel(name: str, *, cancel_event: threading.Event | None = None) -> None:
    _ = _run_colab_checked(
        ["restart-kernel", "-s", name],
        label=f"restart-kernel -s {name}",
        retries=1,
        timeout=30.0,
        cancel_event=cancel_event,
    )


def upload_file(
    name: str,
    local_path: pathlib.Path,
    remote_path: str,
    *,
    max_retries: int = 2,
    timeout: float | None = 120.0,
    cancel_event: threading.Event | None = None,
) -> None:
    cmd = ["upload", "-s", name, str(local_path), remote_path]
    _ = _run_colab_checked(
        cmd,
        label=f"upload -s {name} -> {remote_path}",
        retries=max_retries,
        timeout=timeout,
        cancel_event=cancel_event,
    )


def check_drive_mounted(name: str, drive_root: str, *, cancel_event: threading.Event | None = None) -> bool:
    cleaned = drive_root.rstrip("/") or "/"
    mount_base = (
        "/content/drive/MyDrive"
        if (cleaned == "/content/drive/MyDrive" or cleaned.startswith("/content/drive/MyDrive/"))
        else cleaned
    )
    probe = (
        "import os, sys\n"
        f"mount_base = {mount_base!r}\n"
        f"drive_root = {cleaned!r}\n"
        "ok = os.path.isdir(mount_base)\n"
        "if ok:\n"
        "    os.makedirs(drive_root, exist_ok=True)\n"
        "    ok = os.path.isdir(drive_root)\n"
        "print('DRIVE_MOUNTED_OK' if ok else 'DRIVE_MOUNTED_NO')\n"
        "if not ok: sys.exit(2)\n"
    )
    rc, out = exec_script(name, probe, timeout=30.0, max_retries=1, stream=False, cancel_event=cancel_event)
    return rc == 0 and "DRIVE_MOUNTED_OK" in out


def mount_drive(
    name: str,
    drive_root: str,
    *,
    prompt_handler: sdk_adapter.InteractivePromptHandler,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> None:
    """Mount Google Drive interactively via prompt bridge and auto-heal Colab's 120s DriveFS pitfall."""
    exe = find_colab_exe()
    for attempt in range(2):
        rc = sdk_adapter.run_drivemount_interactive(
            exe,
            name,
            prompt_handler,
            env=_base_env(),
            on_output=on_output,
            cancel_event=cancel_event,
        )
        if check_drive_mounted(name, drive_root, cancel_event=cancel_event):
            return
        if attempt == 0:
            if on_output is not None:
                on_output("[colab] Drive mount check failed; retrying drivemount once...")
            time.sleep(1.0)
        else:
            raise sdk_adapter.ColabCliError(
                f"Google Drive still not visible at {drive_root} on session '{name}' (last drivemount exit={rc})."
            )


def exec_script(
    name: str,
    script_text: str,
    *,
    timeout: float = 0.0,
    env: dict[str, str] | None = None,
    max_retries: int = 2,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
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
            lost_connection = threading.Event()
            combined_cancel = threading.Event()

            def _on_line(
                line: str,
                *,
                lost: threading.Event = lost_connection,
                stop: threading.Event = combined_cancel,
            ) -> None:
                if stream and on_output is not None:
                    on_output(line)
                if "RuntimeError: Connection was lost." in line:
                    lost.set()
                    stop.set()

            watcher_stop = threading.Event()
            if cancel_event is not None:

                def _bridge_cancel(
                    src: threading.Event = cancel_event,
                    dst: threading.Event = combined_cancel,
                    done: threading.Event = watcher_stop,
                ) -> None:
                    while not done.is_set():
                        if src.is_set():
                            dst.set()
                            return
                        done.wait(0.1)

                threading.Thread(target=_bridge_cancel, daemon=True).start()

            try:
                result = run_captured_process(
                    args,
                    env=_base_env(),
                    timeout=timeout if timeout > 0 else None,
                    cancel_event=combined_cancel,
                    on_output=_on_line,
                )
            finally:
                watcher_stop.set()

            if cancel_event is not None and cancel_event.is_set():
                err = sdk_adapter.ColabCliError("Remote exec cancelled.")
                err.error_code = "CANCELLED"
                raise err

            rc = 1 if lost_connection.is_set() else result.returncode
            out = (result.stdout or "") + (result.stderr or "")
            ws_lost = "RuntimeError: Connection was lost." in out
            if rc == 0 and not ws_lost:
                return 0, out
            if rc == 124:
                return rc, out
            if (ws_lost or is_transient_transport_error(out)) and attempt < max_retries:
                delay = min(2.0 * (attempt + 1), 6.0)
                reason = "WebSocket connection lost" if ws_lost else "Transient transport error"
                if on_output is not None:
                    on_output(f"[colab] {reason} during colab exec; retrying in {delay:.0f}s...")
                if ws_lost:
                    with contextlib.suppress(sdk_adapter.ColabCliError, OSError):
                        _ = get_session_status(name, cancel_event=cancel_event)
                        restart_kernel(name, cancel_event=cancel_event)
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
    stdin_path: pathlib.Path | None = None,
) -> subprocess.CompletedProcess[bytes]:
    cmd = [find_colab_exe(), "ssh", "-s", name, "-i", str(identity), "--", remote_cmd]
    if stdin_path is not None:
        with stdin_path.open("rb") as fh:
            return subprocess.run(cmd, env=_base_env(), stdin=fh, capture_output=True, check=False)
    return subprocess.run(cmd, env=_base_env(), input=stdin_bytes, capture_output=True, check=False)

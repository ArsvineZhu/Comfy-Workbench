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
    error_code: WorkerErrorCode = "GPU_UNAVAILABLE"


class ColabTransportError(sdk_adapter.ColabCliError):
    error_code: WorkerErrorCode = "TRANSIENT_NETWORK"


class AssignmentUncertainError(ColabTransportError):
    error_code: WorkerErrorCode = "ASSIGNMENT_UNCERTAIN"


class TooManySessionsError(sdk_adapter.ColabCliError):
    error_code: WorkerErrorCode = "TOO_MANY_SESSIONS"


UNTRACKED_SESSION_NAME = "?"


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
        return {"balance": self.balance, "rateHourly": self.rate_hourly, "activeAssignments": self.active_assignments}


_SESSION_RE = re.compile(
    r"^\[(?P<name>[^\]]+)\]\s+(?P<endpoint>\S+)\s+\|\s+Hardware:\s+(?P<hardware>[^|]+)\|\s+"
    r"Shape:\s+(?P<shape>[^|]+)\|\s+Variant:\s+(?P<variant>.+)$"
)
_BALANCE_RE = re.compile(r"Current balance:\s*([0-9]+(?:\.[0-9]+)?)\s*compute units")
_RATE_RE = re.compile(r"Usage rate:\s*([0-9]+(?:\.[0-9]+)?)/hr")
_ASSIGN_RE = re.compile(r"Active assignments:\s*(\d+)")
_HTTP_503_RE = re.compile(r"Service Unavailable|\bHTTP(?:\s+status)?\s+503\b|\b503\b\s+Server Error", re.IGNORECASE)
_HTTP_412_RE = re.compile(
    r"TooManyAssignments|\bHTTP(?:\s+status)?\s+412\b|\b412\b\s+Client Error|Precondition Failed", re.IGNORECASE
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
    return any(marker in output for marker in _TRANSIENT_MARKERS)


def find_colab_exe() -> str:
    if found := find_tool("colab"):
        return found
    raise sdk_adapter.ColabCliError("Install google-colab-cli (`uv sync --extra colab`) or add `colab` to PATH.")


def _base_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {**os.environ, **({"PYTHONUTF8": "1"} if "PYTHONUTF8" not in os.environ else {}), **(extra or {})}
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
    exe, total_attempts = find_colab_exe(), max(1, retries + 1)
    for attempt in range(total_attempts):
        res = run_captured_process(
            [exe, *args], env=_base_env(extra_env), timeout=timeout, cancel_event=cancel_event, on_output=on_output
        )
        if cancel_event is not None and cancel_event.is_set():
            err = sdk_adapter.ColabCliError("Colab command cancelled.")
            err.error_code = "CANCELLED"
            raise err
        combined = (res.stdout or "") + "\n" + (res.stderr or "")
        if res.returncode in (0, 124) or attempt + 1 >= total_attempts or not is_transient_transport_error(combined):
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
        err_cls = ColabTransportError if is_transient_transport_error(combined) else sdk_adapter.ColabCliError
        raise err_cls(f"`colab {label}` failed (exit {res.returncode}):\n{combined}")
    return combined


def parse_sessions(output: str) -> list[SessionInfo]:
    return [
        SessionInfo(
            m.group("name").strip(),
            m.group("endpoint").strip(),
            m.group("hardware").strip(),
            m.group("shape").strip(),
            m.group("variant").strip(),
        )
        for line in output.splitlines()
        if (m := _SESSION_RE.match(line.strip())) is not None
    ]


def parse_usage(output: str) -> UsageInfo:
    b, r, a = _BALANCE_RE.search(output), _RATE_RE.search(output), _ASSIGN_RE.search(output)
    if not (b and r and a):
        raise sdk_adapter.ColabCliError(f"Unexpected `colab usage` output:\n{output}")
    return UsageInfo(float(b.group(1)), float(r.group(1)), int(a.group(1)))


def classify_create_session_result(returncode: int, output: str, *, args: list[str], gpu: str | None) -> None:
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


def list_sessions(*, query_timeout: float, cancel_event: threading.Event | None = None) -> list[SessionInfo]:
    return parse_sessions(
        _run_colab_checked(["sessions"], label="sessions", timeout=query_timeout, cancel_event=cancel_event)
    )


def get_usage(*, query_timeout: float, cancel_event: threading.Event | None = None) -> UsageInfo:
    return parse_usage(_run_colab_checked(["usage"], label="usage", timeout=query_timeout, cancel_event=cancel_event))


def get_session_status(name: str, *, query_timeout: float, cancel_event: threading.Event | None = None) -> str:
    res = _run_capture(["status", "-s", name], retries=1, timeout=query_timeout, cancel_event=cancel_event)
    return ((res.stdout or "") + "\n" + (res.stderr or "")).strip()


def create_session(
    name: str,
    *,
    assign_timeout: float,
    gpu: str | None = None,
    retries: int | None = None,
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
) -> None:
    args = ["new", "-s", name, *(["--gpu", gpu.upper()] if gpu and gpu.upper() != "CPU" else [])]
    extra = {"COLAB_CLI_ASSIGN_RETRIES": str(retries)} if retries is not None else None
    res = _run_capture(args, extra_env=extra, timeout=assign_timeout, cancel_event=cancel_event, on_output=on_output)
    classify_create_session_result(
        res.returncode, ((res.stdout or "") + "\n" + (res.stderr or "")).strip(), args=args, gpu=gpu
    )


def stop_session(name: str, *, query_timeout: float | None = None, cancel_event: threading.Event | None = None) -> None:
    _ = _run_colab_checked(
        ["stop", "-s", name], label=f"stop -s {name}", timeout=query_timeout, cancel_event=cancel_event
    )


def wait_until_gone(
    endpoint: str,
    *,
    timeout_s: float,
    query_timeout: float,
    poll_s: float = 3.0,
    cancel_event: threading.Event | None = None,
) -> bool:
    deadline = time.monotonic() + timeout_s
    while True:
        if all(s.endpoint != endpoint for s in list_sessions(query_timeout=query_timeout, cancel_event=cancel_event)):
            return True
        if time.monotonic() >= deadline or (cancel_event is not None and cancel_event.wait(poll_s)):
            return False
        if cancel_event is None:
            time.sleep(poll_s)


def stop_session_verified(
    *,
    name: str,
    verify_timeout_s: float,
    query_timeout: float,
    endpoint: str | None = None,
    is_tracked: bool = True,
    cancel_event: threading.Event | None = None,
) -> None:
    resolved_endpoint = endpoint
    if resolved_endpoint is None:
        matched = next(
            (
                s
                for s in list_sessions(query_timeout=query_timeout, cancel_event=cancel_event)
                if s.name == name or s.endpoint == name
            ),
            None,
        )
        if matched is None:
            if is_tracked:
                with contextlib.suppress(sdk_adapter.ColabCliError):
                    stop_session(name, query_timeout=query_timeout, cancel_event=cancel_event)
            return
        resolved_endpoint, is_tracked = matched.endpoint, matched.is_tracked

    if is_tracked and name != UNTRACKED_SESSION_NAME:
        with contextlib.suppress(sdk_adapter.ColabCliError):
            stop_session(name, query_timeout=query_timeout, cancel_event=cancel_event)
        if wait_until_gone(
            resolved_endpoint,
            timeout_s=min(verify_timeout_s, query_timeout),
            query_timeout=query_timeout,
            cancel_event=cancel_event,
        ):
            return
    sdk_adapter.unassign_endpoint(resolved_endpoint)
    if not wait_until_gone(
        resolved_endpoint, timeout_s=verify_timeout_s, query_timeout=query_timeout, cancel_event=cancel_event
    ):
        raise sdk_adapter.ColabCliError(f"Session '{name}' ({resolved_endpoint}) is still active after stop attempts.")


def restart_kernel(name: str, *, query_timeout: float, cancel_event: threading.Event | None = None) -> None:
    _ = _run_colab_checked(
        ["restart-kernel", "-s", name],
        label=f"restart-kernel -s {name}",
        retries=1,
        timeout=query_timeout,
        cancel_event=cancel_event,
    )


def upload_file(
    name: str,
    local_path: pathlib.Path,
    remote_path: str,
    *,
    max_retries: int = 2,
    timeout: float | None = None,
    cancel_event: threading.Event | None = None,
) -> None:
    _ = _run_colab_checked(
        ["upload", "-s", name, str(local_path), remote_path],
        label=f"upload -s {name} -> {remote_path}",
        retries=max_retries,
        timeout=timeout,
        cancel_event=cancel_event,
    )


def check_drive_mounted(
    name: str, drive_root: str, *, query_timeout: float, cancel_event: threading.Event | None = None
) -> bool:
    cleaned = drive_root.rstrip("/") or "/"
    is_mydrive = cleaned == "/content/drive/MyDrive" or cleaned.startswith("/content/drive/MyDrive/")
    mount_base = "/content/drive/MyDrive" if is_mydrive else cleaned
    probe = (
        f"import os, sys\nmount_base = {mount_base!r}\ndrive_root = {cleaned!r}\nok = os.path.isdir(mount_base)\n"
        "if ok:\n    os.makedirs(drive_root, exist_ok=True)\n    ok = os.path.isdir(drive_root)\n"
        "print('DRIVE_MOUNTED_OK' if ok else 'DRIVE_MOUNTED_NO')\nif not ok: sys.exit(2)\n"
    )
    rc, out = exec_script(
        name,
        probe,
        timeout=query_timeout,
        query_timeout=query_timeout,
        max_retries=1,
        stream=False,
        cancel_event=cancel_event,
    )
    return rc == 0 and "DRIVE_MOUNTED_OK" in out


def mount_drive(
    name: str,
    drive_root: str,
    *,
    query_timeout: float,
    prompt_handler: sdk_adapter.InteractivePromptHandler,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> None:
    exe = find_colab_exe()
    for attempt in range(2):
        rc = sdk_adapter.run_drivemount_interactive(
            exe, name, prompt_handler, env=_base_env(), on_output=on_output, cancel_event=cancel_event
        )
        if check_drive_mounted(name, drive_root, query_timeout=query_timeout, cancel_event=cancel_event):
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
    query_timeout: float | None = None,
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
        env_args = [arg for k, v in (env or {}).items() for arg in ("--env", f"{k}={v}")]
        args = [exe, "exec", "-s", name, "--timeout", str(timeout), *env_args, "-f", tmp_path]

        for attempt in range(max_retries + 1):
            lost_conn, combined_cancel, watcher_stop = threading.Event(), threading.Event(), threading.Event()

            def _on_line(
                line: str, *, lost: threading.Event = lost_conn, stop: threading.Event = combined_cancel
            ) -> None:
                if stream and on_output is not None:
                    on_output(line)
                if "RuntimeError: Connection was lost." in line:
                    lost.set()
                    stop.set()

            if cancel_event is not None:

                def _watch(
                    src: threading.Event = cancel_event,
                    dst: threading.Event = combined_cancel,
                    done: threading.Event = watcher_stop,
                ) -> None:
                    while not done.is_set():
                        if src.is_set():
                            dst.set()
                            return
                        done.wait(0.1)

                threading.Thread(target=_watch, daemon=True).start()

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

            rc, out = (1 if lost_conn.is_set() else result.returncode), (result.stdout or "") + (result.stderr or "")
            ws_lost = "RuntimeError: Connection was lost." in out
            if (rc == 0 and not ws_lost) or rc == 124:
                return rc, out
            if (ws_lost or is_transient_transport_error(out)) and attempt < max_retries:
                delay = min(2.0 * (attempt + 1), 6.0)
                if on_output is not None:
                    reason = "WebSocket connection lost" if ws_lost else "Transient transport error"
                    on_output(f"[colab] {reason} during colab exec; retrying in {delay:.0f}s...")
                heal_t = query_timeout if query_timeout is not None else (timeout if timeout > 0 else None)
                if ws_lost and heal_t is not None:
                    with contextlib.suppress(sdk_adapter.ColabCliError, OSError):
                        _ = get_session_status(name, query_timeout=heal_t, cancel_event=cancel_event)
                        restart_kernel(name, query_timeout=heal_t, cancel_event=cancel_event)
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

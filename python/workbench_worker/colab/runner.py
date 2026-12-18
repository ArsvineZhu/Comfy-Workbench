from __future__ import annotations

import contextlib
import importlib.util
import os
import pathlib
import posixpath
import re
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import IO

from workbench_worker.process_utils import child_session, find_tool, run_captured_process, stop_child
from workbench_worker.rpc import WorkerErrorCode

from . import sdk_adapter
from .remote import compose_remote_script


class GpuUnavailableError(sdk_adapter.ColabCliError):
    error_code: WorkerErrorCode = "GPU_UNAVAILABLE"


class ColabTransportError(sdk_adapter.ColabCliError):
    error_code: WorkerErrorCode = "TRANSIENT_NETWORK"


class AssignmentUncertainError(ColabTransportError):
    error_code: WorkerErrorCode = "ASSIGNMENT_UNCERTAIN"


class TooManySessionsError(sdk_adapter.ColabCliError):
    error_code: WorkerErrorCode = "TOO_MANY_SESSIONS"


UNTRACKED_SESSION_NAME = "?"
_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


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
    r"^\[(?P<name>[^\]]+)\]\s+(?P<endpoint>\S+)\s+\|\s+Hardware:\s+(?P<hardware>[^|]+)\|\s+Shape:\s+(?P<shape>[^|]+)\|\s+Variant:\s+(?P<variant>.+)$"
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
    return any(m in output for m in _TRANSIENT_MARKERS)


def find_colab_exe() -> str:
    env_override = os.environ.get("WORKBENCH_COLAB_EXE", "").strip()
    if env_override and pathlib.Path(env_override).is_file():
        return env_override
    if found := find_tool("colab"):
        return found
    py_dir = pathlib.Path(sys.executable).resolve().parent
    cwd = pathlib.Path.cwd()
    exe_names = ("colab.exe", "colab.cmd", "colab") if sys.platform == "win32" else ("colab", "colab.exe")
    search_dirs = (
        py_dir,
        py_dir / "Scripts",
        cwd / ".venv" / "Scripts",
        cwd / "python" / ".venv" / "Scripts",
        cwd / "runtime" / "python" / "Scripts",
        cwd / ".venv" / "bin",
        cwd / "python" / ".venv" / "bin",
        cwd / "runtime" / "python" / "bin",
    )
    for directory in search_dirs:
        for exe_name in exe_names:
            cand = directory / exe_name
            if cand.is_file():
                return str(cand)
    raise sdk_adapter.ColabCliError("Install google-colab-cli (`uv sync --extra colab`) or add `colab` to PATH.")


_COLAB_CLI_ENTRY = "import sys; from colab_cli.cli import main; sys.exit(main())"


def _colab_cmd_prefix() -> list[str]:
    try:
        exe = find_colab_exe()
    except sdk_adapter.ColabCliError:
        if importlib.util.find_spec("colab_cli") is not None:
            return [sys.executable, "-u", "-c", _COLAB_CLI_ENTRY]
        raise
    low = exe.lower()
    if (low.endswith((".cmd", ".bat")) or exe == "colab") and importlib.util.find_spec("colab_cli") is not None:
        return [sys.executable, "-u", "-c", _COLAB_CLI_ENTRY]
    if low.endswith((".cmd", ".bat")):
        return ["cmd.exe", "/c", exe]
    return [exe]


def _base_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    return {
        **os.environ,
        "PYTHONUNBUFFERED": "1",
        "PYTHONUTF8": "1",
        "PYTHONIOENCODING": "utf-8",
        **(extra or {}),
    }


def _run_capture(
    args: list[str],
    extra_env: dict[str, str] | None = None,
    *,
    retries: int = 0,
    timeout: float | None = None,
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
    on_heartbeat: Callable[[], None] | None = None,
) -> subprocess.CompletedProcess[str]:
    cmd = [*_colab_cmd_prefix(), *args]
    total = max(1, retries + 1)
    for attempt in range(total):
        res = run_captured_process(
            cmd,
            env=_base_env(extra_env),
            timeout=timeout,
            cancel_event=cancel_event,
            on_output=on_output,
            on_heartbeat=on_heartbeat,
        )
        if cancel_event is not None and cancel_event.is_set():
            err = sdk_adapter.ColabCliError("Colab command cancelled.")
            err.error_code = "CANCELLED"
            raise err
        combined = f"{res.stdout or ''}\n{res.stderr or ''}"
        if res.returncode in (0, 124) or attempt + 1 >= total or not is_transient_transport_error(combined):
            return res
        time.sleep(min(2.0 * (attempt + 1), 6.0))
    return subprocess.CompletedProcess(cmd, 1, "", "")


def _run_colab_checked(
    args: list[str],
    *,
    label: str,
    retries: int = 2,
    timeout: float | None = None,
    cancel_event: threading.Event | None = None,
) -> str:
    res = _run_capture(args, retries=retries, timeout=timeout, cancel_event=cancel_event)
    combined = f"{res.stdout or ''}\n{res.stderr or ''}".strip()
    if res.returncode == 124:
        raise ColabTransportError(f"`colab {label}` timed out.")
    if res.returncode != 0:
        cls = ColabTransportError if is_transient_transport_error(combined) else sdk_adapter.ColabCliError
        raise cls(f"`colab {label}` failed (exit {res.returncode}):\n{combined}")
    return combined


def parse_sessions(output: str) -> list[SessionInfo]:
    keys = ("name", "endpoint", "hardware", "shape", "variant")
    return [
        SessionInfo(*(m.group(k).strip() for k in keys))
        for ln in output.splitlines()
        if (m := _SESSION_RE.match(ln.strip()))
    ]


def parse_usage(output: str) -> UsageInfo:
    balance_match = _BALANCE_RE.search(output)
    rate_match = _RATE_RE.search(output)
    assign_match = _ASSIGN_RE.search(output)
    if not (balance_match and rate_match and assign_match):
        raise sdk_adapter.ColabCliError(f"Unexpected `colab usage` output:\n{output}")
    return UsageInfo(float(balance_match.group(1)), float(rate_match.group(1)), int(assign_match.group(1)))


def classify_create_session_result(returncode: int, output: str, *, args: list[str], gpu: str | None) -> None:
    if returncode == 0:
        return
    hw = gpu or "CPU"
    if returncode == 124:
        raise AssignmentUncertainError(f"Timed out requesting {hw} session; verify assignment state before retry.")
    if _HTTP_503_RE.search(output):
        raise GpuUnavailableError(f"Colab returned HTTP 503; {hw} is temporarily unavailable.")
    if _HTTP_412_RE.search(output):
        raise TooManySessionsError("Colab active session limit reached (HTTP 412).")
    if is_transient_transport_error(output):
        raise AssignmentUncertainError(f"Connection dropped while requesting {hw}; assignment state uncertain.")
    raise sdk_adapter.ColabCliError(f"`colab {' '.join(args)}` failed (exit {returncode}):\n{output}")


def list_sessions(*, query_timeout: float, cancel_event: threading.Event | None = None) -> list[SessionInfo]:
    return parse_sessions(
        _run_colab_checked(["sessions"], label="sessions", timeout=query_timeout, cancel_event=cancel_event)
    )


def get_usage(*, query_timeout: float, cancel_event: threading.Event | None = None) -> UsageInfo:
    return parse_usage(_run_colab_checked(["usage"], label="usage", timeout=query_timeout, cancel_event=cancel_event))


def get_session_status(name: str, *, query_timeout: float, cancel_event: threading.Event | None = None) -> str:
    res = _run_capture(["status", "-s", name], retries=1, timeout=query_timeout, cancel_event=cancel_event)
    return f"{res.stdout or ''}\n{res.stderr or ''}".strip()


def create_session(
    name: str,
    *,
    assign_timeout: float,
    gpu: str | None = None,
    retries: int | None = None,
    retry_delay_s: float | None = None,
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
    on_heartbeat: Callable[[], None] | None = None,
) -> None:
    args = ["new", "-s", name, *(["--gpu", gpu.upper()] if gpu and gpu.upper() != "CPU" else [])]
    extra: dict[str, str] = {}
    managed_retries = retry_delay_s is not None and retries is not None and retries > 0
    if managed_retries:
        extra["COLAB_CLI_ASSIGN_RETRIES"] = "0"
    elif retries is not None:
        extra["COLAB_CLI_ASSIGN_RETRIES"] = str(retries)
    if retry_delay_s is not None:
        extra["COLAB_CLI_ASSIGN_RETRY_DELAY"] = str(retry_delay_s)
    if "COLAB_CLI_REQUEST_TIMEOUT" not in os.environ:
        extra["COLAB_CLI_REQUEST_TIMEOUT"] = str(min(60, max(20, int(assign_timeout // 2))))
    attempts = (retries + 1) if (managed_retries and retries is not None) else 1
    for attempt in range(attempts):
        res = _run_capture(
            args,
            extra_env=extra or None,
            timeout=assign_timeout,
            cancel_event=cancel_event,
            on_output=on_output,
            on_heartbeat=on_heartbeat,
        )
        try:
            classify_create_session_result(
                res.returncode, f"{res.stdout or ''}\n{res.stderr or ''}".strip(), args=args, gpu=gpu
            )
            return
        except (GpuUnavailableError, AssignmentUncertainError) as exc:
            if isinstance(exc, AssignmentUncertainError):
                with contextlib.suppress(sdk_adapter.ColabCliError, OSError):
                    if any(
                        s.name == name
                        for s in list_sessions(query_timeout=min(30.0, assign_timeout), cancel_event=cancel_event)
                    ):
                        return
            if attempt + 1 >= attempts or retry_delay_s is None:
                raise
            if on_output is not None:
                on_output(f"[colab] GPU retry ({attempt + 1}/{attempts}) in {retry_delay_s:.1f}s: {exc}")
            if cancel_event is not None:
                if cancel_event.wait(retry_delay_s):
                    raise sdk_adapter.ColabCliError("Colab command cancelled.", error_code="CANCELLED") from None
            elif retry_delay_s > 0:
                time.sleep(retry_delay_s)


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
    ep = endpoint
    if ep is None:
        matched = next(
            (
                s
                for s in list_sessions(query_timeout=query_timeout, cancel_event=cancel_event)
                if name in {s.name, s.endpoint}
            ),
            None,
        )
        if matched is None:
            if is_tracked:
                with contextlib.suppress(sdk_adapter.ColabCliError):
                    stop_session(name, query_timeout=query_timeout, cancel_event=cancel_event)
            return
        ep = matched.endpoint
        is_tracked = matched.is_tracked
    if is_tracked and name != UNTRACKED_SESSION_NAME:
        with contextlib.suppress(sdk_adapter.ColabCliError):
            stop_session(name, query_timeout=query_timeout, cancel_event=cancel_event)
        if wait_until_gone(
            ep, timeout_s=min(verify_timeout_s, query_timeout), query_timeout=query_timeout, cancel_event=cancel_event
        ):
            return
    sdk_adapter.unassign_endpoint(ep)
    if not wait_until_gone(ep, timeout_s=verify_timeout_s, query_timeout=query_timeout, cancel_event=cancel_event):
        raise sdk_adapter.ColabCliError(f"Session '{name}' ({ep}) is still active after stop attempts.")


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
    remote_posix = pathlib.PurePosixPath(remote_path.replace("\\", "/")).as_posix()
    _ = _run_colab_checked(
        ["upload", "-s", name, str(local_path), remote_posix],
        label=f"upload -s {name} -> {remote_posix}",
        retries=max_retries,
        timeout=timeout,
        cancel_event=cancel_event,
    )


def check_drive_mounted(
    name: str, drive_root: str, *, query_timeout: float, cancel_event: threading.Event | None = None
) -> bool:
    cleaned = posixpath.normpath(drive_root.replace("\\", "/").rstrip("/") or "/")
    base = (
        "/content/drive/MyDrive"
        if (cleaned == "/content/drive/MyDrive" or cleaned.startswith("/content/drive/MyDrive/"))
        else cleaned
    )
    probe = compose_remote_script("fs_ops.py", {"op": "check_drive", "mount_base": base, "drive_root": cleaned})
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
    on_heartbeat: Callable[[], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[int, str]:
    if env and (bad_key := next((k for k in env if not _ENV_KEY_RE.fullmatch(k)), None)) is not None:
        raise sdk_adapter.ColabCliError(f"Invalid environment variable name: {bad_key!r}", error_code="INVALID_INPUT")
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".py", prefix="comfy_cloud_", delete=False, encoding="utf-8"
        ) as tf:
            tf.write(script_text)
            tmp_path = tf.name
        args = [
            *_colab_cmd_prefix(),
            "exec",
            "-s",
            name,
            "--timeout",
            str(timeout),
            *(a for k, v in (env or {}).items() for a in ("--env", f"{k}={v}")),
            "-f",
            tmp_path,
        ]
        for attempt in range(max_retries + 1):
            lost_conn = threading.Event()
            stop_ev = threading.Event()
            watch_done = threading.Event()

            def _on_line(line: str, *, lost: threading.Event = lost_conn, stop: threading.Event = stop_ev) -> None:
                if stream and on_output is not None:
                    on_output(line)
                if "RuntimeError: Connection was lost." in line:
                    lost.set()
                    stop.set()

            if cancel_event is not None:

                def _watch(
                    src: threading.Event = cancel_event,
                    dst: threading.Event = stop_ev,
                    done: threading.Event = watch_done,
                ) -> None:
                    while not done.is_set():
                        if src.is_set():
                            dst.set()
                            return
                        done.wait(0.1)

                threading.Thread(target=_watch, daemon=True).start()
            try:
                res = run_captured_process(
                    args,
                    env=_base_env(),
                    timeout=timeout if timeout > 0 else None,
                    cancel_event=stop_ev,
                    on_output=_on_line,
                    on_heartbeat=on_heartbeat,
                )
            finally:
                watch_done.set()
            if cancel_event is not None and cancel_event.is_set():
                err = sdk_adapter.ColabCliError("Remote exec cancelled.")
                err.error_code = "CANCELLED"
                raise err
            rc = 1 if lost_conn.is_set() else res.returncode
            out = (res.stdout or "") + (res.stderr or "")
            ws_lost = "RuntimeError: Connection was lost." in out
            if (rc == 0 and not ws_lost) or rc == 124:
                return rc, out
            if (ws_lost or is_transient_transport_error(out)) and attempt < max_retries:
                delay = min(2.0 * (attempt + 1), 6.0)
                if on_output is not None:
                    kind = "WebSocket connection lost" if ws_lost else "Transient transport error"
                    on_output(f"[colab] {kind} during colab exec; retrying in {delay:.0f}s...")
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


def _pump_bytes_stream(
    src: IO[bytes] | None, raw: bytes | None, dst: IO[bytes], cancel_event: threading.Event | None
) -> None:
    try:
        if src is not None:
            while chunk := src.read(65536):
                if cancel_event is not None and cancel_event.is_set():
                    break
                dst.write(chunk)
        elif raw is not None:
            view = memoryview(raw)
            for off in range(0, len(view), 65536):
                if cancel_event is not None and cancel_event.is_set():
                    break
                dst.write(view[off : off + 65536])
        dst.flush()
    except OSError:
        pass
    finally:
        with contextlib.suppress(OSError):
            dst.close()


def ssh_run(
    name: str,
    identity: pathlib.Path,
    remote_cmd: str,
    *,
    stdin_bytes: bytes | None = None,
    stdin_path: pathlib.Path | None = None,
    stdin_stream: IO[bytes] | None = None,
    timeout: float | None = 300.0,
    cancel_event: threading.Event | None = None,
) -> subprocess.CompletedProcess[bytes]:
    if cancel_event is not None and cancel_event.is_set():
        raise sdk_adapter.ColabCliError("SSH command cancelled.", error_code="CANCELLED")
    cmd = [*_colab_cmd_prefix(), "ssh", "-s", name, "-i", str(identity), "--", remote_cmd]
    use_pipe = stdin_stream is not None or stdin_bytes is not None
    file_ctx = stdin_path.open("rb") if stdin_path is not None else contextlib.nullcontext(None)
    with file_ctx as fh:
        stdin_arg: int | IO[bytes] = fh if fh is not None else (subprocess.PIPE if use_pipe else subprocess.DEVNULL)
        proc = subprocess.Popen(
            cmd,
            env=_base_env(),
            stdin=stdin_arg,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **child_session(hide_window=True),
        )
        if proc.stdout is None or proc.stderr is None:
            stop_child(proc)
            raise RuntimeError("Failed to open SSH subprocess pipes.")
        out_chunks = list[bytes]()
        err_chunks = list[bytes]()

        def _drain(pipe: IO[bytes], target: list[bytes]) -> None:
            with pipe:
                while blk := pipe.read(65536):
                    target.append(blk)

        threads = [
            threading.Thread(target=_drain, args=(proc.stdout, out_chunks), daemon=True),
            threading.Thread(target=_drain, args=(proc.stderr, err_chunks), daemon=True),
        ]
        if use_pipe and proc.stdin is not None:
            threads.append(
                threading.Thread(
                    target=_pump_bytes_stream,
                    args=(stdin_stream, stdin_bytes, proc.stdin, cancel_event),
                    daemon=True,
                )
            )
        for t in threads:
            t.start()
        deadline = (time.monotonic() + timeout) if (timeout is not None and timeout > 0) else None
        timed_out = cancelled = False
        try:
            while proc.poll() is None:
                if cancel_event is not None and cancel_event.is_set():
                    cancelled = True
                    stop_child(proc)
                    break
                if deadline is not None and time.monotonic() >= deadline:
                    timed_out = True
                    stop_child(proc)
                    break
                with contextlib.suppress(subprocess.TimeoutExpired):
                    proc.wait(timeout=0.1)
        except BaseException:
            stop_child(proc)
            raise
        for t in threads:
            t.join(timeout=2.0)
        out_b = b"".join(out_chunks)
        err_b = b"".join(err_chunks)
        if cancelled:
            raise sdk_adapter.ColabCliError("SSH command cancelled.", error_code="CANCELLED")
        if timed_out:
            raise subprocess.TimeoutExpired(cmd, timeout or 0.0, output=out_b, stderr=err_b)
        return subprocess.CompletedProcess(cmd, proc.returncode, out_b, err_b)

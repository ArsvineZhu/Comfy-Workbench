"""Subprocess wrapper and self-healing helpers for `google-colab-cli` (`colab`)."""

from __future__ import annotations

import contextlib
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from comfy_kit.cloud import colab_sdk_adapter
from comfy_kit.host_tools import child_session, find_tool, run_captured_process, stop_child


class GpuUnavailableError(colab_sdk_adapter.ColabCliError):
    """Raised when Colab rejects GPU provisioning with 503 Service Unavailable."""


class TooManySessionsError(colab_sdk_adapter.ColabCliError):
    """Raised when Colab rejects provisioning because max active sessions are in use."""


UNTRACKED_SESSION_NAME = "?"
_QUERY_TIMEOUT_S = 20.0
_ASSIGN_TIMEOUT_S = 180.0


@dataclass(frozen=True)
class SessionInfo:
    name: str
    endpoint: str
    hardware: str
    shape: str
    variant: str

    @property
    def is_tracked(self) -> bool:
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
    raise colab_sdk_adapter.ColabCliError(
        "Install google-colab-cli with uv tool install google-colab-cli or add colab to PATH."
    )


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
            raise colab_sdk_adapter.ColabCliError("任务已取消。")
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
        operation = {"sessions": "查询 Colab 会话", "usage": "查询 Colab 额度"}.get(label, f"执行 Colab 命令 {label}")
        raise colab_sdk_adapter.ColabCliError(f"{operation}超时。请检查网络、代理或 Google 账号连接后重试。")
    if res.returncode != 0:
        raise colab_sdk_adapter.ColabCliError(f"`colab {label}` failed (exit {res.returncode}):\n{combined}")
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
        raise colab_sdk_adapter.ColabCliError(f"Unexpected `colab usage` output:\n{output}")
    return UsageInfo(balance=float(b.group(1)), rate_hourly=float(r.group(1)), active_assignments=int(a.group(1)))


def list_sessions(*, cancel_event: threading.Event | None = None) -> list[SessionInfo]:
    return parse_sessions(
        _run_colab_checked(["sessions"], label="sessions", timeout=_QUERY_TIMEOUT_S, cancel_event=cancel_event)
    )


def get_usage() -> UsageInfo:
    return parse_usage(_run_colab_checked(["usage"], label="usage", timeout=_QUERY_TIMEOUT_S))


def get_session_status(name: str) -> str:
    res = _run_capture(["status", "-s", name], retries=1, timeout=_QUERY_TIMEOUT_S)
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
    if res.returncode == 0:
        return
    if res.returncode == 124:
        raise colab_sdk_adapter.ColabCliError(
            f"申请 {gpu or 'CPU'} 会话超时。云端分配结果暂不明确。请先刷新云端状态后决定是否重试。"
        )
    if _HTTP_503_RE.search(combined):
        raise GpuUnavailableError(f"Colab 返回 503。暂时未能分配 {gpu or 'CPU'}。可以稍后重试或选择其他 GPU。")
    if _HTTP_412_RE.search(combined):
        raise TooManySessionsError("Colab 已达到同时运行的会话数量上限 (HTTP 412)。")
    raise colab_sdk_adapter.ColabCliError(f"`colab {' '.join(args)}` failed (exit {res.returncode}):\n{combined}")


def stop_session(name: str) -> None:
    _ = _run_colab_checked(["stop", "-s", name], label=f"stop -s {name}")


def track_session(session: SessionInfo) -> str:
    """Make a running Colab assignment available to the local SSH proxy."""
    if session.is_tracked:
        return session.name
    return colab_sdk_adapter.track_endpoint(
        session.endpoint, variant=session.variant, hardware=session.hardware, shape=session.shape
    )


def wait_until_gone(endpoint: str, *, timeout_s: float = 45.0, poll_s: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while True:
        if all(s.endpoint != endpoint for s in list_sessions()):
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(poll_s)


def stop_session_info(session: SessionInfo, *, verify_timeout_s: float = 45.0) -> None:
    """Stop a session and verify it is actually gone before returning."""
    if session.is_tracked:
        # `colab stop` exits 0 even when local state is stale; verify server-side deletion.
        with contextlib.suppress(colab_sdk_adapter.ColabCliError):
            stop_session(session.name)
        if wait_until_gone(session.endpoint, timeout_s=10.0):
            return
    colab_sdk_adapter.unassign_endpoint(session.endpoint)
    if not wait_until_gone(session.endpoint, timeout_s=verify_timeout_s):
        raise colab_sdk_adapter.ColabCliError(
            f"Session '{session.name}' ({session.endpoint}) is still active after stop attempts."
        )


def restart_kernel(name: str) -> None:
    _ = _run_colab_checked(["restart-kernel", "-s", name], label=f"restart-kernel -s {name}", retries=1, timeout=30.0)


def upload_file(
    name: str, local_path: pathlib.Path, remote_path: str, *, max_retries: int = 2, timeout: float | None = 120.0
) -> None:
    cmd = ["upload", "-s", name, str(local_path), remote_path]
    _ = _run_colab_checked(cmd, label=f"upload -s {name} -> {remote_path}", retries=max_retries, timeout=timeout)


def check_drive_mounted(name: str, drive_root: str) -> bool:
    probe = (
        "import os, sys\n"
        f"ok = os.path.isdir({drive_root!r})\n"
        "print('DRIVE_MOUNTED_OK' if ok else 'DRIVE_MOUNTED_NO')\n"
        "if not ok: sys.exit(2)\n"
    )
    rc, out = exec_script(name, probe, timeout=30, max_retries=1, stream=False)
    return rc == 0 and "DRIVE_MOUNTED_OK" in out


def mount_drive(name: str, drive_root: str) -> None:
    """Mount Google Drive interactively and auto-heal Colab's 120s DriveFS timeout pitfall."""
    exe = find_colab_exe()
    for attempt in range(2):
        handler = colab_sdk_adapter.get_interactive_prompt_handler()
        if handler is not None:
            rc = colab_sdk_adapter.run_drivemount_interactive(exe, name, handler, env=_base_env())
        else:
            rc = subprocess.run([exe, "drivemount", "-s", name], env=_base_env(), check=False).returncode
        if check_drive_mounted(name, drive_root):
            return
        if attempt == 0:
            print("[comfy-cloud] Drive mount check failed; retrying drivemount once...", flush=True)
            time.sleep(1.0)
        else:
            raise colab_sdk_adapter.ColabCliError(
                f"Google Drive still not visible at {drive_root} on session '{name}' (last drivemount exit={rc})."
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
        raise colab_sdk_adapter.ColabCliError("Missing stdout pipe when streaming colab CLI process.")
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
                    except (colab_sdk_adapter.ColabCliError, OSError):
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
    cmd = [find_colab_exe(), "ssh", "-s", name, "-i", str(identity), "--", remote_cmd]
    return subprocess.run(cmd, env=_base_env(), input=stdin_bytes, capture_output=True, check=False)

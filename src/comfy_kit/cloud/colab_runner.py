"""Subprocess wrapper and self-healing helpers for `google-colab-cli` (`colab`)."""

from __future__ import annotations

import contextlib
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass


class ColabCliError(RuntimeError):
    """Raised when a `colab` CLI operation fails unexpectedly."""


class GpuUnavailableError(ColabCliError):
    """Raised when Colab rejects GPU provisioning with 503 Service Unavailable."""


class TooManySessionsError(ColabCliError):
    """Raised when Colab rejects provisioning because max active sessions are in use."""


@dataclass(frozen=True)
class SessionInfo:
    name: str
    endpoint: str
    hardware: str
    shape: str
    variant: str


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


def find_colab_exe() -> str:
    found = shutil.which("colab")
    if found:
        return found
    candidate = pathlib.Path.home() / ".local/bin/colab.exe"
    if candidate.is_file():
        return str(candidate)
    raise ColabCliError("Could not find `colab` CLI executable in PATH or ~/.local/bin/colab.exe")


def _base_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PYTHONUTF8", "1")
    if extra:
        env.update(extra)
    return env


def _run_capture(args: list[str], extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    exe = find_colab_exe()
    return subprocess.run(
        [exe, *args],
        env=_base_env(extra_env),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )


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
    res = _run_capture(["sessions"])
    combined = (res.stdout or "") + "\n" + (res.stderr or "")
    if res.returncode != 0:
        raise ColabCliError(f"`colab sessions` failed (exit {res.returncode}): {combined.strip()}")
    return parse_sessions(combined)


def get_usage() -> UsageInfo:
    res = _run_capture(["usage"])
    combined = (res.stdout or "") + "\n" + (res.stderr or "")
    if res.returncode != 0:
        raise ColabCliError(f"`colab usage` failed (exit {res.returncode}): {combined.strip()}")
    return parse_usage(combined)


def get_session_status(name: str) -> str:
    res = _run_capture(["status", "-s", name])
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
    res = _run_capture(["stop", "-s", name])
    if res.returncode != 0:
        combined = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        raise ColabCliError(f"`colab stop -s {name}` failed (exit {res.returncode}):\n{combined}")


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


def _stream_process(cmd: list[str], extra_env: dict[str, str] | None = None) -> tuple[int, str]:
    proc = subprocess.Popen(
        cmd,
        env=_base_env(extra_env),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.stdout is None:
        raise ColabCliError("Missing stdout pipe when streaming colab CLI process.")
    lines: list[str] = []
    try:
        for line in proc.stdout:
            lines.append(line)
            sys.stdout.write(line)
            sys.stdout.flush()
    except KeyboardInterrupt:
        proc.terminate()
        raise
    rc = proc.wait()
    return rc, "".join(lines)


def exec_script(
    name: str,
    script_text: str,
    *,
    timeout: float = 0,
    env: dict[str, str] | None = None,
    max_retries: int = 1,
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
            if stream:
                rc, out = _stream_process(args)
            else:
                res = subprocess.run(
                    args,
                    env=_base_env(),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=False,
                )
                rc = res.returncode
                out = (res.stdout or "") + (res.stderr or "")

            ws_lost = "RuntimeError: Connection was lost." in out
            if rc == 0 and not ws_lost:
                return 0, out
            if ws_lost and attempt < max_retries:
                print(
                    "[comfy-cloud] WebSocket connection lost during colab exec; checking kernel status and retrying...",
                    file=sys.stderr,
                    flush=True,
                )
                try:
                    status_txt = get_session_status(name)
                    if status_txt:
                        print(f"[comfy-cloud] Status: {status_txt.splitlines()[0]}", file=sys.stderr, flush=True)
                except (ColabCliError, OSError):
                    pass
                time.sleep(2.0)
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

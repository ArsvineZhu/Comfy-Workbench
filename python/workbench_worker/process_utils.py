"""Host executable discovery and crash-safe child process ownership for Python workers."""

from __future__ import annotations

import contextlib
import os
import shutil
import subprocess
import sys
import sysconfig
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Protocol, TextIO, TypedDict, cast

import psutil


def find_tool(name: str) -> str | None:
    """Locate an executable in the active Python environment, PATH, or user tool bin directories."""
    env_bins = list(
        dict.fromkeys(
            directory
            for directory in (
                str(Path(sys.executable).absolute().parent),
                sysconfig.get_path("scripts") or "",
            )
            if directory
        )
    )
    if env_bins:
        found = shutil.which(name, path=os.pathsep.join(env_bins))
        if found:
            return found
    found = shutil.which(name)
    if found:
        return found
    user_scripts = sysconfig.get_path("scripts", scheme=sysconfig.get_preferred_scheme("user"))
    bins = [
        os.environ.get("UV_TOOL_BIN_DIR", ""),
        os.environ.get("XDG_BIN_HOME", ""),
        str(Path.home() / ".local" / "bin"),
        user_scripts,
    ]
    return shutil.which(name, path=os.pathsep.join(directory for directory in bins if directory))


class _ChildSession(TypedDict, total=False):
    creationflags: int
    start_new_session: bool


def child_session(*, hide_window: bool = True) -> _ChildSession:
    """Isolate child process groups and suppress console window flashes on Windows."""
    if sys.platform == "win32":
        flags = subprocess.CREATE_NEW_PROCESS_GROUP
        if hide_window:
            flags |= subprocess.CREATE_NO_WINDOW
        return {"creationflags": flags}
    return {"start_new_session": True}


class _ProcessWaiter(Protocol):
    def wait_procs(
        self, procs: list[psutil.Process], timeout: float, /
    ) -> tuple[list[psutil.Process], list[psutil.Process]]: ...


def stop_process_tree(process: psutil.Process) -> None:
    """Terminate descendants child-first before reaping their parent."""
    try:
        children = process.children(recursive=True)
    except psutil.NoSuchProcess:
        return
    targets = [*reversed(children), process]
    for target in targets:
        try:
            target.terminate()
        except psutil.NoSuchProcess:
            continue
    waiter = cast(_ProcessWaiter, psutil)
    _, alive = waiter.wait_procs(targets, 3.0)
    for target in alive:
        with contextlib.suppress(psutil.NoSuchProcess):
            target.kill()
    waiter.wait_procs(alive, 3.0)


def stop_child(proc: subprocess.Popen[str] | subprocess.Popen[bytes]) -> None:
    if proc.poll() is None:
        with contextlib.suppress(psutil.NoSuchProcess):
            stop_process_tree(psutil.Process(proc.pid))
        with contextlib.suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=5.0)


def run_captured_process(
    cmd: list[str],
    *,
    env: dict[str, str],
    timeout: float | None,
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
    hide_window: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Capture stdout/stderr of a subprocess with cooperative cancellation and process-tree cleanup."""
    if cancel_event is not None and cancel_event.is_set():
        return subprocess.CompletedProcess(cmd, 130, "", "")
    proc = subprocess.Popen(
        cmd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        **child_session(hide_window=hide_window),
    )
    if proc.stdout is None or proc.stderr is None:
        stop_child(proc)
        raise RuntimeError("Failed to open subprocess pipes.")
    stdout: list[str] = []
    stderr: list[str] = []

    def _read_output(stream: TextIO, lines: list[str]) -> None:
        with stream:
            for line in stream:
                lines.append(line)
                if on_output is not None and line.strip():
                    on_output(line.rstrip("\r\n"))

    readers = [
        threading.Thread(target=_read_output, args=(proc.stdout, stdout), daemon=True),
        threading.Thread(target=_read_output, args=(proc.stderr, stderr), daemon=True),
    ]
    for reader in readers:
        reader.start()
    deadline = time.monotonic() + timeout if timeout is not None else None
    timed_out = False
    cancelled = False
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
                proc.wait(timeout=0.2)
    except BaseException:
        stop_child(proc)
        raise
    for reader in readers:
        reader.join(timeout=2.0)
    if cancelled:
        return subprocess.CompletedProcess(cmd, 130, "".join(stdout), "".join(stderr))
    if timed_out:
        error = "".join(stderr)
        return subprocess.CompletedProcess(
            cmd, 124, "".join(stdout), f"{error}\nReadTimeout: timed out after {timeout}s"
        )
    return subprocess.CompletedProcess(cmd, proc.returncode, "".join(stdout), "".join(stderr))

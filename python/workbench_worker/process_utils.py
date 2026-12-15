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
    env_bins = [
        d
        for d in dict.fromkeys((str(Path(sys.executable).absolute().parent), sysconfig.get_path("scripts") or ""))
        if d
    ]
    if env_bins and (found := shutil.which(name, path=os.pathsep.join(env_bins))):
        return found
    if found := shutil.which(name):
        return found
    user_scripts = sysconfig.get_path("scripts", scheme=sysconfig.get_preferred_scheme("user"))
    bins = [
        os.environ.get("UV_TOOL_BIN_DIR", ""),
        os.environ.get("XDG_BIN_HOME", ""),
        str(Path.home() / ".local/bin"),
        user_scripts,
    ]
    return shutil.which(name, path=os.pathsep.join(d for d in bins if d))


class _ChildSession(TypedDict, total=False):
    creationflags: int
    start_new_session: bool


def child_session(*, hide_window: bool = True) -> _ChildSession:
    if sys.platform == "win32":
        return {
            "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | (subprocess.CREATE_NO_WINDOW if hide_window else 0)
        }
    return {"start_new_session": True}


class _ProcessWaiter(Protocol):
    def wait_procs(
        self, procs: list[psutil.Process], timeout: float, /
    ) -> tuple[list[psutil.Process], list[psutil.Process]]: ...


def stop_process_tree(process: psutil.Process) -> None:
    try:
        targets = [*reversed(process.children(recursive=True)), process]
    except psutil.NoSuchProcess:
        return
    for t in targets:
        with contextlib.suppress(psutil.NoSuchProcess):
            t.terminate()
    waiter = cast(_ProcessWaiter, psutil)
    _, alive = waiter.wait_procs(targets, 3.0)
    for t in alive:
        with contextlib.suppress(psutil.NoSuchProcess):
            t.kill()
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
    on_heartbeat: Callable[[], None] | None = None,
    heartbeat_s: float = 15.0,
    hide_window: bool = True,
) -> subprocess.CompletedProcess[str]:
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
    stdout = list[str]()
    stderr = list[str]()

    def _read(stream: TextIO, buf: list[str]) -> None:
        with stream:
            for line in stream:
                buf.append(line)
                if on_output is not None and line.strip():
                    on_output(line.rstrip("\r\n"))

    readers = [
        threading.Thread(target=_read, args=pair, daemon=True)
        for pair in ((proc.stdout, stdout), (proc.stderr, stderr))
    ]
    for r in readers:
        r.start()
    deadline = (time.monotonic() + timeout) if timeout is not None else None
    last_hb = time.monotonic()
    timed_out = cancelled = False
    try:
        while proc.poll() is None:
            now = time.monotonic()
            if (cancel_event is not None and cancel_event.is_set()) or (deadline is not None and now >= deadline):
                cancelled = bool(cancel_event is not None and cancel_event.is_set())
                timed_out = not cancelled
                stop_child(proc)
                break
            if on_heartbeat is not None and (now - last_hb) >= heartbeat_s:
                last_hb = now
                on_heartbeat()
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.wait(timeout=0.2)
    except BaseException:
        stop_child(proc)
        raise
    for r in readers:
        r.join(timeout=2.0)
    out_s = "".join(stdout)
    err_s = "".join(stderr)
    if cancelled:
        return subprocess.CompletedProcess(cmd, 130, out_s, err_s)
    if timed_out:
        return subprocess.CompletedProcess(cmd, 124, out_s, f"{err_s}\nReadTimeout: timed out after {timeout}s")
    return subprocess.CompletedProcess(cmd, proc.returncode, out_s, err_s)

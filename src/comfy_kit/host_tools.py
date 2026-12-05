"""Executable discovery and process ownership on the machine running Kit."""

from __future__ import annotations

import contextlib
import os
import shutil
import socket
import subprocess
import sys
import sysconfig
from pathlib import Path
from typing import Protocol, TypedDict, cast

import psutil


def find_tool(name: str) -> str | None:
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


def is_port_open(port: int, host: str = "127.0.0.1", timeout: float = 0.8) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


class _ChildSession(TypedDict, total=False):
    creationflags: int
    start_new_session: bool


def child_session() -> _ChildSession:
    """Keep terminal interrupts with the Kit process that owns child cleanup."""
    if sys.platform == "win32":
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


class _ProcessWaiter(Protocol):
    def wait_procs(
        self, procs: list[psutil.Process], timeout: float, /
    ) -> tuple[list[psutil.Process], list[psutil.Process]]: ...


def stop_process_tree(process: psutil.Process) -> None:
    """Stop the proxy/CLI descendants before reaping their parent."""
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
    # types-psutil leaves wait_procs' timeout untyped.
    waiter = cast(_ProcessWaiter, psutil)
    _, alive = waiter.wait_procs(targets, 3)
    for target in alive:
        with contextlib.suppress(psutil.NoSuchProcess):
            target.kill()
    waiter.wait_procs(alive, 3)


def stop_child(proc: subprocess.Popen[str] | subprocess.Popen[bytes]) -> None:
    if proc.poll() is None:
        with contextlib.suppress(psutil.NoSuchProcess):
            stop_process_tree(psutil.Process(proc.pid))
        proc.wait(timeout=5)

"""OpenSSH key management and local port-forward tunnel lifecycle."""

from __future__ import annotations

import contextlib
import io
import os
import pathlib
import shlex
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable

import psutil

from comfy_kit.cloud.colab_runner import ColabCliError, exec_script, find_colab_exe, list_sessions
from comfy_kit.host_tools import child_session, find_tool, is_port_open, stop_child, stop_process_tree

_CLEAR_REMOTE_SSH_SCRIPT = """import os, signal, subprocess, time
out = subprocess.check_output(["ps", "-eo", "pid=,ppid=,comm=,args="], text=True)
rows = []
listener_pids = set()
for raw in out.splitlines():
    parts = raw.strip().split(None, 3)
    if len(parts) < 4:
        continue
    pid_s, ppid_s, comm, args = parts
    if not (pid_s.isdigit() and ppid_s.isdigit()):
        continue
    pid, ppid = int(pid_s), int(ppid_s)
    argv0 = args.split(None, 1)[0]
    if not (comm == "sshd" or argv0.endswith("/sshd") or args.startswith("sshd:")):
        continue
    is_listener = "[listener]" in args or "-D" in args.split()
    if is_listener:
        listener_pids.add(pid)
    rows.append((pid, ppid, args, is_listener))

workers = [
    pid
    for pid, ppid, args, is_listener in rows
    if not is_listener
    and pid not in listener_pids
    and (ppid in listener_pids or args.startswith("sshd:"))
]
for pid in workers:
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
if workers:
    time.sleep(0.5)
    for pid in workers:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
print(f"CLEARED_SSHD_WORKERS {len(workers)}")
"""


def ensure_ssh_key(key_path: pathlib.Path) -> pathlib.Path:
    """Create a dedicated empty-passphrase Ed25519 key for Colab if missing."""
    key_path.parent.mkdir(parents=True, exist_ok=True)
    if not key_path.exists():
        subprocess.run(
            [
                find_tool("ssh-keygen") or "ssh-keygen",
                "-t",
                "ed25519",
                "-f",
                str(key_path),
                "-N",
                "",
                "-C",
                "colab-cli",
            ],
            check=True,
        )
    return key_path


def check_ssh_key_unencrypted(key_path: pathlib.Path) -> bool:
    """Return True if the private key exists and decrypts cleanly with an empty passphrase."""
    if not key_path.exists():
        return False
    res = subprocess.run(
        [find_tool("ssh-keygen") or "ssh-keygen", "-y", "-P", "", "-f", str(key_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    return res.returncode == 0 and bool(res.stdout.strip())


def build_ssh_cmd(
    colab_exe: str,
    session: str,
    key_path: pathlib.Path,
    local_port: int,
    remote_port: int,
    *,
    connect_timeout: int,
) -> list[str]:
    ssh_exe = find_tool("ssh") or "ssh"
    proxy_args = [colab_exe, "ssh", "--proxy-mode", "-s", session, "--identity", str(key_path)]
    # ProxyCommand is reparsed by OpenSSH, then by the host command interpreter.
    if os.name == "nt":
        proxy_args[0] = pathlib.Path(colab_exe).as_posix()
        proxy_args[-1] = key_path.as_posix()
        proxy_cmd = subprocess.list2cmdline(proxy_args)
    else:
        proxy_cmd = shlex.join(proxy_args)
    proxy_cmd = proxy_cmd.replace("%", "%%")
    return [
        ssh_exe,
        "-N",
        "-L",
        f"{local_port}:127.0.0.1:{remote_port}",
        "-i",
        str(key_path),
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        f"ProxyCommand={proxy_cmd}",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        f"UserKnownHostsFile={os.devnull}",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        f"ConnectTimeout={connect_timeout}",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "root@colab-runtime",
    ]


def _iter_tunnel_processes() -> list[tuple[psutil.Process, str, int]]:
    entries: list[tuple[psutil.Process, str, int]] = []
    for process in psutil.process_iter():
        try:
            if process.name().lower() not in {"ssh", "ssh.exe"}:
                continue
            argv = process.cmdline()
            if not argv or argv[-1] != "root@colab-runtime" or "-L" not in argv:
                continue
            forward = argv[argv.index("-L") + 1].split(":")
            if len(forward) != 3 or forward[1] != "127.0.0.1":
                continue
            proxy = next((arg.removeprefix("ProxyCommand=") for arg in argv if arg.startswith("ProxyCommand=")), "")
            args = shlex.split(proxy.replace("%%", "%"))
            if len(args) >= 5 and args[1:4] == ["ssh", "--proxy-mode", "-s"]:
                entries.append((process, args[4], int(forward[0])))
        except (psutil.NoSuchProcess, psutil.AccessDenied, ValueError, IndexError):
            continue
    return entries


def discover_active_tunnels() -> dict[str, int]:
    """Return `{session_name: local_port}` for active Kit OpenSSH port forwards."""
    return {session_name: local_port for _proc, session_name, local_port in _iter_tunnel_processes()}


def stop_local_tunnels(port: int | None = None, session: str | None = None) -> int:
    """Close only Kit SSH forwards matching the requested port and session."""
    stopped = 0
    for process, tunnel_session, local_port in _iter_tunnel_processes():
        if port is not None and local_port != port:
            continue
        if session and tunnel_session != session:
            continue
        try:
            stop_process_tree(process)
            stopped += 1
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return stopped


def _is_ssh_slot_occupied(stderr_text: str) -> bool:
    lower = stderr_text.lower()
    return "429" in lower and any(marker in lower for marker in ("already-active", "session limit"))


def clear_remote_ssh_sessions(session: str) -> int:
    """Terminate orphaned remote sshd worker children without stopping the sshd listener daemon."""
    rc, out = exec_script(session, _CLEAR_REMOTE_SSH_SCRIPT, timeout=25.0, max_retries=4, stream=False)
    if rc != 0:
        raise ColabCliError(f"Failed clearing remote SSH sessions on '{session}' (exit {rc}):\n{out}")
    for line in reversed(out.splitlines()):
        if line.startswith("CLEARED_SSHD_WORKERS "):
            parts = line.split(None, 1)
            if len(parts) == 2 and parts[1].isdigit():
                return int(parts[1])
    return 0


def _drain_stderr(stream: object, tail: deque[str]) -> None:
    if not isinstance(stream, io.TextIOBase):
        return
    with contextlib.suppress(OSError, ValueError):
        for line in stream:
            tail.append(line)
            sys.stderr.write(line)
            sys.stderr.flush()


def _wait_stop(stop_event: threading.Event | None, delay: float = 0.0) -> bool:
    if stop_event is not None:
        return stop_event.wait(delay) if delay > 0 else stop_event.is_set()
    if delay > 0:
        time.sleep(delay)
    return False


def run_tunnel(
    session: str,
    key_path: pathlib.Path,
    local_port: int,
    remote_port: int,
    *,
    connect_timeout: int,
    startup_timeout: int,
    reconnect: bool = False,
    max_startup_retries: int = 5,
    on_ready: Callable[[int], None] | None = None,
    stop_event: threading.Event | None = None,
) -> int:
    colab_exe = find_colab_exe()
    ensure_ssh_key(key_path)
    if not check_ssh_key_unencrypted(key_path):
        print(
            f"[comfy-cloud] ERROR: SSH key {key_path} requires a passphrase or cannot be read.",
            file=sys.stderr,
        )
        return 1

    consecutive_failures = 0
    stale_429_clears = 0
    while not _wait_stop(stop_event):
        if is_port_open(local_port):
            print(f"[comfy-cloud] ERROR: Local port {local_port} is already in use.", file=sys.stderr)
            return 1

        cmd = build_ssh_cmd(colab_exe, session, key_path, local_port, remote_port, connect_timeout=connect_timeout)
        print(f"[comfy-cloud] Starting SSH tunnel for '{session}' -> http://127.0.0.1:{local_port}", flush=True)
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            **child_session(),
        )
        stderr_tail: deque[str] = deque(maxlen=40)
        err_thread: threading.Thread | None = None
        if isinstance(proc.stderr, io.TextIOBase):
            err_thread = threading.Thread(target=_drain_stderr, args=(proc.stderr, stderr_tail), daemon=True)
            err_thread.start()

        not_ready = False
        timed_out_rc: int | None = None
        try:
            # Let SSH report handshake failures itself. Also bound a stalled authentication.
            deadline = time.monotonic() + startup_timeout
            ready = False
            while time.monotonic() < deadline:
                if _wait_stop(stop_event):
                    return 0
                if proc.poll() is not None:
                    break
                if is_port_open(local_port):
                    ready = True
                    break
                if _wait_stop(stop_event, 0.4):
                    return 0

            if not ready:
                not_ready = True
                timed_out_rc = proc.poll()
            else:
                consecutive_failures = 0
                stale_429_clears = 0
                if on_ready is not None:
                    on_ready(local_port)
                print("[comfy-cloud] Tunnel active. Press Ctrl+C to close.", flush=True)
                # An unbounded subprocess wait on Windows delays Python's Ctrl+C handler.
                while (rc := proc.poll()) is None:
                    if _wait_stop(stop_event, 0.25):
                        return 0
                if rc == 0 and not reconnect:
                    return 0
                if not reconnect:
                    return rc
                print(f"[comfy-cloud] Tunnel exited (code {rc}); checking session '{session}'...", flush=True)
        except KeyboardInterrupt:
            print("\n[comfy-cloud] Closing tunnel...", flush=True)
            return 0
        finally:
            stop_child(proc)
            if err_thread is not None:
                err_thread.join(timeout=1.0)

        if _wait_stop(stop_event):
            return 0

        if not_ready:
            err_text = "".join(stderr_tail)
            if _is_ssh_slot_occupied(err_text) and stale_429_clears < 2:
                print(
                    f"[comfy-cloud] Remote SSH slot occupied (HTTP 429) on '{session}'; "
                    "clearing stale remote sshd session...",
                    file=sys.stderr,
                    flush=True,
                )
                try:
                    clear_remote_ssh_sessions(session)
                except (ColabCliError, OSError) as exc:
                    print(f"[comfy-cloud] Failed clearing stale remote sshd session: {exc}", file=sys.stderr)
                stale_429_clears += 1
                if _wait_stop(stop_event, 1.5):
                    return 0
                continue
            if timed_out_rc is None:
                print(
                    f"[comfy-cloud] SSH startup timed out after {startup_timeout}s for session '{session}'.",
                    file=sys.stderr,
                )
            else:
                print(
                    f"[comfy-cloud] SSH exited with code {timed_out_rc} before forwarding local port {local_port}.",
                    file=sys.stderr,
                )
            consecutive_failures += 1
            if not reconnect or consecutive_failures >= max_startup_retries:
                return 1

        if _wait_stop(stop_event, 3.0):
            return 0
        try:
            active = {s.name for s in list_sessions()}
            if session not in active:
                print(f"[comfy-cloud] Session '{session}' is no longer active; stopping reconnect.", file=sys.stderr)
                return 1
        except (ColabCliError, OSError) as exc:
            print(f"[comfy-cloud] Could not verify active sessions ({exc}); retrying tunnel...", file=sys.stderr)
    return 0

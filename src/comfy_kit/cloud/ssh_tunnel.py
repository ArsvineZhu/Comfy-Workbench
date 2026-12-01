"""OpenSSH key management and local port-forward tunnel lifecycle."""

from __future__ import annotations

import os
import pathlib
import shlex
import subprocess
import sys
import time
from collections.abc import Callable

import psutil

from comfy_kit.cloud.colab_runner import ColabCliError, find_colab_exe, list_sessions
from comfy_kit.host_tools import child_session, find_tool, is_port_open, stop_child, stop_process_tree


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


def stop_local_tunnels(port: int | None = None, session: str | None = None) -> int:
    """Close only Kit SSH forwards matching the requested port and session."""
    stopped = 0
    for process in psutil.process_iter():
        try:
            if process.name().lower() not in {"ssh", "ssh.exe"}:
                continue
            argv = process.cmdline()
            if not argv or argv[-1] != "root@colab-runtime" or "-L" not in argv:
                continue
            forward = argv[argv.index("-L") + 1].split(":")
            if len(forward) != 3 or forward[1] != "127.0.0.1" or (port is not None and forward[0] != str(port)):
                continue
            proxy = next((arg.removeprefix("ProxyCommand=") for arg in argv if arg.startswith("ProxyCommand=")), "")
            try:
                args = shlex.split(proxy.replace("%%", "%"))
            except ValueError:
                continue
            if len(args) < 5 or args[1:4] != ["ssh", "--proxy-mode", "-s"] or (session and args[4] != session):
                continue
            stop_process_tree(process)
            stopped += 1
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return stopped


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
    while True:
        if is_port_open(local_port):
            print(f"[comfy-cloud] ERROR: Local port {local_port} is already in use.", file=sys.stderr)
            return 1

        cmd = build_ssh_cmd(colab_exe, session, key_path, local_port, remote_port, connect_timeout=connect_timeout)
        print(f"[comfy-cloud] Starting SSH tunnel for '{session}' -> http://127.0.0.1:{local_port}", flush=True)
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, **child_session())

        try:
            # Let SSH report handshake failures itself. Also bound a stalled authentication.
            deadline = time.monotonic() + startup_timeout
            ready = False
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    break
                if is_port_open(local_port):
                    ready = True
                    break
                time.sleep(0.4)

            if not ready:
                rc = proc.poll()
                if rc is None:
                    print(
                        f"[comfy-cloud] SSH startup timed out after {startup_timeout}s for session '{session}'.",
                        file=sys.stderr,
                    )
                else:
                    print(
                        f"[comfy-cloud] SSH exited with code {rc} before forwarding local port {local_port}.",
                        file=sys.stderr,
                    )
                consecutive_failures += 1
                if not reconnect or consecutive_failures >= max_startup_retries:
                    return 1
            else:
                consecutive_failures = 0
                if on_ready is not None:
                    on_ready(local_port)
                print("[comfy-cloud] Tunnel active. Press Ctrl+C to close.", flush=True)
                # An unbounded subprocess wait on Windows delays Python's Ctrl+C handler.
                while (rc := proc.poll()) is None:
                    time.sleep(0.25)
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

        try:
            active = {s.name for s in list_sessions()}
            if session not in active:
                print(f"[comfy-cloud] Session '{session}' is no longer active; stopping reconnect.", file=sys.stderr)
                return 1
        except (ColabCliError, OSError) as exc:
            print(f"[comfy-cloud] Could not verify active sessions ({exc}); retrying tunnel...", file=sys.stderr)
        time.sleep(3.0)

"""OpenSSH key management and local port-forward tunnel lifecycle."""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import signal
import socket
import subprocess
import sys
import time
from collections.abc import Callable

from comfy_kit.cloud.colab_runner import ColabCliError, find_colab_exe, list_sessions
from comfy_kit.types import as_opt_list, as_opt_table, as_table


def ensure_ssh_key(key_path: pathlib.Path) -> pathlib.Path:
    """Create a dedicated empty-passphrase Ed25519 key for Colab if missing."""
    key_path.parent.mkdir(parents=True, exist_ok=True)
    if not key_path.exists():
        subprocess.run(
            ["ssh-keygen", "-t", "ed25519", "-f", str(key_path), "-N", "", "-C", "colab-cli"],
            check=True,
        )
    return key_path


def check_ssh_key_unencrypted(key_path: pathlib.Path) -> bool:
    """Return True if the private key exists and decrypts cleanly with an empty passphrase."""
    if not key_path.exists():
        return False
    res = subprocess.run(
        ["ssh-keygen", "-y", "-P", "", "-f", str(key_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    return res.returncode == 0 and bool(res.stdout.strip())


def is_port_open(port: int, host: str = "127.0.0.1", timeout: float = 0.8) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def build_ssh_cmd(
    colab_exe: str,
    session: str,
    key_path: pathlib.Path,
    local_port: int,
    remote_port: int,
) -> list[str]:
    ssh_exe = shutil.which("ssh") or "ssh"
    colab_fwd = str(colab_exe).replace("\\", "/")
    key_fwd = str(key_path).replace("\\", "/")
    proxy_cmd = f'"{colab_fwd}" ssh --proxy-mode -s {session} --identity "{key_fwd}"'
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
        "UserKnownHostsFile=NUL",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "root@colab-runtime",
    ]


def _tunnel_cmdline_matches(cmdline: str, port: int | None, session: str | None) -> bool:
    if "colab-runtime" not in cmdline:
        return False
    if port is not None and f"{port}:127.0.0.1:" not in cmdline and f"{port}:localhost:" not in cmdline:
        return False
    if session is not None and f"-s {session} " not in cmdline and f'-s {session}"' not in cmdline:
        return False
    return True


def stop_local_tunnels(port: int | None = None, session: str | None = None) -> int:
    """Stop only ssh processes forwarding `colab-runtime` (matching port/session if given).

    Tunnel cleanup is best-effort housekeeping before a session stop; it must never
    crash the caller, so a missing process tool simply means "nothing to clean up".
    """
    if os.name == "nt":
        return _stop_local_tunnels_windows(port, session)
    return _stop_local_tunnels_posix(port, session)


def _stop_local_tunnels_posix(port: int | None, session: str | None) -> int:
    try:
        res = subprocess.run(
            ["ps", "-eo", "pid=,args="],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except FileNotFoundError:
        return 0
    killed = 0
    for line in (res.stdout or "").splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        if pid == os.getpid():
            continue
        if not _tunnel_cmdline_matches(parts[1], port, session):
            continue
        try:
            os.kill(pid, signal.SIGTERM)
            killed += 1
        except (ProcessLookupError, PermissionError):
            pass
    return killed


def _stop_local_tunnels_windows(port: int | None, session: str | None) -> int:
    ps_cmd = (
        "Get-CimInstance Win32_Process -Filter \"Name='ssh.exe'\" "
        "| Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress"
    )
    try:
        res = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except FileNotFoundError:
        return 0
    raw = (res.stdout or "").strip()
    if res.returncode != 0 or not raw:
        return 0
    try:
        decoded: object = json.loads(raw)
    except json.JSONDecodeError:
        return 0

    rows: list[dict[str, object]]
    one = as_opt_table(decoded, "ssh_proc")
    if one is not None:
        rows = [one]
    else:
        many = as_opt_list(decoded)
        if many is None:
            return 0
        rows = [as_table(item, "ssh_proc") for item in many]

    killed = 0
    for proc in rows:
        pid = proc.get("ProcessId")
        cmdline_raw = proc.get("CommandLine")
        cmdline = cmdline_raw if isinstance(cmdline_raw, str) else ""
        if not _tunnel_cmdline_matches(cmdline, port, session):
            continue
        if isinstance(pid, int) and pid > 0:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, check=False)
            killed += 1
    return killed


def run_tunnel(
    session: str,
    key_path: pathlib.Path,
    local_port: int,
    remote_port: int,
    *,
    reconnect: bool = False,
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

    while True:
        if is_port_open(local_port):
            print(f"[comfy-cloud] ERROR: Local port {local_port} is already in use.", file=sys.stderr)
            return 1

        cmd = build_ssh_cmd(colab_exe, session, key_path, local_port, remote_port)
        print(f"[comfy-cloud] Starting SSH tunnel for '{session}' -> http://127.0.0.1:{local_port}", flush=True)
        proc = subprocess.Popen(cmd)

        try:
            deadline = time.time() + 25.0
            ready = False
            while time.time() < deadline:
                if proc.poll() is not None:
                    break
                if is_port_open(local_port):
                    ready = True
                    break
                time.sleep(0.4)

            if not ready:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=3)
                print(f"[comfy-cloud] Tunnel failed to open local port {local_port}.", file=sys.stderr)
                if not reconnect:
                    return 1
            else:
                if on_ready is not None:
                    on_ready(local_port)
                print("[comfy-cloud] Tunnel active. Press Ctrl+C to close.", flush=True)
                rc = proc.wait()
                if rc == 0 and not reconnect:
                    return 0
                if not reconnect:
                    return rc
                print(f"[comfy-cloud] Tunnel exited (code {rc}); checking session '{session}'...", flush=True)
        except KeyboardInterrupt:
            print("\n[comfy-cloud] Closing tunnel...", flush=True)
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
            return 0

        try:
            active = {s.name for s in list_sessions()}
            if session not in active:
                print(f"[comfy-cloud] Session '{session}' is no longer active; stopping reconnect.", file=sys.stderr)
                return 1
        except (ColabCliError, OSError) as exc:
            print(f"[comfy-cloud] Could not verify active sessions ({exc}); retrying tunnel...", file=sys.stderr)
        time.sleep(3.0)

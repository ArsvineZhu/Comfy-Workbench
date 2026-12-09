"""Simulated OpenSSH `-N -L` tunnel forwarding localhost traffic to MockComfyServer."""

from __future__ import annotations

import contextlib
import os
import re
import selectors
import socket
import sys
import threading
import time
from pathlib import Path
from typing import cast

_FORWARD_RE = re.compile(r"^(\d+):127\.0\.0\.1:(\d+)$")
_OVERRIDE_DIR = Path(__file__).resolve().parent / "py_override"


def _parse_local_port(argv: list[str]) -> int | None:
    for idx, arg in enumerate(argv):
        if arg == "-L" and idx + 1 < len(argv):
            matched = _FORWARD_RE.match(argv[idx + 1].strip())
            if matched:
                return int(matched.group(1))
        elif arg.startswith("-L"):
            matched = _FORWARD_RE.match(arg[2:].strip())
            if matched:
                return int(matched.group(1))
    return None


def _parse_identity_file(argv: list[str]) -> str | None:
    for idx, arg in enumerate(argv):
        if arg == "-i" and idx + 1 < len(argv):
            return argv[idx + 1].strip()
        if arg.startswith("-i") and len(arg) > 2:
            return arg[2:].strip()
    return None


def _proxy_pair(
    client: socket.socket,
    upstream: socket.socket,
    active_sockets: set[socket.socket],
    sockets_lock: threading.Lock,
) -> None:
    with sockets_lock:
        active_sockets.add(client)
        active_sockets.add(upstream)
    sel = selectors.DefaultSelector()
    sel.register(client, selectors.EVENT_READ, upstream)
    sel.register(upstream, selectors.EVENT_READ, client)
    try:
        while True:
            events = sel.select(timeout=0.5)
            for key, _ in events:
                src = cast(socket.socket, key.fileobj)
                dst = cast(socket.socket, key.data)
                try:
                    chunk = src.recv(65536)
                except OSError:
                    chunk = b""
                if not chunk:
                    return
                try:
                    dst.sendall(chunk)
                except OSError:
                    return
    finally:
        sel.close()
        with sockets_lock:
            active_sockets.discard(client)
            active_sockets.discard(upstream)
        for sock in (client, upstream):
            with contextlib.suppress(OSError):
                sock.close()


def _close_all(active_sockets: set[socket.socket], sockets_lock: threading.Lock) -> None:
    with sockets_lock:
        snapshot = list(active_sockets)
        active_sockets.clear()
    for sock in snapshot:
        with contextlib.suppress(OSError):
            sock.shutdown(socket.SHUT_RDWR)
        with contextlib.suppress(OSError):
            sock.close()


def main() -> int:
    sys.path.insert(0, str(_OVERRIDE_DIR))
    from workbench_worker import sim_state

    argv = sys.argv[1:]
    local_port = _parse_local_port(argv)
    key_path = _parse_identity_file(argv)

    sim_state.append_list_item(
        "tunnelInvocations",
        {
            "argv": argv,
            "localPort": local_port,
            "keyPath": key_path,
            "pid": os.getpid(),
        },
    )

    if key_path is not None and not Path(key_path).is_file():
        sys.stderr.write(
            f"Warning: Identity file {key_path} not accessible: No such file or directory.\n"
            "Permission denied (publickey).\n"
        )
        sys.stderr.flush()
        return 255

    if sim_state.consume_bool_flag("fail429Once"):
        sys.stderr.write("HTTP 429 Too Many Requests: already-active ssh session limit reached\n")
        sys.stderr.flush()
        return 255

    target_port_raw = os.environ.get("E2E_MOCK_COMFY_PORT", "").strip()
    if local_port is None or not target_port_raw.isdigit():
        sys.stderr.write(f"fake_ssh_tunnel missing -L port or E2E_MOCK_COMFY_PORT: argv={argv}\n")
        return 2
    target_port = int(target_port_raw)

    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.settimeout(0.25)
    active_sockets: set[socket.socket] = set()
    sockets_lock = threading.Lock()
    drop_deadline: float | None = None
    last_state_check = 0.0

    try:
        listener.bind(("127.0.0.1", local_port))
        listener.listen(32)
        while True:
            now = time.monotonic()
            if now - last_state_check >= 0.25:
                last_state_check = now
                drop_after = sim_state.as_float(sim_state.load_state().get("tunnelDropAfterSeconds"), 0.0)
                if drop_after > 0 and drop_deadline is None:
                    drop_deadline = now + drop_after
                elif drop_after <= 0:
                    drop_deadline = None

            if drop_deadline is not None and now >= drop_deadline:
                _close_all(active_sockets, sockets_lock)
                sys.stderr.write("client_loop: send disconnect: Connection reset (simulated drop)\n")
                sys.stderr.flush()
                return 255

            try:
                client, _ = listener.accept()
            except TimeoutError:
                continue
            try:
                upstream = socket.create_connection(("127.0.0.1", target_port), timeout=5.0)
            except OSError:
                client.close()
                continue
            threading.Thread(
                target=_proxy_pair,
                args=(client, upstream, active_sockets, sockets_lock),
                daemon=True,
            ).start()
    except OSError as exc:
        sys.stderr.write(f"fake_ssh_tunnel socket error: {exc}\n")
        return 1
    finally:
        _close_all(active_sockets, sockets_lock)
        listener.close()


if __name__ == "__main__":
    raise SystemExit(main())

"""Simulated OpenSSH `-N -L` tunnel forwarding localhost traffic to MockComfyServer."""

from __future__ import annotations

import contextlib
import os
import re
import selectors
import socket
import sys
import threading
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


def _proxy_pair(client: socket.socket, upstream: socket.socket) -> None:
    sel = selectors.DefaultSelector()
    sel.register(client, selectors.EVENT_READ, upstream)
    sel.register(upstream, selectors.EVENT_READ, client)
    try:
        while True:
            events = sel.select(timeout=1.0)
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
        for sock in (client, upstream):
            with contextlib.suppress(OSError):
                sock.close()


def main() -> int:
    sys.path.insert(0, str(_OVERRIDE_DIR))
    from workbench_worker import sim_state

    if sim_state.consume_bool_flag("fail429Once"):
        sys.stderr.write("HTTP 429 Too Many Requests: already-active ssh session limit reached\n")
        sys.stderr.flush()
        return 255

    local_port = _parse_local_port(sys.argv[1:])
    target_port_raw = os.environ.get("E2E_MOCK_COMFY_PORT", "").strip()
    if local_port is None or not target_port_raw.isdigit():
        sys.stderr.write(f"fake_ssh_tunnel missing -L port or E2E_MOCK_COMFY_PORT: argv={sys.argv[1:]}\n")
        return 2
    target_port = int(target_port_raw)

    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        listener.bind(("127.0.0.1", local_port))
        listener.listen(32)
        while True:
            client, _ = listener.accept()
            try:
                upstream = socket.create_connection(("127.0.0.1", target_port), timeout=5.0)
            except OSError:
                client.close()
                continue
            threading.Thread(target=_proxy_pair, args=(client, upstream), daemon=True).start()
    except OSError as exc:
        sys.stderr.write(f"fake_ssh_tunnel socket error: {exc}\n")
        return 1
    finally:
        listener.close()


if __name__ == "__main__":
    raise SystemExit(main())

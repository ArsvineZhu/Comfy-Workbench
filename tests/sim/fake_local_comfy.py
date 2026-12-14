"""Thin TCP/HTTP/WS forwarder acting as local ComfyUI `main.py`, proxying to MockComfyServer."""

from __future__ import annotations

import argparse
import contextlib
import os
import selectors
import socket
import sys
import threading
from typing import cast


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
            for key, _ in sel.select(timeout=0.5):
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
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8188)
    args, _ = parser.parse_known_args()

    target_port_raw = os.environ.get("E2E_MOCK_COMFY_PORT", "").strip()
    if not target_port_raw.isdigit():
        sys.stderr.write("fake_local_comfy requires E2E_MOCK_COMFY_PORT to forward to MockComfyServer.\n")
        return 2
    target_port = int(target_port_raw)

    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.settimeout(0.25)
    active_sockets: set[socket.socket] = set()
    sockets_lock = threading.Lock()
    try:
        listener.bind((args.listen, args.port))
        listener.listen(32)
        while True:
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
    except KeyboardInterrupt:
        return 0
    except OSError as exc:
        sys.stderr.write(f"fake_local_comfy socket error: {exc}\n")
        return 1
    finally:
        _close_all(active_sockets, sockets_lock)
        listener.close()


if __name__ == "__main__":
    raise SystemExit(main())

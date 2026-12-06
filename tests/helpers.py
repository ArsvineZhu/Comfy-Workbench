"""Shared helpers for `comfy-kit` unit tests."""

from __future__ import annotations

import pathlib
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import BaseServer
from typing import cast

from comfy_kit import manifest
from comfy_kit.types import KitConfig

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]


def load_default_cfg() -> KitConfig:
    return manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")


def as_dict(value: object) -> dict[str, object]:
    if not isinstance(value, dict):
        raise AssertionError(f"Expected dict, got {type(value).__name__}")
    raw = cast(dict[object, object], value)
    if not all(isinstance(key, str) for key in raw):
        raise AssertionError("Expected string keys in dict")
    return cast(dict[str, object], raw)


def as_list(value: object) -> list[object]:
    if not isinstance(value, list):
        raise AssertionError(f"Expected list, got {type(value).__name__}")
    return cast(list[object], value)


def start_http_server(handler_cls: type[BaseHTTPRequestHandler]) -> tuple[ThreadingHTTPServer, threading.Thread, str]:
    srv = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    thread, url = serve_http_server(srv)
    return srv, thread, url


def serve_http_server(server: ThreadingHTTPServer) -> tuple[threading.Thread, str]:
    # Every fixture shuts down its own server, so use a short idle shutdown poll.
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.025}, daemon=True)
    thread.start()
    return thread, f"http://127.0.0.1:{server.server_port}"


def stop_http_server(srv: BaseServer, thread: threading.Thread) -> None:
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=2.0)


def make_range_server(payload: bytes) -> tuple[ThreadingHTTPServer, threading.Thread, str]:
    class RangeHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            rng = self.headers.get("Range")
            if rng and rng.startswith("bytes="):
                start = int(rng.removeprefix("bytes=").split("-", 1)[0])
                body = payload[start:]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{len(payload) - 1}/{len(payload)}")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: object) -> None:
            _ = (format, args)

    srv, thread, base_url = start_http_server(RangeHandler)
    return srv, thread, f"{base_url}/model.safetensors"

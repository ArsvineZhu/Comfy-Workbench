"""Loopback HTTP server for ComfyStudio."""

from __future__ import annotations

import hmac
import json
import os
import sqlite3
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

from . import routes_compute, routes_core, routes_history, routes_lora
from .routes_core import StudioContext

_ORIGINS = {
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://127.0.0.1:5175",
    "http://localhost:5175",
}


class StudioServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port: int = 0, *, data_dir: Path | None = None, token: str | None = None) -> None:
        self.token = os.environ.get("COMFY_STUDIO_TOKEN", "") if token is None else token
        self.context = StudioContext(data_dir, self.token)
        super().__init__(("127.0.0.1", port), StudioHandler)


class StudioHandler(BaseHTTPRequestHandler):
    @property
    def studio_server(self) -> StudioServer:
        return cast(StudioServer, self.server)

    def log_message(self, format: str, *args: object) -> None:
        return

    def _headers(self, status: int, content_type: str, size: int, *, cache_control: str | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        if cache_control:
            self.send_header("Cache-Control", cache_control)
        origin = self.headers.get("Origin", "")
        if origin in _ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.end_headers()

    def _json(self, status: int, value: Any) -> None:
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self._headers(status, "application/json; charset=utf-8", len(data))
        self.wfile.write(data)

    def do_OPTIONS(self) -> None:
        self._headers(204, "text/plain", 0)

    def _handle(self, method: str) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parsed.path)
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        if path == "/health" and method == "GET":
            self._json(200, {"ok": True, "version": "0.3.0"})
            return
        if not path.startswith("/api/"):
            self._json(404, {"error": "Route not found"})
            return
        if self.studio_server.token:
            authorization = self.headers.get("Authorization", "")
            supplied = authorization[7:] if authorization.startswith("Bearer ") else ""
            is_media = (
                method == "GET"
                and path.startswith("/api/assets/")
                and (path.endswith("/image") or path.endswith("/mask"))
            )
            query_token = query.get("token", [""])[0] if is_media else ""
            if not (
                hmac.compare_digest(supplied, self.studio_server.token)
                or hmac.compare_digest(query_token, self.studio_server.token)
            ):
                self._json(401, {"error": "Unauthorized"})
                return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw_body: object = json.loads(self.rfile.read(length)) if length else {}
            if not isinstance(raw_body, dict):
                raise ValueError("Request body must be a JSON object")
            payload = cast(dict[str, Any], raw_body)
            if path.startswith("/api/lora/"):
                result: dict[str, Any] | tuple[bytes, str] = routes_lora.route(
                    self.studio_server.context, method, path, payload, query=query
                )
            elif path.startswith("/api/compute/"):
                result = routes_compute.route(self.studio_server.context, method, path, payload)
            elif path.startswith("/api/prompt-hub/"):
                result = routes_history.route(self.studio_server.context, method, path, payload)
            else:
                result = routes_core.route(self.studio_server.context, method, path, query, payload)
            if isinstance(result, tuple):
                content, mime = result
                self._headers(200, mime, len(content), cache_control="public, max-age=31536000, immutable")
                self.wfile.write(content)
            else:
                self._json(200, result)
        except (FileNotFoundError, NotImplementedError) as exc:
            self._json(404, {"error": str(exc)})
        except FileExistsError as exc:
            self._json(409, {"error": str(exc)})
        except (ValueError, KeyError, TypeError) as exc:
            self._json(400, {"error": str(exc)})
        except (OSError, RuntimeError, sqlite3.Error, ImportError) as exc:
            self._json(500, {"error": str(exc)})

    def do_GET(self) -> None:
        self._handle("GET")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_DELETE(self) -> None:
        self._handle("DELETE")


def serve(port: int = 0, *, data_dir: Path | None = None, token: str | None = None) -> None:
    server = StudioServer(port, data_dir=data_dir, token=token)
    print(f"http://127.0.0.1:{server.server_port}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()

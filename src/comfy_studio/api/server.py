"""Loopback HTTP server, static SPA host, and SSE streamer for Comfy Workbench (Studio and Hub)."""

from __future__ import annotations

import hmac
import json
import mimetypes
import os
import queue
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

from comfy_kit import __version__
from comfy_kit.manifest import find_repo_root
from comfy_studio.db import DbError
from comfy_studio.studio.types import StudioApiError

from . import routes_compute, routes_core, routes_history, routes_lora, routes_studio
from .routes_core import StudioContext

_ORIGINS = {
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://127.0.0.1:5175",
    "http://localhost:5175",
}

_MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
}


def _default_web_root() -> Path | None:
    try:
        candidate = find_repo_root() / "apps" / "desktop" / "dist"
        return candidate if candidate.is_dir() else None
    except FileNotFoundError:
        return None


class StudioServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(
        self,
        port: int = 0,
        *,
        host: str = "127.0.0.1",
        data_dir: Path | None = None,
        token: str | None = None,
        web_root: Path | None = None,
    ) -> None:
        self.token = os.environ.get("COMFY_STUDIO_TOKEN", "") if token is None else token
        if host != "127.0.0.1" and not self.token:
            raise ValueError("COMFY_STUDIO_TOKEN is required when binding outside 127.0.0.1")
        self.web_root = web_root if web_root is not None else _default_web_root()
        self.context = StudioContext(data_dir, self.token)
        super().__init__((host, port), StudioHandler)
        self.context.batches.start()

    def server_close(self) -> None:
        self.context.close()
        super().server_close()


class StudioHandler(BaseHTTPRequestHandler):
    _started_at: float | None = None

    @property
    def studio_server(self) -> StudioServer:
        return cast(StudioServer, self.server)

    def log_message(self, format: str, *args: object) -> None:
        return

    def _headers(
        self,
        status: int,
        content_type: str,
        size: int,
        *,
        cache_control: str | None = None,
        extra_headers: list[tuple[str, str]] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        if self._started_at is not None:
            duration_ms = (time.perf_counter() - self._started_at) * 1000
            self.send_header("Server-Timing", f"workbench;dur={duration_ms:.2f}")
        if cache_control:
            self.send_header("Cache-Control", cache_control)
        if extra_headers:
            for name, value in extra_headers:
                self.send_header(name, value)
        self.send_header("Vary", "Origin")
        origin = self.headers.get("Origin", "")
        if origin in _ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Timing-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.end_headers()

    def _json(self, status: int, value: Any) -> None:
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self._headers(status, "application/json; charset=utf-8", len(data))
        self.wfile.write(data)

    def _authorized(self, method: str, path: str, query: dict[str, list[str]]) -> bool:
        expected = self.studio_server.token
        if not expected:
            return True
        authorization = self.headers.get("Authorization", "")
        supplied = authorization[7:] if authorization.startswith("Bearer ") else ""
        if hmac.compare_digest(supplied, expected):
            return True
        cookie_hdr = self.headers.get("Cookie", "")
        if cookie_hdr:
            jar = SimpleCookie()
            jar.load(cookie_hdr)
            morsel = jar.get("comfy_studio_token")
            if morsel is not None and hmac.compare_digest(morsel.value, expected):
                return True
        allow_query = method == "GET" and (
            (
                path.startswith("/api/assets/")
                and (path.endswith("/image") or path.endswith("/thumb") or path.endswith("/mask"))
            )
            or path
            in {
                "/api/studio/events",
                "/api/studio/media/view",
                "/api/studio/media/thumb",
                "/api/studio/media/model-preview",
            }
        )
        query_token = query.get("token", [""])[0] if allow_query else ""
        return bool(query_token and hmac.compare_digest(query_token, expected))

    def _serve_sse(self) -> None:
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        origin = self.headers.get("Origin", "")
        if origin in _ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
        self.end_headers()
        bridge = self.studio_server.context.comfy_bridge
        sub_q = bridge.subscribe()
        try:
            self.wfile.write(b": connected\n\n")
            initial = json.dumps({"type": "instance", "data": bridge.resolve_instances()}, ensure_ascii=False)
            self.wfile.write(f"event: comfy\ndata: {initial}\n\n".encode())
            self.wfile.flush()
            while True:
                try:
                    msg = sub_q.get(timeout=15.0)
                    self.wfile.write(f"event: comfy\ndata: {msg}\n\n".encode())
                except queue.Empty:
                    self.wfile.write(b": ping\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            bridge.unsubscribe(sub_q)

    def _serve_static(self, path: str, query: dict[str, list[str]]) -> None:
        expected = self.studio_server.token
        q_tok = query.get("token", [""])[0]
        if expected and q_tok and hmac.compare_digest(q_tok, expected):
            self.send_response(302)
            self.send_header("Location", path or "/")
            self.send_header("Set-Cookie", f"comfy_studio_token={expected}; HttpOnly; SameSite=Strict; Path=/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        web_root = self.studio_server.web_root
        if web_root is None or not web_root.is_dir():
            self._json(404, {"error": "Web UI build not found"})
            return
        root = web_root.resolve()
        rel = path.lstrip("/")
        if not rel:
            rel = "index.html"
        target = (root / rel).resolve()
        if target.is_relative_to(root) and target.is_file():
            suffix = target.suffix.lower()
            mime = _MIME_OVERRIDES.get(suffix) or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            cache = "public, max-age=31536000, immutable" if "/assets/" in path else "no-cache"
            data = target.read_bytes()
            self._headers(200, mime, len(data), cache_control=cache)
            self.wfile.write(data)
            return

        if not path.startswith("/assets/") and "." not in Path(path).name:
            index = root / "index.html"
            if index.is_file():
                data = index.read_bytes()
                self._headers(200, "text/html; charset=utf-8", len(data), cache_control="no-cache")
                self.wfile.write(data)
                return

        self._json(404, {"error": "File not found"})

    def do_OPTIONS(self) -> None:
        self._headers(204, "text/plain", 0)

    def _handle(self, method: str) -> None:
        self._started_at = time.perf_counter()
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parsed.path)
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        if path == "/health" and method == "GET":
            self._json(200, {"ok": True, "version": __version__})
            return
        if not path.startswith("/api/"):
            if method == "GET":
                self._serve_static(path, query)
                return
            self._json(404, {"error": "Route not found"})
            return
        if not self._authorized(method, path, query):
            self._json(401, {"error": "Unauthorized"})
            return
        if path == "/api/studio/events" and method == "GET":
            self._serve_sse()
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0:
                raise ValueError("Invalid Content-Length")
            content_type = self.headers.get_content_type()
            binary = content_type == "application/octet-stream" or content_type.startswith("image/")
            if method == "POST" and (
                path in {"/api/assets/import", "/api/studio/media/upload"}
                or (path == "/api/vision/workspace" and binary)
            ):
                if not binary:
                    self._json(415, {"error": "Expected a binary image upload"})
                    return
                asset = self.studio_server.context.import_stream(self.rfile, length)
                if path != "/api/studio/media/upload":
                    if path == "/api/vision/workspace":
                        asset = self.studio_server.context.add_vision_asset(str(asset["sha256"]))
                    self._json(200, {"asset": asset})
                    return
                payload = {"sha256": asset["sha256"]}
            else:
                raw_bytes = self.rfile.read(length) if length else b""
                raw_body: object = json.loads(raw_bytes) if raw_bytes else {}
                if not isinstance(raw_body, dict):
                    raise ValueError("Request body must be a JSON object")
                payload = cast(dict[str, Any], raw_body)

            if path.startswith("/api/studio/"):
                result: dict[str, Any] | tuple[bytes, str] = routes_studio.route(
                    self.studio_server.context, method, path, query, payload
                )
            elif path.startswith("/api/lora/"):
                result = routes_lora.route(self.studio_server.context, method, path, payload, query=query)
            elif path.startswith("/api/compute/"):
                result = routes_compute.route(self.studio_server.context, method, path, payload)
            elif path.startswith("/api/history/"):
                result = routes_history.route(self.studio_server.context, method, path, payload)
            else:
                result = routes_core.route(self.studio_server.context, method, path, query, payload)

            if isinstance(result, tuple):
                content, mime = result
                immutable = (path.startswith("/api/assets/") and path.endswith(("/image", "/thumb"))) or (
                    path == "/api/studio/media/thumb" and bool(query.get("v", [""])[0]) and not query.get("instance")
                )
                cache_hdr = "public, max-age=31536000, immutable" if immutable else "private, max-age=300"
                if path.startswith("/api/assets/") and path.endswith("/mask"):
                    cache_hdr = "private, no-cache"
                self._headers(200, mime, len(content), cache_control=cache_hdr)
                self.wfile.write(content)
            else:
                self._json(200, result)
        except StudioApiError as exc:
            self._json(exc.status, exc.to_payload())
        except (FileNotFoundError, NotImplementedError) as exc:
            self._json(404, {"error": str(exc)})
        except FileExistsError as exc:
            self._json(409, {"error": str(exc)})
        except (ValueError, KeyError, TypeError) as exc:
            self._json(400, {"error": str(exc)})
        except (OSError, RuntimeError, DbError, ImportError) as exc:
            self._json(500, {"error": str(exc)})

    def do_GET(self) -> None:
        self._handle("GET")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_PUT(self) -> None:
        self._handle("PUT")

    def do_DELETE(self) -> None:
        self._handle("DELETE")


def serve(
    port: int = 0,
    *,
    host: str = "127.0.0.1",
    data_dir: Path | None = None,
    token: str | None = None,
    web_root: Path | None = None,
    open_browser: bool = False,
    desktop_sidecar: bool = False,
) -> None:
    if desktop_sidecar and (host != "127.0.0.1" or not token or open_browser):
        raise ValueError("Desktop service requires a loopback address, a token, and a parent process.")
    server = StudioServer(port, host=host, data_dir=data_dir, token=token, web_root=web_root)
    display_host = "127.0.0.1" if host == "0.0.0.0" else host  # noqa: S104 - normalize bind-all to loopback
    url = f"http://{display_host}:{server.server_port}"
    try:
        if desktop_sidecar:
            stdin_fd = sys.stdin.fileno()

            def watch_parent() -> None:
                try:
                    while os.read(stdin_fd, 4096):
                        pass
                finally:
                    server.shutdown()

            print(json.dumps({"event": "ready", "port": server.server_port}), flush=True)
            threading.Thread(target=watch_parent, name="desktop-parent", daemon=True).start()
        else:
            print(url, flush=True)
        if open_browser:
            open_url = f"{url}/#token={server.token}" if server.token else f"{url}/"
            _ = webbrowser.open(open_url)
        _ = server.context.compute.restore_tunnel_in_background()
        server.serve_forever()
    finally:
        server.server_close()

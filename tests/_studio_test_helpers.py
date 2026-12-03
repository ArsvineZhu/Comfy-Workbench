"""Shared test fixtures and mock ComfyUI server for ComfyStudio API tests."""

from __future__ import annotations

import base64
import io
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, ClassVar, cast

from PIL import Image

from comfy_studio.api.server import StudioServer


def sample_png_bytes(size: tuple[int, int] = (32, 24), color: tuple[int, int, int] = (220, 40, 70)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, format="PNG")
    return out.getvalue()


class FakeComfyServer(BaseHTTPRequestHandler):
    """Combined mock ComfyUI + PromptIDE HTTP server for loopback tests."""

    graph: ClassVar[dict[str, Any]] = {}
    imports: ClassVar[list[dict[str, Any]]] = []

    def log_message(self, format: str, *args: object) -> None:
        return

    def _reply_json(self, value: object) -> None:
        data = json.dumps(value).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/prompt":
            type(self).graph = body["prompt"]
            self._reply_json({"prompt_id": "run-1"})
            return
        if self.path == "/prompt-ide/ax/import-yaml":
            type(self).imports.append(body)
            self._reply_json({"ok": True, "workId": "work-pushed"})
            return
        type(self).imports.append(body)
        self._reply_json({"ok": True, "workId": "work-1"})

    def do_GET(self) -> None:
        if self.path.startswith("/history/"):
            self._reply_json({"run-1": {"outputs": {"8": {"images": [{"filename": "out.png", "type": "output"}]}}}})
        elif self.path.startswith("/prompt-ide/works?"):
            self._reply_json({"ok": True, "data": {"items": [{"id": "w1"}]}})
        elif self.path == "/prompt-ide/works/w1":
            self._reply_json(
                {
                    "ok": True,
                    "data": {
                        "updatedAt": "2026-12-01T10:00:00Z",
                        "freeze": {
                            "positive": "masterpiece, silver hair",
                            "negative": "lowres",
                            "document": {"id": "w1", "title": "Synced Work", "notes": "cloud"},
                        },
                    },
                }
            )
        elif self.path.startswith("/prompt-ide/runs?"):
            self._reply_json({"ok": True, "data": {"items": [{"submissionId": "sub-1"}]}})
        elif self.path == "/prompt-ide/runs/sub-1":
            self._reply_json(
                {
                    "ok": True,
                    "data": {
                        "submissionId": "sub-1",
                        "workflowId": "wf-main",
                        "state": "succeeded",
                        "createdAt": "2026-12-01T10:01:00Z",
                        "updatedAt": "2026-12-01T10:02:00Z",
                        "documents": [
                            {
                                "nodeExecutionId": "10",
                                "freeze": {
                                    "document": {"title": "Cloud Shot"},
                                    "positive": "base pos",
                                    "negative": "base neg",
                                },
                            }
                        ],
                        "actualPrompt": {"10": {"inputs": {"positive": "actual pos", "negative": "actual neg"}}},
                        "outputs": [
                            {
                                "filename": "render.png",
                                "subfolder": "",
                                "type": "output",
                                "nodeExecutionId": "8",
                                "cached": False,
                            }
                        ],
                    },
                }
            )
        elif self.path.startswith("/view?"):
            img = sample_png_bytes((24, 24), (60, 120, 220))
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(img)))
            self.end_headers()
            self.wfile.write(img)
        else:
            self._reply_json({})


class StudioTestCase(unittest.TestCase):
    """Base TestCase managing an ephemeral StudioServer with Bearer auth helpers."""

    STUDIO_TOKEN: ClassVar[str] = "secret"

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = StudioServer(0, data_dir=Path(self.tmp.name), token=self.STUDIO_TOKEN)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_http_server, self.server, self.thread)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    @staticmethod
    def stop_http_server(server: ThreadingHTTPServer, thread: threading.Thread) -> None:
        server.shutdown()
        server.server_close()
        thread.join()

    def start_http_server(self, handler_cls: type[BaseHTTPRequestHandler]) -> str:
        srv = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        self.addCleanup(self.stop_http_server, srv, th)
        return f"http://127.0.0.1:{srv.server_port}"

    def request(
        self,
        path: str,
        data: dict[str, Any] | None = None,
        *,
        method: str | None = None,
        auth: bool = True,
        origin: str | None = None,
    ) -> tuple[int, bytes, Message[str, str]]:
        headers = {"Content-Type": "application/json"}
        if auth:
            headers["Authorization"] = f"Bearer {self.STUDIO_TOKEN}"
        if origin:
            headers["Origin"] = origin
        req = urllib.request.Request(
            self.url + path,
            data=json.dumps(data).encode("utf-8") if data is not None else None,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, resp.read(), resp.headers
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read(), err.headers

    def call(self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None) -> dict[str, Any]:
        status, raw, _ = self.request(path, data, method=method)
        self.assertEqual(status, 200, raw.decode(errors="replace"))
        return cast(dict[str, Any], json.loads(raw))

    def call_raw(
        self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None
    ) -> tuple[int, bytes]:
        status, raw, _ = self.request(path, data, method=method)
        return status, raw

    def call_status(self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None) -> int:
        status, _raw, _ = self.request(path, data, method=method)
        return status

    def import_sample_image(
        self,
        *,
        filename: str = "sample.png",
        size: tuple[int, int] = (32, 24),
        color: tuple[int, int, int] = (220, 40, 70),
    ) -> dict[str, Any]:
        payload = {"imageBase64": base64.b64encode(sample_png_bytes(size, color)).decode(), "filename": filename}
        return cast(dict[str, Any], self.call("/api/assets/import", payload)["asset"])

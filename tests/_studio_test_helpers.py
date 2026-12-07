"""Shared test fixtures and mock ComfyUI server for Comfy Workbench API tests."""

from __future__ import annotations

import io
import json
import os
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, ClassVar, cast
from unittest.mock import patch

from PIL import Image

from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_studio.api.server import StudioServer
from helpers import serve_http_server, stop_http_server


def sample_png_bytes(size: tuple[int, int] = (32, 24), color: tuple[int, int, int] = (220, 40, 70)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, format="PNG")
    return out.getvalue()


class FakeComfyServer(BaseHTTPRequestHandler):
    """Mock ComfyUI execution backend for loopback API & Studio tests."""

    graph: ClassVar[dict[str, Any]] = {}
    job_status: ClassVar[str] = "completed"
    last_prompt_id: ClassVar[str] = ""
    preview_method: ClassVar[str] = ""
    drop_prompt_response: ClassVar[bool] = False
    failed_downloads: ClassVar[int] = 0
    uploads: ClassVar[list[str]] = []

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
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0") or 0))
        if self.path == "/prompt":
            body = json.loads(raw)
            cls = type(self)
            cls.graph = body["prompt"]
            cls.last_prompt_id = body["prompt_id"]
            cls.preview_method = body["extra_data"]["preview_method"]
            if cls.drop_prompt_response:
                self.close_connection = True
                return
            self._reply_json({"prompt_id": cls.last_prompt_id, "number": 1})
            return
        if self.path == f"/api/jobs/{type(self).last_prompt_id}/cancel":
            type(self).job_status = "missing" if type(self).job_status == "pending" else "cancelled"
            self._reply_json({"cancelled": True})
            return
        if self.path == "/upload/image":
            type(self).uploads.append("uploaded.png")
            self._reply_json({"name": "uploaded.png", "subfolder": "studio", "type": "input"})
            return
        self._reply_json({})

    def do_GET(self) -> None:
        if self.path == "/system_stats":
            self._reply_json(
                {
                    "system": {"comfyui_version": "0.46.0"},
                    "devices": [{"name": "NVIDIA GeForce RTX 4090", "vram_total": 24 * 1024**3}],
                }
            )
        elif self.path == "/object_info":
            self._reply_json(
                {
                    "PromptIDE": {"input": {"required": {"positive": ["STRING"], "negative": ["STRING"]}}},
                    "CheckpointLoaderSimple": {
                        "input": {
                            "required": {"ckpt_name": [["waiIllustriousSDXL_v170.safetensors", "noobai.safetensors"]]}
                        }
                    },
                    "LoraLoader": {"input": {"required": {"lora_name": [["style.safetensors", "char.safetensors"]]}}},
                    "LoadImage": {"input": {"required": {"image": [["example.png"]]}}},
                }
            )
        elif self.path == "/queue":
            self._reply_json({"queue_running": [], "queue_pending": []})
        elif self.path == f"/api/jobs/{type(self).last_prompt_id}":
            if type(self).job_status == "missing":
                self.send_error(404)
                return
            self._reply_json(
                {
                    "status": type(self).job_status,
                    "priority": 1,
                    "outputs": {"8": {"images": [{"filename": "out.png", "subfolder": "", "type": "output"}]}},
                }
            )
        elif self.path.startswith("/history/run-1") or self.path.startswith("/history?"):
            entry = {"outputs": {"8": {"images": [{"filename": "out.png", "subfolder": "", "type": "output"}]}}}
            self._reply_json({"run-1": entry})
        elif self.path.startswith("/view?"):
            if type(self).failed_downloads:
                type(self).failed_downloads -= 1
                self.send_error(503)
                return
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
        self.enterContext(patch("comfy_studio.api.runtime_bridge.list_sessions", return_value=[]))
        self.enterContext(patch("comfy_studio.api.runtime_bridge.discover_active_tunnels", return_value={}))
        self.enterContext(
            patch("comfy_studio.api.runtime_bridge.request_json", side_effect=ConnectionError("Offline test runtime"))
        )
        self.enterContext(
            patch("comfy_kit.cloud.colab_runner.get_usage", side_effect=ColabCliError("Offline test runtime"))
        )
        self.server = StudioServer(0, data_dir=Path(self.tmp.name), token=self.STUDIO_TOKEN)
        self.url = self.use_http_server(self.server)

    def use_http_server(self, server: ThreadingHTTPServer) -> str:
        thread, url = serve_http_server(server)
        self.addCleanup(stop_http_server, server, thread)
        return url

    def start_http_server(self, handler_cls: type[BaseHTTPRequestHandler]) -> str:
        return self.use_http_server(ThreadingHTTPServer(("127.0.0.1", 0), handler_cls))

    def request(
        self,
        path: str,
        data: dict[str, Any] | bytes | None = None,
        *,
        method: str | None = None,
        auth: bool = True,
        origin: str | None = None,
    ) -> tuple[int, bytes, Message[str, str]]:
        headers = {"Content-Type": "application/octet-stream" if isinstance(data, bytes) else "application/json"}
        if auth:
            headers["Authorization"] = f"Bearer {self.STUDIO_TOKEN}"
        if origin:
            headers["Origin"] = origin
        req = urllib.request.Request(
            self.url + path,
            data=data if isinstance(data, bytes) else json.dumps(data).encode("utf-8") if data is not None else None,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                return resp.status, resp.read(), resp.headers
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read(), err.headers

    def call(
        self, path: str, data: dict[str, Any] | bytes | None = None, *, method: str | None = None
    ) -> dict[str, Any]:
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
        return cast(dict[str, Any], self.call("/api/assets/import", sample_png_bytes(size, color))["asset"])

    def wait_for_batch_state(self, batch_id: str, *states: str) -> dict[str, Any]:
        deadline = time.monotonic() + 12.0
        while True:
            batch = self.call(f"/api/studio/batches/{batch_id}")
            item = cast(dict[str, Any], batch["items"][0])
            if item["status"] in states or time.monotonic() >= deadline:
                self.assertIn(item["status"], states, str(item))
                return item
            time.sleep(0.05)

    def complete_workflow(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        batch_id = str(self.call(path, body)["id"])
        _ = self.wait_for_batch_state(batch_id, "completed")
        return self.call(f"/api/history/runs/{batch_id}")

    def setup_mock_comfy_root(self, dirname: str = "mock_comfy") -> Path:
        """Create a mock ComfyUI root, bind `COMFY_KIT_LOCAL`, and stub out instance discovery."""
        comfy_dir = Path(self.tmp.name) / dirname
        (comfy_dir / "output").mkdir(parents=True, exist_ok=True)
        (comfy_dir / "input").mkdir(parents=True, exist_ok=True)
        (comfy_dir / "models" / "loras").mkdir(parents=True, exist_ok=True)
        (comfy_dir / "models" / "checkpoints").mkdir(parents=True, exist_ok=True)
        (comfy_dir / "user" / "default" / "workflows").mkdir(parents=True, exist_ok=True)
        local_toml = Path(self.tmp.name) / "local.toml"
        escaped_root = str(comfy_dir).replace("\\", "\\\\")
        local_toml.write_text(f'[local]\ncomfy_root = "{escaped_root}"\n', encoding="utf-8")
        env_patch = patch.dict(os.environ, {"COMFY_KIT_LOCAL": str(local_toml)})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        inst_patch = patch("comfy_studio.api.runtime_bridge.instances", return_value=[])
        inst_patch.start()
        self.addCleanup(inst_patch.stop)
        return comfy_dir

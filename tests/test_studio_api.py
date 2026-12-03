"""Loopback integration tests for the ComfyStudio API."""

from __future__ import annotations

import base64
import io
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from dataclasses import dataclass
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar, cast
from unittest.mock import patch

import numpy as np
from PIL import Image

from comfy_studio.api.server import StudioServer
from comfy_studio.cli import parser


def png_bytes() -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (32, 24), (220, 40, 70)).save(out, format="PNG")
    return out.getvalue()


class FakeComfy(BaseHTTPRequestHandler):
    graph: ClassVar[dict[str, Any]] = {}
    imports: ClassVar[list[dict[str, Any]]] = []

    def log_message(self, format: str, *args: object) -> None:
        return

    def reply(self, value: object) -> None:
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/prompt":
            type(self).graph = body["prompt"]
            self.reply({"prompt_id": "run-1"})
        else:
            type(self).imports.append(body)
            self.reply({"ok": True, "workId": "work-1"})

    def do_GET(self) -> None:
        if self.path.startswith("/history/"):
            self.reply({"run-1": {"outputs": {"8": {"images": [{"filename": "out.png", "type": "output"}]}}}})
        elif self.path.startswith("/view?"):
            data = png_bytes()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            self.reply({})


class ApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = StudioServer(0, data_dir=Path(self.tmp.name), token="secret")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop, self.server, self.thread)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    @staticmethod
    def stop(server: ThreadingHTTPServer, thread: threading.Thread) -> None:
        server.shutdown()
        server.server_close()
        thread.join()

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
            headers["Authorization"] = "Bearer secret"
        if origin:
            headers["Origin"] = origin
        request = urllib.request.Request(
            self.url + path,
            data=json.dumps(data).encode() if data is not None else None,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, response.read(), response.headers
        except urllib.error.HTTPError as error:
            with error:
                return error.code, error.read(), error.headers

    def call(self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None) -> dict[str, Any]:
        status, raw, _ = self.request(path, data, method=method)
        self.assertEqual(status, 200, raw.decode(errors="replace"))
        return cast(dict[str, Any], json.loads(raw))

    def import_image(self) -> dict[str, Any]:
        return cast(
            dict[str, Any],
            self.call(
                "/api/assets/import", {"imageBase64": base64.b64encode(png_bytes()).decode(), "filename": "sample.png"}
            )["asset"],
        )

    def test_desktop_launch_arguments_and_models(self) -> None:
        args = parser().parse_args(
            ["serve", "--host", "127.0.0.1", "--port", "8765", "--token-env", "COMFY_STUDIO_TOKEN"]
        )
        self.assertEqual((args.port, args.token_env), (8765, "COMFY_STUDIO_TOKEN"))
        models = self.call("/api/models/status")["models"]
        self.assertEqual({item["id"] for item in models}, {"pixai_onnx", "pixai_config", "tag_translations", "u2net"})
        self.assertIn("expectedBytes", models[0])
        with patch.object(
            self.server.context.model_store, "download", return_value=self.server.context.model_store.status_all()[0]
        ):
            self.assertTrue(self.call("/api/models/download", {"id": "pixai_onnx"})["ok"])

    def test_health_auth_cors_and_assets(self) -> None:
        status, raw, _ = self.request("/health", auth=False)
        self.assertEqual((status, json.loads(raw)), (200, {"ok": True, "version": "0.3.0"}))
        self.assertEqual(self.request("/api/assets", auth=False)[0], 401)
        status, _, headers = self.request("/api/assets", method="OPTIONS", auth=False, origin="tauri://localhost")
        self.assertEqual(status, 204)
        self.assertEqual(headers["Access-Control-Allow-Origin"], "tauri://localhost")
        info = self.call("/api/system/info")
        self.assertEqual(Path(info["dataDir"]).resolve(), Path(self.tmp.name).resolve())
        updated = self.call("/api/system/settings", {"visionCompute": "local", "defaultGpu": "A100"})["settings"]
        self.assertEqual((updated["visionCompute"], updated["defaultGpu"]), ("local", "A100"))
        self.assertEqual(self.request("/api/system/settings", {"visionCompute": "invalid"})[0], 400)
        self.call("/api/system/settings", {"visionCompute": "auto", "defaultGpu": "L4"})
        asset = self.import_image()
        sha = asset["sha256"]
        self.assertEqual((asset["width"], asset["height"], asset["mimeType"]), (32, 24, "image/png"))
        self.assertTrue(asset["sourcePath"].startswith("assets/blobs/"))
        self.assertEqual(self.call("/api/assets")["assets"][0]["sha256"], sha)
        self.assertEqual(self.request(asset["imageUrl"], auth=False)[1], png_bytes())
        self.assertEqual(self.request(f"/api/assets/{sha}/image?token=bad", auth=False)[0], 401)
        self.assertEqual(self.request("/api/assets/not-a-hash")[0], 400)
        self.assertTrue(self.call(f"/api/assets/{sha}", method="DELETE")["ok"])
        self.assertEqual(self.request(asset["imageUrl"])[0], 404)
        self.assertFalse(Path(asset["resolvedPath"]).exists())

    def test_vision_and_search(self) -> None:
        asset = self.import_image()

        @dataclass
        class Hit:
            tag: str = "red_hair"
            chinese: str = "红发"
            is_nsfw: bool = False

        def annotate(_category: str, _tag: str) -> SimpleNamespace:
            return SimpleNamespace(chinese="红发", is_nsfw=False)

        def search(_query: str, limit: int = 30) -> list[Hit]:
            return [Hit()][:limit]

        translator = SimpleNamespace(annotate=annotate, search=search)
        with (
            patch.object(self.server.context, "translator", return_value=translator),
            patch.object(self.server.context.model_store, "resolve_path", return_value=Path("model")),
            patch("comfy_studio.api.routes_core.run_colab_vision_batch", side_effect=RuntimeError("no cloud")),
            patch("comfy_studio.vision.pixai_onnx.PixaiOnnxTagger") as tagger,
        ):
            tagger.return_value.tag_raw.return_value = {"general": {"red_hair": 0.8, "low": 0.05}}
            detail = self.call(f"/api/vision/analyze/{asset['sha256']}", {"useSubjectMask": False, "colorCount": 3})
            self.assertEqual(detail["tags"][0]["chinese"], "红发")
            self.assertEqual(len(detail["tags"]), 1)
            self.assertEqual(detail["palette"]["averageHex"], "#DC2846")
            self.assertEqual(detail["compute"]["backend"], "local")
            self.assertEqual(self.call("/api/vision/tags/search?q=red")["items"][0]["tag"], "red_hair")
            from comfy_studio.vision.u2net import SubjectMask

            with patch("comfy_studio.vision.u2net.U2NetExtractor") as extractor:
                extractor.return_value.extract.return_value = SubjectMask(2, 2, np.ones(4, dtype=np.float32))
                subject = self.call(f"/api/vision/analyze/{asset['sha256']}", {"useSubjectMask": True})
                self.assertTrue(subject["palette"]["isSubject"])
            whole = self.call(f"/api/vision/analyze/{asset['sha256']}", {"useSubjectMask": False})
            self.assertFalse(whole["palette"]["isSubject"])
            tagger.assert_called_once()

        cloud_payload = (
            "comfy-l4",
            {
                asset["sha256"]: {
                    "categories": {"general": {"red_hair": 0.9}},
                    "palette": {
                        "isSubject": True,
                        "coverage": 0.5,
                        "averageHex": "#DC2846",
                        "selectedAverageHex": "#DC2846",
                        "swatches": [{"hex": "#DC2846", "r": 220, "g": 40, "b": 70, "fraction": 1.0}],
                    },
                }
            },
        )
        with (
            patch.object(self.server.context, "translator", return_value=translator),
            patch("comfy_studio.api.routes_core.run_colab_vision_batch", return_value=cloud_payload),
        ):
            cloud = self.call(f"/api/vision/analyze/{asset['sha256']}", {"visionCompute": "cloud"})
            self.assertEqual(cloud["compute"]["backend"], "cloud")
            self.assertEqual(cloud["compute"]["session"], "comfy-l4")

    def test_prompt_crud_and_push(self) -> None:
        comfy = ThreadingHTTPServer(("127.0.0.1", 0), FakeComfy)
        thread = threading.Thread(target=comfy.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.stop, comfy, thread)
        url = f"http://127.0.0.1:{comfy.server_port}"
        work = self.call(
            "/api/prompt-hub/works",
            {"title": "First", "positive": "sun", "negative": "rain", "notes": "note", "linkedAssets": []},
        )["work"]
        updated = self.call("/api/prompt-hub/works", work | {"title": "Updated"})["work"]
        self.assertEqual(updated["createdAt"], work["createdAt"])
        self.assertEqual(self.call("/api/prompt-hub/works")["works"][0]["title"], "Updated")
        pushed = self.call("/api/prompt-hub/push", {"instanceUrl": url, "positive": "sun", "negative": "rain"})
        self.assertTrue(pushed["ok"])
        self.assertEqual(FakeComfy.imports[-1]["mode"], "new")
        self.assertIn("groups:", FakeComfy.imports[-1]["yaml"])
        self.call(f"/api/prompt-hub/works/{work['id']}", method="DELETE")
        self.assertEqual(self.call("/api/prompt-hub/works")["works"], [])

    def test_instance_discovery(self) -> None:
        from comfy_kit.cloud.colab_runner import SessionInfo

        session = SessionInfo("training", "endpoint", "L4", "shape", "variant")

        def fake_request(url: str, *args: object, **kwargs: object) -> dict[str, object]:
            if url.endswith("/system_stats"):
                return {"devices": [{"name": "GPU"}]}
            if url.endswith("/CheckpointLoaderSimple"):
                return {"CheckpointLoaderSimple": {"input": {"required": {"ckpt_name": [["model.safetensors"]]}}}}
            if url.endswith("/LoraLoader"):
                return {"LoraLoader": {"input": {"required": {"lora_name": [["style.safetensors"]]}}}}
            raise OSError("offline")

        with (
            patch("comfy_studio.api.runtime_bridge.list_sessions", return_value=[session]),
            patch("comfy_studio.api.runtime_bridge.discover_active_tunnels", return_value={"training": 8189}),
            patch("comfy_studio.api.runtime_bridge.request_json", side_effect=fake_request),
        ):
            instances = self.call("/api/compute/status")["instances"]
        colab = next(item for item in instances if item["kind"] == "colab")
        self.assertEqual((colab["url"], colab["online"]), ("http://127.0.0.1:8189", True))
        self.assertEqual(colab["checkpoints"], ["model.safetensors"])
        self.assertEqual(colab["loras"], ["style.safetensors"])

    def test_lora_project_prepare_and_plan(self) -> None:
        asset = self.import_image()
        sha = asset["sha256"]
        project = self.call("/api/lora/projects", {"name": "style", "preset": "locon", "triggerWord": "my style"})
        self.assertEqual(project["project"]["triggerWord"], "my style")
        self.assertEqual(self.request("/api/lora/projects", {"name": ".."})[0], 400)
        self.call(
            "/api/lora/projects/style/items",
            {"sha256": sha, "groupFolder": "people", "captionOverride": "my style, portrait", "excluded": False},
        )
        proj_detail = self.call("/api/lora/projects/style")
        self.assertEqual(proj_detail["project"]["itemCount"], 1)
        rel_path = proj_detail["items"][0]["relPath"]
        self.assertTrue(rel_path)

        imported = self.call(
            "/api/lora/projects/style/import-batch",
            {
                "files": [
                    {
                        "filename": "extra.png",
                        "groupFolder": "people",
                        "imageBase64": base64.b64encode(png_bytes()).decode(),
                    }
                ]
            },
        )
        self.assertEqual(imported["importedCount"], 1)
        self.assertGreaterEqual(self.call("/api/lora/projects/style/sync-raw", {})["count"], 1)

        audit_res = self.call("/api/lora/projects/style/audit", {})
        self.assertTrue(audit_res["auditReport"])
        self.assertEqual(audit_res["auditData"]["summary"]["activeCount"], 2)
        excluded_extra = self.call(
            "/api/lora/projects/style/exclude", {"relPath": "people/extra.png", "excluded": True}
        )
        self.assertEqual(excluded_extra["auditData"]["summary"]["activeCount"], 1)

        from comfy_studio.assets.models import AssetTagEntry
        from comfy_studio.assets.store import AssetStore

        with self.server.context.lock, AssetStore(self.server.context.db_path) as store:
            store.replace_asset_tags(sha, [AssetTagEntry(sha, "general", "portrait", 0.9)])
        tagged = self.call("/api/lora/projects/style/tag", {})
        self.assertEqual(tagged["newlyTagged"], 0)
        self.assertEqual(tagged["cachedHits"], 1)
        self.assertEqual(tagged["failed"], 0)
        self.assertEqual(tagged["compute"]["backend"], "local")
        with (
            patch("comfy_studio.api.routes_lora.run_colab_vision_batch", side_effect=RuntimeError("no cloud")),
            patch.object(self.server.context.model_store, "resolve_path", return_value=Path("model")),
            patch("comfy_studio.vision.pixai_onnx.PixaiOnnxTagger") as tagger,
        ):
            tagger.return_value.tag_raw.return_value = {"general": {"portrait": 0.9}}
            self.assertEqual(self.call("/api/lora/projects/style/tag", {"force": True})["newlyTagged"], 1)
        self.assertEqual(self.call(f"/api/assets/{sha}")["asset"]["sourcePath"], asset["sourcePath"])
        paths = Path(self.tmp.name) / "lora_projects" / "style" / "03_reports"
        (paths / "raw_tags.json").write_text(
            json.dumps({"images": {sha: {"categories": {"general": {"portrait": 0.9}}}}}), encoding="utf-8"
        )
        prepared = self.call("/api/lora/projects/style/prepare", {})
        self.assertEqual(prepared["preparedCount"], 1)
        captions = list((paths.parent / "02_dataset" / "1_style").glob("*.txt"))
        self.assertEqual(captions[0].read_text(encoding="utf-8"), "my style, portrait\n")
        plan = self.call("/api/lora/projects/style/plan", {"preset": "lora", "targetSteps": 100})["plan"]
        self.assertEqual((plan["preset"], plan["imageCount"]), ("lora", 1))
        self.assertTrue(Path(plan["trainConfigPath"]).exists())
        self.assertEqual(self.call("/api/lora/projects/style")["planSummary"], plan)
        excluded_res = self.call("/api/lora/projects/style/exclude", {"relPath": rel_path, "excluded": True})
        self.assertEqual(excluded_res["auditData"]["summary"]["excludedCount"], 2)
        self.assertEqual(self.call("/api/lora/projects/style/prepare", {})["skippedExcluded"], 2)


if __name__ == "__main__":
    unittest.main()

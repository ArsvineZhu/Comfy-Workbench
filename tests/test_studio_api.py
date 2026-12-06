"""Loopback integration tests for the Comfy Workbench API."""

from __future__ import annotations

import base64
import json
import unittest
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from _studio_test_helpers import StudioTestCase, sample_png_bytes
from comfy_kit import __version__
from comfy_studio.api.server import StudioServer
from comfy_studio.cli import parser
from comfy_studio.settings import WorkbenchSettings
from comfy_studio.vision.translations import TagTranslator
from comfy_studio.vision.u2net import SubjectMask


class ApiTests(StudioTestCase):
    def test_desktop_launch_arguments_and_models(self) -> None:
        args = parser().parse_args(
            ["serve", "--host", "127.0.0.1", "--port", "8765", "--token-env", "COMFY_STUDIO_TOKEN"]
        )
        self.assertEqual((args.port, args.token_env), (8765, "COMFY_STUDIO_TOKEN"))
        models = self.call("/api/models/status")["models"]
        self.assertEqual({item["id"] for item in models}, {"pixai_onnx", "pixai_config", "u2net", "watermark_detector"})
        self.assertIn("expectedBytes", models[0])
        with patch.object(
            self.server.context.model_store, "download", return_value=self.server.context.model_store.status_all()[0]
        ):
            self.assertTrue(self.call("/api/models/download", {"id": "pixai_onnx"})["ok"])

    def test_health_auth_cors_and_assets(self) -> None:
        status, raw, _ = self.request("/health", auth=False)
        self.assertEqual((status, json.loads(raw)), (200, {"ok": True, "version": __version__}))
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
        asset = self.import_sample_image()
        sha = asset["sha256"]
        self.assertEqual((asset["width"], asset["height"], asset["mimeType"]), (32, 24, "image/png"))
        self.assertTrue(asset["sourcePath"].startswith("assets/blobs/"))
        self.assertEqual(self.call("/api/assets")["assets"][0]["sha256"], sha)
        self.assertEqual(self.request(asset["imageUrl"], auth=False)[1], sample_png_bytes())
        self.assertTrue(asset["thumbUrl"].startswith(f"/api/assets/{sha}/thumb?"))
        self.assertIn("w=320", asset["thumbUrl"])
        self.assertEqual(self.request(asset["thumbUrl"], auth=False)[0], 200)
        self.assertEqual(self.request(f"/api/assets/{sha}/image?token=bad", auth=False)[0], 401)
        self.assertEqual(self.request("/api/assets/not-a-hash")[0], 400)
        self.assertTrue(self.call(f"/api/assets/{sha}", method="DELETE")["ok"])
        self.assertEqual(self.request(asset["imageUrl"])[0], 404)
        self.assertFalse(Path(asset["resolvedPath"]).exists())

    def test_tokenless_thumb_url_returns_200(self) -> None:
        open_srv = StudioServer(0, data_dir=Path(self.tmp.name) / "open_thumb", token="")
        base = self.use_http_server(open_srv)

        asset = open_srv.context.import_bytes(sample_png_bytes((40, 32), (80, 140, 220)))
        sha = str(asset["sha256"])
        self.assertEqual(asset["thumbUrl"], f"/api/assets/{sha}/thumb?w=320")
        self.assertEqual(asset["imageUrl"], f"/api/assets/{sha}/image")
        with urllib.request.urlopen(f"{base}{asset['thumbUrl']}", timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.read()[:4], b"RIFF")

    def test_vision_analyze_and_translate(self) -> None:
        asset = self.import_sample_image()

        def annotate(_category: str, _tag: str) -> SimpleNamespace:
            return SimpleNamespace(chinese="红发", is_nsfw=False)

        translator = SimpleNamespace(annotate=annotate)
        with (
            patch.object(self.server.context, "translator", return_value=translator),
            patch.object(self.server.context.model_store, "resolve_path", return_value=Path("model")),
            patch("comfy_studio.api.routes_core.run_colab_vision_batch", side_effect=RuntimeError("no cloud")),
            patch("comfy_studio.api.routes_core.PixaiOnnxTagger") as tagger,
        ):
            tagger.return_value.tag_raw.return_value = {"general": {"red_hair": 0.8, "low": 0.05}}
            detail = self.call(f"/api/vision/analyze/{asset['sha256']}", {"useSubjectMask": False, "colorCount": 3})
            self.assertEqual(detail["tags"][0]["chinese"], "红发")
            self.assertEqual(len(detail["tags"]), 1)
            self.assertEqual(detail["palette"]["averageHex"], "#DC2846")
            self.assertEqual(detail["compute"]["backend"], "local")
            self.assertEqual(self.call_status("/api/vision/tags/search?q=red"), 404)

            with patch("comfy_studio.api.routes_core.U2NetExtractor") as extractor:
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

    def test_subject_mask_png_roundtrip_mask_endpoint_and_palette_only(self) -> None:
        raw_values = np.array([0.0, 0.25, 0.5, 0.75, 1.0, 0.1], dtype=np.float32)
        mask = SubjectMask(width=3, height=2, values=raw_values)
        decoded = SubjectMask.from_png_bytes(mask.to_png_bytes())
        self.assertEqual((decoded.width, decoded.height), (3, 2))
        self.assertLess(float(np.max(np.abs(decoded.values - raw_values))), 0.01)

        asset = self.import_sample_image(filename="subject.png", size=(4, 4), color=(180, 90, 60))
        sha = str(asset["sha256"])
        img_status_no_origin, _, img_headers_no_origin = self.request(str(asset["imageUrl"]), auth=False)
        self.assertEqual(img_status_no_origin, 200)
        self.assertEqual(img_headers_no_origin.get("Vary"), "Origin")
        self.assertIsNone(img_headers_no_origin.get("Access-Control-Allow-Origin"))

        img_status_cors, _, img_headers_cors = self.request(
            str(asset["imageUrl"]), auth=False, origin="http://tauri.localhost"
        )
        self.assertEqual(img_status_cors, 200)
        self.assertEqual(img_headers_cors.get("Vary"), "Origin")
        self.assertEqual(img_headers_cors.get("Access-Control-Allow-Origin"), "http://tauri.localhost")

        self.assertIsNone(asset["maskUrl"])
        self.assertEqual(self.request(f"/api/assets/{sha}/mask")[0], 404)

        def annotate_subject(_c: str, _t: str) -> SimpleNamespace:
            return SimpleNamespace(chinese="角色", is_nsfw=False)

        translator = SimpleNamespace(annotate=annotate_subject)
        fake_mask = SubjectMask(4, 4, np.linspace(0.0, 1.0, 16, dtype=np.float32))
        with (
            patch.object(self.server.context, "translator", return_value=translator),
            patch.object(self.server.context.model_store, "resolve_path", return_value=Path("model")),
            patch("comfy_studio.api.routes_core.run_colab_vision_batch", side_effect=RuntimeError("no cloud")),
            patch("comfy_studio.api.routes_core.PixaiOnnxTagger") as tagger,
            patch("comfy_studio.api.routes_core.U2NetExtractor") as extractor,
        ):
            tagger.return_value.tag_raw.return_value = {"general": {"solo": 0.91}}
            extractor.return_value.extract.return_value = fake_mask
            analyzed = self.call(f"/api/vision/analyze/{sha}", {"useSubjectMask": True, "threshold": 0.5})

        mask_url = analyzed["asset"]["maskUrl"]
        self.assertIsInstance(mask_url, str)
        self.assertTrue(str(mask_url).startswith(f"/api/assets/{sha}/mask?token="))
        self.assertEqual(self.request(f"/api/assets/{sha}/mask", auth=False)[0], 401)

        status, body, headers = self.request(str(mask_url), auth=False)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "image/png")
        self.assertIn("immutable", headers.get("Cache-Control", ""))
        decoded_api_mask = SubjectMask.from_png_bytes(body)
        self.assertEqual((decoded_api_mask.width, decoded_api_mask.height), (4, 4))

        with (
            patch.object(self.server.context, "translator", return_value=translator),
            patch.object(self.server.context, "tag_raw_cached", side_effect=AssertionError("must not tag")),
            patch.object(
                self.server.context, "extract_mask_cached", side_effect=AssertionError("must not extract mask")
            ),
        ):
            reparsed = self.call(
                f"/api/vision/analyze/{sha}",
                {"useSubjectMask": True, "threshold": 0.7, "colorCount": 4, "paletteOnly": True},
            )
        self.assertEqual(reparsed["compute"]["backend"], "cached")
        self.assertTrue(reparsed["palette"]["isSubject"])

        self.assertTrue(self.call(f"/api/assets/{sha}", method="DELETE")["ok"])
        self.assertEqual(self.request(str(mask_url), auth=False)[0], 404)

    def test_settings_fonts_and_tag_translate_endpoint(self) -> None:
        settings_path = Path(self.tmp.name) / "settings.json"
        another_process = WorkbenchSettings(settings_path)
        saved = self.call(
            "/api/system/settings",
            {
                "locale": "en-US",
                "appearance": "system",
                "palette": "slate",
                "accent": "indigo",
                "uiFont": "custom",
                "uiFontCustom": "Segoe UI",
                "monoFont": "jetbrains",
                "monoFontCustom": "Custom Mono",
                "uiFontSize": "comfortable",
                "monoFontSize": "14",
                "tagFont": "jetbrains",
                "tagFontCustom": "Cascadia Code",
                "tagFontSize": "12",
            },
        )["settings"]
        self.assertEqual((saved["locale"], saved["palette"], saved["accent"]), ("en-US", "slate", "indigo"))
        self.assertEqual(
            (saved["tagFont"], saved["tagFontCustom"], saved["tagFontSize"]), ("jetbrains", "Cascadia Code", "12")
        )
        cleared = self.call("/api/system/settings", {"uiFontCustom": "", "monoFontCustom": "", "tagFontCustom": ""})[
            "settings"
        ]
        self.assertEqual((cleared["uiFontCustom"], cleared["monoFontCustom"], cleared["tagFontCustom"]), ("", "", ""))
        self.assertEqual(another_process.snapshot(), cleared)
        self.assertEqual(self.call_raw("/api/system/settings", {"locale": "zh-CN", "palette": "neon"})[0], 400)
        self.assertEqual(self.call_raw("/api/system/settings", {"tagFont": "comic_sans"})[0], 400)
        self.assertEqual(self.call("/api/system/info")["settings"], cleared)
        another_process.update({"visionCompute": "local"})
        merged = self.call("/api/system/settings", {"appearance": "light"})["settings"]
        self.assertEqual((merged["locale"], merged["visionCompute"], merged["appearance"]), ("en-US", "local", "light"))

        fonts_res = self.call("/api/system/fonts")
        self.assertIsInstance(fonts_res["fonts"], list)
        self.assertGreater(len(fonts_res["fonts"]), 0)

        real_translator = TagTranslator({"1girl": ("少女", "1girl"), "nude": ("裸体", "nude")})
        self.assertEqual(
            real_translator.translate_batch(["1girl", "nude", "rating:e", "unknown", " "]),
            {
                "1girl": {"chinese": "少女", "isNsfw": False, "group": "subject"},
                "nude": {"chinese": "裸体", "isNsfw": True, "group": "nsfw"},
                "rating:e": {"chinese": "", "isNsfw": True, "group": "nsfw"},
                "unknown": {"chinese": "", "isNsfw": False, "group": "other"},
            },
        )
        with patch.object(self.server.context, "translator", return_value=real_translator):
            tr = self.call("/api/vision/tags/translate", {"tags": ["1girl", "rating:e", "nude"]})
            self.assertEqual(tr["translations"]["1girl"]["chinese"], "少女")
            self.assertTrue(tr["translations"]["rating:e"]["isNsfw"])
            self.assertTrue(tr["translations"]["nude"]["isNsfw"])
            self.assertEqual(self.call_status("/api/vision/tags/translate", {"tags": "bad"}), 400)

    def test_unified_history_runs_endpoint(self) -> None:
        asset = self.import_sample_image()
        self.server.context.record_studio_run(
            {
                "submissionId": "sub-api-1",
                "instanceKind": "local",
                "instanceName": "本机",
                "workflowId": "CunnyLite-EX-V1.json",
                "state": "succeeded",
                "title": "First",
                "positive": "sun",
                "negative": "rain",
                "outputs": [{"filename": "out.png", "subfolder": "", "type": "output", "localSha256": asset["sha256"]}],
                "raw": {"promptId": "run-1"},
            }
        )
        runs = self.call("/api/history/runs")["runs"]
        self.assertEqual(len(runs), 1)
        self.assertEqual((runs[0]["title"], runs[0]["positive"]), ("First", "sun"))
        self.assertTrue(runs[0]["outputs"][0]["localImageUrl"].startswith("/api/assets/"))
        self.assertEqual(self.call("/api/history/runs/sub-api-1")["submissionId"], "sub-api-1")
        self.assertTrue(self.call("/api/history/runs/sub-api-1", method="DELETE")["ok"])
        self.assertEqual(self.call("/api/history/runs")["runs"], [])
        self.assertEqual(self.call_status("/api/history/runs/sub-api-1"), 404)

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
        asset = self.import_sample_image()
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
                        "imageBase64": base64.b64encode(sample_png_bytes()).decode(),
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
            patch("comfy_studio.services.lora_item_ops.run_colab_vision_batch", side_effect=RuntimeError("no cloud")),
            patch.object(self.server.context.model_store, "resolve_path", return_value=Path("model")),
            patch("comfy_studio.api.routes_core.PixaiOnnxTagger") as tagger,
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

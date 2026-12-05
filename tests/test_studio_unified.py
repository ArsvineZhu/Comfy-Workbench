"""Comprehensive tests for the unified Studio control plane, bridge, media, intelligence, and SPA serving."""

from __future__ import annotations

import base64
import io
import json
import struct
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from unittest.mock import patch
from uuid import uuid4

from PIL import Image, PngImagePlugin

from _studio_test_helpers import FakeComfyServer, StudioTestCase, sample_png_bytes
from comfy_studio.api.server import StudioServer
from comfy_studio.studio.comfy_bridge import encode_multipart_image
from comfy_studio.studio.intelligence.danbooru_lexicon import DanbooruLexicon, LexiconEntry
from comfy_studio.studio.intelligence.llm_settings import LlmSettings, decompose_scene_with_llm
from comfy_studio.studio.intelligence.scene_to_tags import resolve_scene_to_tags


def _sample_collection(col_id: str, preset_id: str | None = None, scene_id: str | None = None) -> dict[str, Any]:
    sid = scene_id or str(uuid4())
    return {
        "kind": "prompt-ide.collection",
        "schemaVersion": 2,
        "id": col_id,
        "title": "Test Collection",
        "basePresetId": preset_id,
        "workflowName": "CunnyLite-EX-V1.json",
        "modelBinding": {"checkpoint": None, "characterLora": None, "styleLora": None},
        "shared": {
            "triggers": [{"id": str(uuid4()), "raw": "trig_a", "enabled": True}],
            "style": [],
            "character": [{"id": str(uuid4()), "raw": "1girl", "enabled": True}],
            "wardrobe": [],
            "negative": [{"id": str(uuid4()), "raw": "lowres", "enabled": True}],
        },
        "activeSceneId": sid,
        "scenes": [
            {
                "id": sid,
                "title": "Scene 01",
                "note": "main",
                "sections": [
                    {
                        "id": str(uuid4()),
                        "title": "构图与视角",
                        "enabled": True,
                        "tokens": [{"id": str(uuid4()), "raw": "upper body", "enabled": True}],
                    }
                ],
                "override": {"wardrobeMode": "inherit", "wardrobeTokens": [], "suppressedTokenIds": []},
                "negative": [],
                "updatedAt": "2026-12-04T00:00:00Z",
            }
        ],
        "lintEnabled": True,
        "defaultSceneSections": ["构图与视角"],
    }


def _sample_preset(preset_id: str) -> dict[str, Any]:
    return {
        "kind": "prompt-ide.preset",
        "schemaVersion": 2,
        "id": preset_id,
        "title": "Default Style",
        "description": "Base style",
        "styleTokens": [{"id": str(uuid4()), "raw": "masterpiece", "enabled": True}],
        "negativeTokens": [{"id": str(uuid4()), "raw": "worst quality", "enabled": True}],
        "styleLora": None,
    }


def _png_with_metadata(prompt_obj: dict[str, Any], wf_obj: dict[str, Any]) -> bytes:
    info = PngImagePlugin.PngInfo()
    info.add_text("prompt", json.dumps(prompt_obj))
    info.add_text("workflow", json.dumps(wf_obj))
    out = io.BytesIO()
    Image.new("RGB", (48, 32), (80, 140, 200)).save(out, format="PNG", pnginfo=info)
    return out.getvalue()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


class UnifiedStudioTests(StudioTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.comfy_dir = self.setup_mock_comfy_root("mock_comfy_root")

    def test_collections_presets_bundle_and_validation(self) -> None:
        pid = str(uuid4())
        cid = str(uuid4())
        created_p = self.call("/api/studio/presets", {"preset": _sample_preset(pid)})
        self.assertEqual(created_p["preset"]["title"], "Default Style")
        created_c = self.call("/api/studio/collections", {"collection": _sample_collection(cid, preset_id=pid)})
        rev = created_c["revision"]
        self.assertEqual(self.call("/api/studio/collections")["items"][0]["id"], cid)

        bad_col = _sample_collection(cid, preset_id=pid)
        bad_col["title"] = "Stale"
        status, _ = self.call_raw(
            f"/api/studio/collections/{cid}",
            {"collection": bad_col, "expectedRevision": "wrong-rev"},
            method="PUT",
        )
        self.assertEqual(status, 409)

        updated = self.call(
            f"/api/studio/collections/{cid}",
            {"collection": _sample_collection(cid, preset_id=pid) | {"title": "Renamed"}, "expectedRevision": rev},
            method="PUT",
        )
        self.assertEqual(updated["collection"]["title"], "Renamed")

        self.assertEqual(self.call_status("/api/studio/collections/not-a-uuid"), 400)
        self.assertEqual(self.call_status("/api/studio/collections", {"collection": {"bad": 1}}), 400)

        bundle = self.call("/api/studio/collections/export", {"presetIds": [pid], "collectionIds": [cid]})
        self.assertEqual(bundle["kind"], "prompt-ide.bundle")
        res_skip = self.call("/api/studio/collections/import", {"bundle": bundle, "collisions": "skip"})
        self.assertEqual(len(res_skip["skipped"]), 2)
        res_copy = self.call("/api/studio/collections/import", {"bundle": bundle, "collisions": "copy"})
        self.assertEqual(len(res_copy["imported"]), 2)
        self.assertEqual(len(self.call("/api/studio/collections")["items"]), 2)

        self.assertTrue(self.call(f"/api/studio/collections/{cid}", method="DELETE")["ok"])
        self.assertTrue(self.call(f"/api/studio/presets/{pid}", method="DELETE")["ok"])

    def test_workflows_compile_state_and_mock_run_sse(self) -> None:
        comfy_url = self.start_http_server(FakeComfyServer)
        inst = {"id": "local", "kind": "local", "name": "Mock Comfy", "url": comfy_url, "online": True}
        patcher = patch("comfy_studio.api.runtime_bridge.instances", return_value=[inst])
        patcher.start()
        self.addCleanup(patcher.stop)

        wfs = self.call("/api/studio/workflows")["workflows"]
        wf_names = {w["name"] for w in wfs}
        self.assertTrue({"CunnyLite-EX-V1.json", "NoobAI-VPred-V1.json"}.issubset(wf_names))

        self.assertEqual(
            self.call_status(
                "/api/studio/workflows/CunnyLite-EX-V1.json/state",
                {"values": {"width": 896}},
                method="PUT",
            ),
            404,
        )
        schema = self.call("/api/studio/workflows/CunnyLite-EX-V1.json")
        self.assertTrue(schema["controls"])
        self.assertIsNone(schema["updatedAt"])
        for ctrl in schema["controls"]:
            self.assertIn(ctrl.get("scope"), {"collection", "scene"})
            if ctrl.get("kind") == "image":
                self.assertEqual(ctrl.get("scope"), "scene")
            if (
                ctrl.get("bindingKey") in {"checkpoint", "characterLora", "characterStrength", "styleLora"}
                or ctrl.get("inputName") == "calibration_profile"
            ):
                self.assertEqual(ctrl.get("scope"), "collection")
        width_ctrl = next(c for c in schema["controls"] if c.get("bindingKey") == "width")
        self.assertEqual(width_ctrl["scope"], "scene")

        for wf_name in ("CunnyLite-EX-V1.json", "NoobAI-VPred-V1.json"):
            wf_schema = schema if wf_name == "CunnyLite-EX-V1.json" else self.call(f"/api/studio/workflows/{wf_name}")
            by_key = {c["key"]: c for c in wf_schema["controls"]}
            image_controls = {
                c.get("bindingKey"): c.get("enabledBy")
                for c in wf_schema["controls"]
                if c.get("kind") == "image" and c.get("bindingKey")
            }
            self.assertEqual(image_controls.get("pose"), "98:controlnet_enabled")
            self.assertEqual(image_controls.get("drawnPose"), "98:controlnet_enabled")
            self.assertEqual(image_controls.get("reference"), "98:ipadapter_enabled")
            self.assertEqual(image_controls.get("eraseMask"), "98:mask_erase_enabled")
            self.assertIsNone(image_controls.get("scene"))
            for eb in image_controls.values():
                if eb is not None:
                    self.assertIn(eb, by_key)
                    self.assertEqual(by_key[eb]["kind"], "boolean")

        sse_lines: list[str] = []
        sse_ready = threading.Event()

        def _read_sse() -> None:
            req = urllib.request.Request(f"{self.url}/api/studio/events?token={self.STUDIO_TOKEN}")
            with urllib.request.urlopen(req, timeout=5) as resp:
                for raw_line in resp:
                    text = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                    if text.startswith("data: "):
                        payload = text[6:]
                        sse_lines.append(payload)
                        if json.loads(payload).get("type") == "run_finished":
                            return
                    sse_ready.set()

        reader = threading.Thread(target=_read_sse, daemon=True)
        reader.start()
        sse_ready.wait(timeout=2.0)

        run_res = self.call(
            "/api/studio/workflows/CunnyLite-EX-V1.json/run",
            {
                "positive": "1girl, silver hair",
                "negative": "lowres",
                "overrides": {"width": 832, "height": 1216},
                "randomSeed": True,
                "title": "SSE Test",
            },
        )
        self.assertEqual(run_res["promptId"], "run-1")
        self.assertTrue(FakeComfyServer.graph)
        prompt_node = next(n for n in FakeComfyServer.graph.values() if n.get("class_type") == "PromptIDE")
        self.assertEqual(prompt_node["inputs"]["positive"], "1girl, silver hair")

        bridge = self.server.context.comfy_bridge
        preview_frame = struct.pack(">II", 1, 2) + sample_png_bytes((16, 16), (10, 200, 100))
        bridge.handle_ws_message(preview_frame)
        bridge.handle_ws_message(json.dumps({"type": "progress", "data": {"value": 10, "max": 20}}))
        bridge.handle_ws_message(json.dumps({"type": "executing", "data": {"prompt_id": "run-1", "node": None}}))
        reader.join(timeout=4.0)

        decoded_events = [json.loads(line) for line in sse_lines]
        event_types = {item["type"] for item in decoded_events}
        self.assertIn("preview", event_types)
        self.assertIn("progress", event_types)
        self.assertIn("run_finished", event_types)

        runs: list[dict[str, Any]] = []
        for _ in range(30):
            runs = self.call("/api/history/runs")["runs"]
            if runs:
                break
            time.sleep(0.05)
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["positive"], "1girl, silver hair")
        self.assertTrue(runs[0]["outputs"][0]["localSha256"])

        self.assertTrue(self.call("/api/studio/workflows/interrupt", {})["ok"])
        self.assertTrue(FakeComfyServer.interrupted)

    def test_media_gallery_metadata_thumb_upload_and_models(self) -> None:
        sample_bytes = _png_with_metadata(
            {"1": {"class_type": "PromptIDE", "inputs": {"positive": "moonlight", "negative": "blur"}}},
            {"extra": {"prompt_ide": {"collectionId": "c1", "sceneId": "s1", "workflowName": "NoobAI-VPred-V1.json"}}},
        )
        out_img = self.comfy_dir / "output" / "render_01.png"
        out_img.write_bytes(sample_bytes)
        lora_file = self.comfy_dir / "models" / "loras" / "demo_style.safetensors"
        lora_file.write_bytes(b"\x00" * 16)
        (self.comfy_dir / "models" / "loras" / "demo_style.civitai.info").write_text(
            json.dumps({"trainedWords": ["demo_trigger"], "baseModel": "Illustrious"}), encoding="utf-8"
        )
        (self.comfy_dir / "models" / "loras" / "demo_style.preview.png").write_bytes(sample_png_bytes((20, 20)))

        gallery = self.call("/api/studio/media/images?scope=output&limit=20")
        self.assertEqual(gallery["total"], 1)
        meta = self.call("/api/studio/media/metadata?scope=output&path=render_01.png")
        self.assertEqual(
            (meta["positive"], meta["negative"], meta["workflowName"]),
            ("moonlight", "blur", "NoobAI-VPred-V1.json"),
        )

        status, thumb_bytes = self.call_raw("/api/studio/media/thumb?scope=output&path=render_01.png&w=160")
        self.assertEqual(status, 200)
        self.assertEqual(thumb_bytes[:4], b"RIFF")

        status_q, view_bytes, _ = self.request(
            f"/api/studio/media/view?scope=output&path=render_01.png&token={self.STUDIO_TOKEN}", auth=False
        )
        self.assertEqual(status_q, 200)
        self.assertEqual(view_bytes, sample_bytes)

        body, ctype = encode_multipart_image("image", "ref.png", sample_png_bytes((18, 18)), "image/png", {})
        req = urllib.request.Request(
            f"{self.url}/api/studio/media/upload",
            data=body,
            headers={"Content-Type": ctype, "Authorization": f"Bearer {self.STUDIO_TOKEN}"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            uploaded = json.loads(resp.read())
        self.assertTrue(uploaded["relativePath"].startswith("studio/"))
        self.assertTrue((self.comfy_dir / "input" / uploaded["relativePath"]).is_file())

        staged = self.call("/api/studio/media/stage-output", {"scope": "output", "path": "render_01.png"})
        self.assertTrue(staged["widgetValue"].startswith("studio/"))

        models = self.call("/api/studio/media/models?kind=lora")
        self.assertEqual(models["items"][0]["triggerWords"], ["demo_trigger"])
        prev_status, prev_bytes = self.call_raw("/api/studio/media/model-preview?kind=lora&path=demo_style.safetensors")
        self.assertEqual((prev_status, len(prev_bytes) > 0), (200, True))

        b64 = base64.b64encode(sample_png_bytes((12, 12))).decode()
        uploaded_b64 = self.call("/api/studio/media/upload", {"filename": "clip.png", "imageBase64": b64})
        self.assertEqual(uploaded_b64["subfolder"], "studio")
        self.assertTrue(self.call("/api/studio/media/file?scope=output&path=render_01.png", method="DELETE")["ok"])
        self.assertFalse(out_img.exists())

    def test_intelligence_lint_whitelist_and_scene_to_tags(self) -> None:
        default_rules = self.call("/api/studio/intelligence/lint-rules")
        self.assertGreater(len(default_rules["rules"]), 3)
        saved_rules = self.call(
            "/api/studio/intelligence/lint-rules",
            {"exemptPatterns": ["BREAK"], "rules": default_rules["rules"][:1]},
            method="PUT",
        )
        self.assertEqual(len(saved_rules["rules"]), 1)

        wl = self.call(
            "/api/studio/intelligence/whitelist",
            {"tag": "custom_oc_tag", "category": "Character", "translation": "自定义角色"},
        )
        self.assertEqual(wl["entries"][0]["canonical"], "custom_oc_tag")
        self.assertEqual(self.call("/api/studio/intelligence/custom-tags")["entries"][0]["translation"], "自定义角色")

        saved_llm = self.call(
            "/api/studio/intelligence/llm-settings",
            {
                "enabled": True,
                "baseUrl": "https://api.example.com/v1",
                "model": "gpt-4o-mini",
                "apiKey": "sk-test-9999",
            },
            method="PUT",
        )
        self.assertTrue(saved_llm["hasApiKey"])
        self.assertEqual(saved_llm["apiKeyPreview"], "sk-...9999")

        lex = DanbooruLexicon()
        for entry in (
            LexiconEntry("1girl", "General", 1000, translation="1个女孩"),
            LexiconEntry("barefoot", "General", 500, translation="赤脚"),
            LexiconEntry("worst quality", "Meta", 900, translation="最差画质"),
        ):
            lex.register_entry(entry, [])
        with patch(
            "comfy_studio.api.routes_studio.load_lexicon",
            return_value=lex,
        ):
            offline_res = self.call(
                "/api/studio/intelligence/scene-to-tags",
                {"description": "女孩 光脚\uff0c不要 worst quality", "useLlm": False},
            )
            self.assertEqual(offline_res["engine"], "offline")
            canonicals = {item["canonical"] for g in offline_res["groups"] for item in g["items"]}
            self.assertIn("barefoot", canonicals)

        def fake_http(_url: str, _body: Any, _hdrs: Any, _timeout: float, _proxy: bool) -> tuple[int, object]:
            content = json.dumps({"subject": ["1girl"], "wardrobe": ["barefoot"], "negative": ["worst quality"]})
            return 200, {"choices": [{"message": {"content": content}}]}

        cfg = LlmSettings(enabled=True, base_url="https://api.example.com/v1", model="gpt-4o-mini", api_key="sk-1")
        llm_slots = decompose_scene_with_llm(cfg, "1girl barefoot", include_sensitive=False, http_fn=fake_http)
        self.assertEqual(llm_slots["subject"], ["1girl"])
        llm_res = resolve_scene_to_tags(
            "1girl barefoot", include_sensitive=False, use_llm=True, llm_cfg=cfg, lexicon=lex, http_fn=fake_http
        )
        self.assertEqual(llm_res["engine"], "llm+lexicon")

    def test_static_spa_and_dual_auth(self) -> None:
        web_dir = Path(self.tmp.name) / "dist"
        (web_dir / "assets").mkdir(parents=True)
        (web_dir / "index.html").write_text("<html><body>STUDIO_SPA</body></html>", encoding="utf-8")
        (web_dir / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")

        auth_srv = StudioServer(0, data_dir=Path(self.tmp.name) / "web_auth", token="web-tok", web_root=web_dir)
        auth_th = threading.Thread(target=auth_srv.serve_forever, daemon=True)
        auth_th.start()
        self.addCleanup(self.stop_http_server, auth_srv, auth_th)
        base = f"http://127.0.0.1:{auth_srv.server_port}"

        opener = urllib.request.build_opener(_NoRedirect())
        with self.assertRaises(urllib.error.HTTPError) as redir_exc:
            opener.open(f"{base}/?token=web-tok", timeout=5)
        try:
            self.assertEqual(redir_exc.exception.code, 302)
            cookie_hdr = redir_exc.exception.headers.get("Set-Cookie", "")
        finally:
            redir_exc.exception.close()
        self.assertIn("comfy_studio_token=web-tok", cookie_hdr)

        cookie_val = cookie_hdr.split(";", 1)[0]
        authed_req = urllib.request.Request(f"{base}/api/studio/collections", headers={"Cookie": cookie_val})
        with urllib.request.urlopen(authed_req, timeout=5) as api_resp:
            self.assertEqual(api_resp.status, 200)

        with urllib.request.urlopen(f"{base}/hub/compute", timeout=5) as spa_resp:
            self.assertIn(b"STUDIO_SPA", spa_resp.read())
        with urllib.request.urlopen(f"{base}/assets/app.js", timeout=5) as js_resp:
            self.assertIn(b"console.log", js_resp.read())
        with self.assertRaises(urllib.error.HTTPError) as exc:
            urllib.request.urlopen(f"{base}/../pyproject.toml", timeout=5)
        try:
            self.assertEqual(exc.exception.code, 404)
        finally:
            exc.exception.close()

        open_srv = StudioServer(0, data_dir=Path(self.tmp.name) / "web_open", token="", web_root=web_dir)
        open_th = threading.Thread(target=open_srv.serve_forever, daemon=True)
        open_th.start()
        self.addCleanup(self.stop_http_server, open_srv, open_th)
        open_url = f"http://127.0.0.1:{open_srv.server_port}/api/studio/workflows"
        with urllib.request.urlopen(open_url, timeout=5) as open_resp:
            self.assertEqual(open_resp.status, 200)


if __name__ == "__main__":
    unittest.main()

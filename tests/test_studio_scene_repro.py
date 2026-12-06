"""Tests for scene-level workflow params, input asset SHA-256 recovery, exact seed tracing, and control scopes."""

from __future__ import annotations

import base64
import json
import re
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, ClassVar, cast
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from _studio_test_helpers import FakeComfyServer, StudioTestCase, sample_png_bytes
from comfy_studio.studio.store import StudioStore
from comfy_studio.studio.types import StudioApiError, format_comfy_http_error
from comfy_studio.studio.validation import validate_collection
from comfy_studio.studio.workflows.catalog import load_workflow_json
from comfy_studio.studio.workflows.compiler import compile_workflow
from comfy_studio.studio.workflows.graph_utils import iter_workflow_nodes
from comfy_studio.studio.workflows.run_trace import build_run_params_snapshot


def _workflow_class_stubs() -> dict[str, dict[str, object]]:
    stubs: dict[str, dict[str, object]] = {}
    for node in iter_workflow_nodes(load_workflow_json("CunnyLite-EX-V1.json")):
        ctype = node.get("type")
        if isinstance(ctype, str) and ctype not in stubs:
            stubs[ctype] = {"output_node": ctype in {"SaveImage", "PreviewImage"}, "input": {"required": {}}}
    return stubs


_CUNNY_NODE_STUBS = _workflow_class_stubs()


def _make_collection(
    cid: str,
    *,
    workflow_params: object | None = None,
    scene_workflow: object | None = None,
    model_char_lora: str | None = None,
) -> dict[str, Any]:
    sid = str(uuid4())
    sec_id = str(uuid4())
    tok_id = str(uuid4())
    scene: dict[str, Any] = {
        "id": sid,
        "title": "Scene 1",
        "sections": [
            {
                "id": sec_id,
                "title": "Pose",
                "enabled": True,
                "tokens": [{"id": tok_id, "raw": "1girl", "enabled": True}],
            }
        ],
        "override": {"wardrobeMode": "inherit", "wardrobeTokens": [], "suppressedTokenIds": []},
        "negative": [],
        "updatedAt": "2026-12-05T00:00:00Z",
    }
    if scene_workflow is not None:
        scene["workflow"] = scene_workflow
    binding: dict[str, Any] = {"checkpoint": "wai.safetensors"}
    if model_char_lora is not None:
        binding["characterLora"] = {"name": model_char_lora, "strength": 0.9}
    col: dict[str, Any] = {
        "kind": "prompt-ide.collection",
        "schemaVersion": 2,
        "id": cid,
        "title": "Repro Collection",
        "basePresetId": None,
        "workflowName": "CunnyLite-EX-V1.json",
        "modelBinding": binding,
        "shared": {"triggers": [], "style": [], "character": [], "wardrobe": [], "negative": []},
        "activeSceneId": sid,
        "scenes": [scene],
        "lintEnabled": True,
        "defaultSceneSections": ["Pose"],
    }
    if workflow_params is not None:
        col["workflowParams"] = workflow_params
    return col


class RecordingComfyServer(FakeComfyServer):
    """FakeComfyServer subclass that parses multipart upload filenames, overwrite flags, and custom responses."""

    upload_records: ClassVar[list[dict[str, str]]] = []
    staged_inputs: ClassVar[set[tuple[int, str]]] = set()
    drop_upload_reply: ClassVar[bool] = False
    submitted_prompts: ClassVar[list[dict[str, Any]]] = []
    view_404: ClassVar[bool] = False
    staged_input_exists: ClassVar[bool] = True
    load_images: ClassVar[list[str]] = ["example.png"]
    prompt_error_400: ClassVar[dict[str, Any] | None] = None

    def do_POST(self) -> None:
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0") or 0))
        if self.path == "/prompt":
            if type(self).prompt_error_400 is not None:
                data = json.dumps(type(self).prompt_error_400).encode("utf-8")
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            body = json.loads(raw)
            type(self).graph = body["prompt"]
            type(self).submitted_prompts.append(body["prompt"])
            type(self).last_prompt_id = body["prompt_id"]
            self._reply_json({"prompt_id": body["prompt_id"], "number": 1})
            return
        if self.path == "/upload/image":
            text = raw.decode("latin1")
            fname_match = re.search(r'filename="([^"]+)"', text)
            overwrite_match = re.search(r'name="overwrite"\r\n\r\n([^\r\n]+)', text)
            fname = fname_match.group(1) if fname_match else "uploaded.png"
            overwrite = overwrite_match.group(1) if overwrite_match else "false"
            type(self).upload_records.append({"name": fname, "overwrite": overwrite})
            port = cast(ThreadingHTTPServer, self.server).server_port
            type(self).staged_inputs.add((port, fname))
            if type(self).drop_upload_reply:
                type(self).drop_upload_reply = False
                self.close_connection = True
                return
            self._reply_json({"name": fname, "subfolder": "studio", "type": "input"})
            return
        super().do_POST()

    def do_HEAD(self) -> None:
        name = parse_qs(urlsplit(self.path).query).get("filename", [""])[0]
        exists = (cast(ThreadingHTTPServer, self.server).server_port, name) in type(self).staged_inputs
        self.send_response(200 if exists and type(self).staged_input_exists else 404)
        self.end_headers()

    def do_GET(self) -> None:
        if self.path == "/object_info":
            info: dict[str, object] = dict(_CUNNY_NODE_STUBS)
            info.update(
                {
                    "PromptIDE": {"input": {"required": {"positive": ["STRING"], "negative": ["STRING"]}}},
                    "CheckpointLoaderSimple": {
                        "input": {
                            "required": {"ckpt_name": [["waiIllustriousSDXL_v170.safetensors", "noobai.safetensors"]]}
                        }
                    },
                    "LoraLoader": {"input": {"required": {"lora_name": [["style.safetensors", "char.safetensors"]]}}},
                    "LoadImage": {"input": {"required": {"image": [list(type(self).load_images)]}}},
                }
            )
            self._reply_json(info)
            return
        if self.path.startswith("/view?") and type(self).view_404:
            self.send_response(404)
            self.end_headers()
            return
        super().do_GET()


class StudioSceneReproTests(StudioTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.comfy_dir = self.setup_mock_comfy_root()
        RecordingComfyServer.upload_records = []
        RecordingComfyServer.staged_inputs = set()
        RecordingComfyServer.submitted_prompts = []
        RecordingComfyServer.view_404 = False
        RecordingComfyServer.load_images = ["example.png"]
        RecordingComfyServer.prompt_error_400 = None

    def test_collection_validation_and_list_character_lora(self) -> None:
        sha = "a" * 64
        legacy_cid = str(uuid4())
        legacy_doc = _make_collection(legacy_cid, model_char_lora="fallback_char.safetensors")
        self.assertEqual(validate_collection(legacy_doc)["id"], legacy_cid)

        modern_cid = str(uuid4())
        modern_doc = _make_collection(
            modern_cid,
            workflow_params={
                "112:checkpoint": "wai.safetensors",
                "112:character_lora": "alice_v2.safetensors",
                "3:value": 0.85,
                "98:wash_enabled": True,
            },
            scene_workflow={
                "workflowName": "CunnyLite-EX-V1.json",
                "overrides": {"14:image": "studio/pose.png", "115:seed": 123456},
                "inputAssets": {"14:image": sha},
                "randomSeed": False,
                "batchSize": 4,
            },
            model_char_lora="fallback_char.safetensors",
        )
        self.assertEqual(validate_collection(modern_doc)["id"], modern_cid)

        # Invalid workflowParams (nested dict / None / non-finite float)
        with self.assertRaises(StudioApiError):
            validate_collection(_make_collection(str(uuid4()), workflow_params={"112:checkpoint": ["bad"]}))
        with self.assertRaises(StudioApiError):
            validate_collection(_make_collection(str(uuid4()), workflow_params={"112:checkpoint": None}))
        with self.assertRaises(StudioApiError):
            validate_collection(_make_collection(str(uuid4()), workflow_params={"3:value": float("nan")}))

        # Invalid scene.workflow (bad SHA, bool batchSize, out-of-range batchSize, bad randomSeed, unknown field)
        with self.assertRaises(StudioApiError):
            validate_collection(
                _make_collection(
                    str(uuid4()),
                    scene_workflow={"overrides": {}, "inputAssets": {"14:image": "not-a-sha"}},
                )
            )
        with self.assertRaises(StudioApiError):
            validate_collection(_make_collection(str(uuid4()), scene_workflow={"overrides": {}, "batchSize": True}))
        with self.assertRaises(StudioApiError):
            validate_collection(_make_collection(str(uuid4()), scene_workflow={"overrides": {}, "batchSize": 17}))
        with self.assertRaises(StudioApiError):
            validate_collection(_make_collection(str(uuid4()), scene_workflow={"overrides": {}, "randomSeed": "yes"}))
        with self.assertRaises(StudioApiError):
            validate_collection(_make_collection(str(uuid4()), scene_workflow={"overrides": {}, "unexpected": 1}))

        with StudioStore(Path(self.tmp.name) / "repro_store.sqlite3") as store:
            store.put_collection(legacy_cid, legacy_doc, create=True)
            store.put_collection(modern_cid, modern_doc, create=True)
            none_cid = str(uuid4())
            store.put_collection(
                none_cid,
                _make_collection(
                    none_cid,
                    workflow_params={"112:character_lora": "None"},
                    model_char_lora="none",
                ),
                create=True,
            )
            listed = cast(list[dict[str, Any]], store.list_collections()["items"])
            by_id = {item["id"]: item for item in listed}
            self.assertEqual(by_id[modern_cid]["characterLora"], "alice_v2.safetensors")
            self.assertEqual(by_id[legacy_cid]["characterLora"], "fallback_char.safetensors")
            self.assertIsNone(by_id[none_cid]["characterLora"])

    def test_compile_workflow_fixed_seed_returns_exact_primary_seed(self) -> None:
        wf = load_workflow_json("CunnyLite-EX-V1.json")
        compiled, seed_used = compile_workflow(
            wf,
            positive="1girl, smile",
            negative="lowres",
            overrides={"115:seed": 987654321, "98:wash_enabled": True},
            random_seed=False,
        )
        self.assertEqual(seed_used, 987654321)
        primary_inputs = cast(dict[str, Any], compiled["115:37"]["inputs"])
        wash_inputs = cast(dict[str, Any], compiled["116:51"]["inputs"])
        self.assertEqual(primary_inputs["seed"], 987654321)
        self.assertEqual(wash_inputs["seed"], 744652116883769)

    def test_run_params_snapshot_preserves_secondary_seeds_and_traces_assets_and_loras(self) -> None:
        wf = load_workflow_json("CunnyLite-EX-V1.json")
        pose_sha = "1" * 64
        ref_sha = "2" * 64
        overrides = {
            "115:seed": 111111,
            "116:seed": 222222,
            "117:seed": 333333,
            "118:seed": 444444,
            "112:character_lora": "char_alpha.safetensors",
            "112:style_lora": "style_beta.safetensors",
            "116:lora_name": "wash_gamma.safetensors",
            "14:image": "studio/pose.png",
            "35:image": "studio/ref.png",
            "98:controlnet_enabled": True,
            "98:ipadapter_enabled": False,
        }
        compiled, seed_used = compile_workflow(
            wf,
            positive="1girl",
            negative="lowres",
            overrides=overrides,
            random_seed=True,
        )
        self.assertIsInstance(seed_used, int)
        assert isinstance(seed_used, int)

        snap = build_run_params_snapshot(
            workflow_name="CunnyLite-EX-V1.json",
            workflow=wf,
            overrides=overrides,
            compiled=compiled,
            seed_used=seed_used,
            random_seed=True,
            batch_size=1,
            prompt_id="p-trace",
            input_assets={"14:image": pose_sha, "35:image": ref_sha},
        )
        snap_overrides = cast(dict[str, Any], snap["overrides"])
        self.assertEqual(snap_overrides["115:seed"], seed_used)
        self.assertEqual(snap_overrides["116:seed"], 222222)
        self.assertEqual(snap_overrides["117:seed"], 333333)
        self.assertEqual(snap_overrides["118:seed"], 444444)

        controls_by_key = {c["key"]: c["value"] for c in cast(list[dict[str, Any]], snap["controls"])}
        self.assertEqual(controls_by_key["115:seed"], seed_used)
        self.assertEqual(controls_by_key["116:seed"], 222222)
        self.assertEqual(controls_by_key["117:seed"], 333333)
        self.assertEqual(controls_by_key["118:seed"], 444444)

        self.assertEqual(snap["inputAssets"], {"14:image": pose_sha, "35:image": ref_sha})
        summary = cast(dict[str, Any], snap["summary"])
        loras = cast(list[str], summary["loras"])
        self.assertIn("char_alpha.safetensors", loras)
        self.assertIn("style_beta.safetensors", loras)
        self.assertIn("wash_gamma.safetensors", loras)

        imgs_by_key = {item["key"]: item for item in cast(list[dict[str, Any]], summary["inputImages"])}
        self.assertEqual(imgs_by_key["14:image"]["sha256"], pose_sha)
        self.assertTrue(imgs_by_key["14:image"]["enabled"])
        self.assertEqual(imgs_by_key["35:image"]["sha256"], ref_sha)
        self.assertFalse(imgs_by_key["35:image"]["enabled"])
        self.assertTrue(imgs_by_key["8:image"]["enabled"])
        self.assertNotIn("sha256", imgs_by_key["8:image"])

    def test_upload_stage_output_and_run_workflow_auto_recovery_from_asset_store(self) -> None:
        pose_bytes = sample_png_bytes((20, 20), (10, 180, 90))
        uploaded = self.call(
            "/api/studio/media/upload",
            {"filename": "pose_ref.png", "imageBase64": base64.b64encode(pose_bytes).decode()},
        )
        pose_sha = str(uploaded["sha256"])
        self.assertEqual(len(pose_sha), 64)
        self.assertIn(pose_sha, str(uploaded["assetThumbUrl"]))
        self.assertIn(pose_sha, str(uploaded["assetImageUrl"]))
        local_uploaded = self.comfy_dir / "input" / str(uploaded["relativePath"])
        self.assertTrue(local_uploaded.is_file())
        self.assertTrue(self.server.context.image_path(pose_sha).is_file())

        out_img = self.comfy_dir / "output" / "render_src.png"
        out_img.write_bytes(sample_png_bytes((24, 24), (90, 40, 200)))
        staged_out = self.call("/api/studio/media/stage-output", {"scope": "output", "path": "render_src.png"})
        out_sha = str(staged_out["sha256"])
        self.assertEqual(len(out_sha), 64)
        self.assertTrue(self.server.context.image_path(out_sha).is_file())

        local_uploaded.unlink()
        self.assertFalse(local_uploaded.exists())
        recovered_stage = self.call("/api/studio/media/stage-output", {"sha256": pose_sha, "filename": "pose_ref.png"})
        expected_asset_name = f"asset-{pose_sha[:16]}.png"
        self.assertEqual(recovered_stage["filename"], expected_asset_name)
        self.assertEqual(recovered_stage["sha256"], pose_sha)
        recovered_file = self.comfy_dir / "input" / str(recovered_stage["relativePath"])
        self.assertTrue(recovered_file.is_file())

        self.assertEqual(self.call_status("/api/studio/media/stage-output", {"sha256": "bad"}), 400)
        self.assertEqual(self.call_status("/api/studio/media/stage-output", {"sha256": "f" * 64}), 404)

        recovered_file.unlink()
        self.assertFalse(recovered_file.exists())
        RecordingComfyServer.view_404 = True
        fake_url = self.start_http_server(RecordingComfyServer)
        fake_inst: list[dict[str, object]] = [
            {"id": "local-1", "kind": "local", "name": "MockComfy", "url": fake_url, "online": True}
        ]
        with patch("comfy_studio.api.runtime_bridge.instances", return_value=fake_inst):
            self.call("/api/studio/instance?refresh=1")
            run_resp = self.call(
                "/api/studio/workflows/CunnyLite-EX-V1.json/run",
                {
                    "positive": "1girl, portrait",
                    "negative": "lowres",
                    "overrides": {
                        "14:image": str(uploaded["relativePath"]),
                        "98:controlnet_enabled": True,
                        "115:seed": 555666,
                    },
                    "inputAssets": {"14:image": pose_sha},
                    "randomSeed": False,
                    "batchSize": 2,
                },
            )
            self.assertEqual(run_resp["seedUsed"], 555666)
            self.assertEqual(run_resp["inputAssets"], {"14:image": pose_sha})
            self.assertEqual(run_resp["params"]["inputAssets"], {"14:image": pose_sha})
            self.assertEqual(run_resp["params"]["overrides"]["110:batch_size"], 2)
            self.assertEqual(len(RecordingComfyServer.upload_records), 1)
            self.assertEqual(RecordingComfyServer.upload_records[0]["name"], expected_asset_name)
            self.assertEqual(RecordingComfyServer.upload_records[0]["overwrite"], "true")

            expected_rel = f"studio/{expected_asset_name}"
            self.assertEqual(RecordingComfyServer.graph["14"]["inputs"]["image"], expected_rel)
            self.assertEqual(RecordingComfyServer.graph["110:13"]["inputs"]["batch_size"], 2)
            self.assertEqual(RecordingComfyServer.graph["115:37"]["inputs"]["seed"], 555666)

            legacy_input = self.comfy_dir / "input" / "studio" / "legacy_ref.png"
            legacy_input.parent.mkdir(parents=True, exist_ok=True)
            legacy_input.write_bytes(sample_png_bytes((16, 16), (200, 120, 30)))
            legacy_run = self.call(
                "/api/studio/workflows/CunnyLite-EX-V1.json/run",
                {
                    "positive": "1girl, legacy",
                    "negative": "lowres",
                    "overrides": {"35:image": "studio/legacy_ref.png [input]", "98:ipadapter_enabled": True},
                    "randomSeed": False,
                },
            )
            legacy_sha = str(legacy_run["inputAssets"]["35:image"])
            self.assertEqual(len(legacy_sha), 64)
            self.assertEqual(len(RecordingComfyServer.upload_records), 2)
            self.assertEqual(
                RecordingComfyServer.graph["35"]["inputs"]["image"],
                f"studio/asset-{legacy_sha[:16]}.png",
            )

            # 6. The tunnel keeps its local URL when the remote input is lost.
            colab_url = self.start_http_server(RecordingComfyServer)
            colab_inst: list[dict[str, object]] = [
                {"id": "colab-1", "kind": "colab", "name": "Colab-T4", "url": colab_url, "online": True}
            ]
            remote_run = {
                "overrides": {"14:image": "studio/missing.png", "98:controlnet_enabled": True},
                "inputAssets": {"14:image": pose_sha},
                "randomSeed": False,
            }
            run_url = "/api/studio/workflows/CunnyLite-EX-V1.json/run"
            with patch("comfy_studio.api.runtime_bridge.instances", return_value=colab_inst):
                self.call("/api/studio/instance?refresh=1")
                self.call(run_url, remote_run)
                self.assertEqual(len(RecordingComfyServer.upload_records), 3)
                self.call(run_url, remote_run)
                self.assertEqual(len(RecordingComfyServer.upload_records), 3)
                with patch.object(RecordingComfyServer, "staged_input_exists", False):
                    self.call(run_url, remote_run)
                self.assertEqual(len(RecordingComfyServer.upload_records), 4)

    def test_comfy_http_400_validation_error_parsing_and_passthrough(self) -> None:
        raw_err = {
            "error": {
                "type": "prompt_outputs_failed_validation",
                "message": "Prompt outputs failed validation",
                "details": "",
            },
            "node_errors": {
                "14": {
                    "class_type": "LoadImage",
                    "errors": [
                        {
                            "type": "value_not_in_list",
                            "message": "Value not in list",
                            "details": "image: 'example.png' not in ['studio/a.png']",
                        }
                    ],
                },
                "92": {
                    "class_type": "LoadImage",
                    "errors": [
                        {
                            "type": "value_not_in_list",
                            "message": "Value not in list",
                            "details": "image: 'prompt-ide/erase-mask.png' not in list",
                        }
                    ],
                },
            },
        }
        summary, details = format_comfy_http_error(400, json.dumps(raw_err))
        self.assertIn("LoadImage(14)", summary)
        self.assertIn("example.png", summary)
        self.assertIn("共 2 处节点错误", summary)
        self.assertEqual(details["httpStatus"], 400)
        self.assertEqual(len(cast(list[object], details["nodeErrors"])), 2)

        RecordingComfyServer.prompt_error_400 = raw_err
        fake_url = self.start_http_server(RecordingComfyServer)
        fake_inst: list[dict[str, object]] = [
            {"id": "local-1", "kind": "local", "name": "MockComfy", "url": fake_url, "online": True}
        ]
        with patch("comfy_studio.api.runtime_bridge.instances", return_value=fake_inst):
            self.call("/api/studio/instance?refresh=1")
            status, raw = self.call_raw(
                "/api/studio/workflows/CunnyLite-EX-V1.json/run",
                {"positive": "1girl", "negative": "lowres", "overrides": {}, "randomSeed": False},
            )
        self.assertEqual(status, 502)
        payload = json.loads(raw)
        self.assertEqual(payload["code"], "COMFYUI_HTTP_ERROR")
        self.assertIn("LoadImage(14)", payload["message"])
        self.assertEqual(payload["details"]["nodeErrors"][0]["nodeId"], "14")
        self.assertEqual(payload["details"]["nodeErrors"][0]["classType"], "LoadImage")

    def test_reference_upload_stays_on_selected_cloud_after_probe_miss_and_lost_reply(self) -> None:
        cloud_url = self.start_http_server(RecordingComfyServer)
        local_url = self.start_http_server(RecordingComfyServer)
        cloud = {"kind": "colab", "name": "Mock Cloud", "url": cloud_url, "online": True}
        local = {"kind": "local", "name": "Mock Local", "url": local_url, "online": True}
        probe_result = [cloud, local]
        with patch("comfy_studio.api.runtime_bridge.instances", return_value=probe_result):
            self.call("/api/studio/instance", {"url": cloud_url})
            cloud["online"] = False
            self.assertEqual(self.call("/api/studio/instance?refresh=1")["active"]["url"], cloud_url)
            raw = sample_png_bytes((20, 16), (14, 90, 180))
            with patch.object(RecordingComfyServer, "drop_upload_reply", True):
                uploaded = self.call(
                    "/api/studio/media/upload",
                    {
                        "filename": "reference.png",
                        "imageBase64": base64.b64encode(raw).decode(),
                    },
                )
            name = uploaded["filename"]
            self.assertEqual(RecordingComfyServer.upload_records, [{"name": name, "overwrite": "true"}] * 2)
            self.assertEqual(RecordingComfyServer.staged_inputs, {(int(cloud_url.rsplit(":", 1)[1]), name)})
            self.assertEqual(self.server.context.image_path(uploaded["sha256"]).read_bytes(), raw)

    def test_prerun_safety_auto_disables_missing_slots_and_blocks_img2img(self) -> None:
        RecordingComfyServer.load_images = ["remote_only.png"]
        RecordingComfyServer.view_404 = True
        fake_url = self.start_http_server(RecordingComfyServer)
        remote_inst: list[dict[str, object]] = [
            {"id": "colab-1", "kind": "colab", "name": "Colab-L4", "url": fake_url, "online": True}
        ]
        with patch("comfy_studio.api.runtime_bridge.instances", return_value=remote_inst):
            self.call("/api/studio/instance?refresh=1")

            # 1. Remote missing default placeholders auto-disables pose/reference/eraseMask toggles
            run_defaults = self.call(
                "/api/studio/workflows/CunnyLite-EX-V1.json/run",
                {
                    "positive": "1girl",
                    "negative": "lowres",
                    "overrides": {
                        "98:controlnet_enabled": True,
                        "98:ipadapter_enabled": True,
                        "98:mask_erase_enabled": True,
                    },
                    "randomSeed": False,
                },
            )
            ov = run_defaults["params"]["overrides"]
            self.assertFalse(ov["98:controlnet_enabled"])
            self.assertFalse(ov["98:ipadapter_enabled"])
            self.assertFalse(ov["98:mask_erase_enabled"])
            self.assertNotIn("14", RecordingComfyServer.graph)
            self.assertNotIn("35", RecordingComfyServer.graph)
            self.assertNotIn("92", RecordingComfyServer.graph)

            # 2. Explicitly cleared image slots also disable their toggles
            run_cleared = self.call(
                "/api/studio/workflows/CunnyLite-EX-V1.json/run",
                {
                    "positive": "1girl",
                    "negative": "lowres",
                    "overrides": {
                        "14:image": "",
                        "35:image": "",
                        "92:image": "",
                        "98:controlnet_enabled": True,
                        "98:ipadapter_enabled": True,
                        "98:mask_erase_enabled": True,
                    },
                    "randomSeed": False,
                },
            )
            self.assertFalse(run_cleared["params"]["overrides"]["98:controlnet_enabled"])
            self.assertFalse(run_cleared["params"]["overrides"]["98:ipadapter_enabled"])
            self.assertFalse(run_cleared["params"]["overrides"]["98:mask_erase_enabled"])

            # 3. Img2img (source == "scene") without valid scene image fails clearly with 400 MISSING_INPUT_IMAGE
            status, raw = self.call_raw(
                "/api/studio/workflows/CunnyLite-EX-V1.json/run",
                {
                    "positive": "1girl",
                    "negative": "lowres",
                    "overrides": {"98:source": "scene", "8:image": ""},
                    "randomSeed": False,
                },
            )
            self.assertEqual(status, 400)
            err = json.loads(raw)
            self.assertEqual(err["code"], "MISSING_INPUT_IMAGE")
            self.assertIn("图生图模式", err["message"])

            # 4. Local input/ file pushed automatically to remote Colab when missing from remote LoadImage list
            local_pose = self.comfy_dir / "input" / "studio" / "local_pose.png"
            local_pose.parent.mkdir(parents=True, exist_ok=True)
            local_pose.write_bytes(sample_png_bytes((18, 18), (50, 210, 140)))
            run_pushed = self.call(
                "/api/studio/workflows/CunnyLite-EX-V1.json/run",
                {
                    "positive": "1girl, pose",
                    "negative": "lowres",
                    "overrides": {"14:image": "studio/local_pose.png", "98:controlnet_enabled": True},
                    "randomSeed": False,
                },
            )
            pushed_sha = str(run_pushed["inputAssets"]["14:image"])
            self.assertEqual(len(pushed_sha), 64)
            self.assertTrue(run_pushed["params"]["overrides"]["98:controlnet_enabled"])
            self.assertEqual(
                RecordingComfyServer.graph["14"]["inputs"]["image"],
                f"studio/asset-{pushed_sha[:16]}.png",
            )

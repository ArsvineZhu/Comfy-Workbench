"""Unit & API tests for Studio model provenance, fast thumbs, NSFW protection, state precedence, and run trace."""

from __future__ import annotations

import hashlib
import io
import json
import os
import queue
import struct
import time
import unittest
import urllib.parse
from pathlib import Path
from typing import cast
from unittest.mock import patch

from PIL import Image, PngImagePlugin

from _studio_test_helpers import FakeComfyServer, StudioTestCase, sample_png_bytes
from comfy_studio.assets.models import AssetTagEntry, NsfwCacheRecord
from comfy_studio.assets.store import AssetStore
from comfy_studio.studio.media.gallery import get_or_create_thumbnail, list_gallery_images
from comfy_studio.studio.media.models import (
    extract_remote_catalog_snapshot,
    list_models,
    merge_deployed_remote_model,
)
from comfy_studio.studio.store import StudioStore
from comfy_studio.studio.types import JsonObject
from comfy_studio.studio.workflows.catalog import build_workflow_schema
from comfy_studio.vision.nsfw_guard import (
    evaluate_image_fast_visual,
    evaluate_prompt_text_nsfw,
    evaluate_tags_nsfw,
)


def _minimal_safetensors_bytes(metadata: dict[str, str] | None = None) -> bytes:
    header = {"__metadata__": metadata or {}}
    header_bytes = json.dumps(header, ensure_ascii=False).encode("utf-8")
    pad = (-len(header_bytes)) % 8
    header_bytes += b" " * pad
    return struct.pack("<Q", len(header_bytes)) + header_bytes


def _minimal_trace_workflow() -> dict[str, object]:
    return {
        "last_node_id": 6,
        "last_link_id": 5,
        "nodes": [
            {"id": 1, "type": "PromptIDE", "pos": [0, 0], "widgets_values": ["", ""]},
            {
                "id": 2,
                "type": "CheckpointLoaderSimple",
                "pos": [0, 100],
                "outputs": [{"name": "MODEL", "type": "MODEL", "links": [1]}],
                "widgets_values": ["base_v1.safetensors"],
            },
            {
                "id": 3,
                "type": "KSampler",
                "pos": [200, 100],
                "inputs": [{"name": "model", "type": "MODEL", "link": 1}],
                "widgets_values": [42, "randomize", 28, 6.0, "euler_ancestral", "normal", 1.0],
            },
        ],
        "links": [[1, 2, 0, 3, 0, "MODEL"]],
        "groups": [],
        "config": {},
        "extra": {},
        "version": 0.4,
    }


class StudioMediaAndNsfwTests(StudioTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.comfy_dir = self.setup_mock_comfy_root("mock_comfy")

    def test_gallery_details_read_current_metadata_even_when_list_timestamp_is_unchanged(self) -> None:
        path = self.comfy_dir / "output" / "sample.png"

        def write_image(prompt: str) -> None:
            metadata = PngImagePlugin.PngInfo()
            metadata.add_text("parameters", prompt)
            with Image.new("RGB", (8, 8)) as image:
                image.save(path, pnginfo=metadata)

        endpoint = "/api/studio/media/metadata?scope=output&path=sample.png"
        write_image("beach")
        before = path.stat()
        self.assertEqual(self.call(endpoint)["positive"], "beach")
        self.call("/api/studio/media/images?scope=output")
        write_image("field")
        os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        self.assertEqual(path.stat().st_size, before.st_size)
        self.assertEqual(self.call(endpoint)["positive"], "field")

    def test_models_provenance_disk_cache_and_deployed_persistence(self) -> None:
        local_lora = self.comfy_dir / "models" / "loras" / "local_char.safetensors"
        local_lora.write_bytes(_minimal_safetensors_bytes({"ss_tag_frequency": "{}"}))
        cache_file = Path(self.tmp.name) / "model_meta_v1.json"

        lora_proj_ckpt = Path(self.tmp.name) / "lora_projects" / "demo_proj" / "04_output" / "checkpoints"
        lora_proj_ckpt.mkdir(parents=True)
        trained_file = lora_proj_ckpt / "demo_proj_v1.safetensors"
        trained_file.write_bytes(_minimal_safetensors_bytes())

        deployed_cache = merge_deployed_remote_model(None, session="colab-1", filename="deployed_locon.safetensors")
        with StudioStore(self.server.context.db_path) as store:
            store.save_remote_catalog("colab", "colab-1", deployed_cache)

        catalog = list_models(
            "lora",
            comfy_root=self.comfy_dir,
            cache_file=cache_file,
            remote_cache=deployed_cache,
            lora_projects_dir=Path(self.tmp.name) / "lora_projects",
            active_instance={"name": "colab-1", "kind": "colab", "online": False},
        )
        self.assertTrue(cache_file.is_file())
        catalog_items = cast(list[JsonObject], catalog["items"])
        by_rel: dict[str, JsonObject] = {str(it["relativePath"]): it for it in catalog_items}
        self.assertIn("local_char.safetensors", by_rel)
        self.assertIn("deployed_locon.safetensors", by_rel)
        self.assertIn("projects/demo_proj/demo_proj_v1.safetensors", by_rel)
        self.assertEqual(by_rel["deployed_locon.safetensors"]["sources"], ["remote_cached"])
        self.assertEqual(by_rel["projects/demo_proj/demo_proj_v1.safetensors"]["sources"], ["lora_output"])

        snap = extract_remote_catalog_snapshot(
            {
                "LoraLoader": {"input": {"required": {"lora_name": [["cloud_style.safetensors"]]}}},
                "CheckpointLoaderSimple": {"input": {"required": {"ckpt_name": [["base_sdxl.safetensors"]]}}},
            },
            {"name": "colab-gpu", "kind": "colab", "online": True},
        )
        self.assertEqual(snap["lora"], ["cloud_style.safetensors"])
        self.assertEqual(snap["checkpoint"], ["base_sdxl.safetensors"])

        api_res = self.call("/api/studio/media/models?kind=lora")
        api_items = cast(list[JsonObject], api_res["items"])
        rels: dict[str, JsonObject] = {str(it["relativePath"]): it for it in api_items}
        self.assertIn("deployed_locon.safetensors", rels)
        self.assertIn("projects/demo_proj/demo_proj_v1.safetensors", rels)
        self.assertEqual(api_res["sourceInfo"]["loraOutputCount"], 1)

    def test_gallery_thumbnails_archived_merge_and_remote_sync(self) -> None:
        local_out = self.comfy_dir / "output" / "local_render.png"
        local_out.write_bytes(sample_png_bytes((48, 48), (40, 90, 180)))
        thumb_dir = Path(self.tmp.name) / ".cache" / "thumbs"

        thumb_1 = get_or_create_thumbnail(
            "output", "local_render.png", max_width=160, cache_dir=thumb_dir, comfy_root=self.comfy_dir
        )
        self.assertTrue(thumb_1.is_file())
        mtime_1 = thumb_1.stat().st_mtime_ns
        thumb_2 = get_or_create_thumbnail(
            "output", "local_render.png", max_width=160, cache_dir=thumb_dir, comfy_root=self.comfy_dir
        )
        self.assertEqual(thumb_1, thumb_2)
        self.assertEqual(mtime_1, thumb_2.stat().st_mtime_ns)

        asset = self.import_sample_image(filename="hub_item.png", size=(40, 40), color=(30, 120, 200))
        self.assertIn("thumbUrl", asset)
        status, webp_bytes, headers = self.request(
            f"/api/assets/{asset['sha256']}/thumb?w=160&token={self.STUDIO_TOKEN}", auth=False
        )
        self.assertEqual(status, 200)
        self.assertEqual(webp_bytes[:4], b"RIFF")
        self.assertIn("immutable", str(headers.get("Cache-Control") or ""))

        archived_entry: JsonObject = {
            "id": "archived:cloud_only.png",
            "scope": "output",
            "filename": "cloud_only.png",
            "subfolder": "",
            "relativePath": "cloud_only.png",
            "sizeBytes": 128,
            "modifiedAt": 100,
            "thumbUrl": f"/api/assets/{asset['sha256']}/thumb?w=320",
            "imageUrl": f"/api/assets/{asset['sha256']}/image",
            "hasMetadata": True,
            "localSha256": str(asset["sha256"]),
        }
        archived: list[tuple[int, str, JsonObject]] = [(9_999_999_999, "cloud_only.png", archived_entry)]
        listed = list_gallery_images("output", comfy_root=self.comfy_dir, archived_items=archived)
        listed_items = cast(list[JsonObject], listed["items"])
        sources: dict[str, object] = {str(it["relativePath"]): it.get("source") for it in listed_items}
        self.assertEqual(sources["cloud_only.png"], "archived")
        self.assertEqual(sources["local_render.png"], "local")
        listed_source_info = cast(JsonObject, listed["sourceInfo"])
        self.assertEqual(listed_source_info["archivedCount"], 1)

        fake_url = self.start_http_server(FakeComfyServer)
        fake_inst: list[dict[str, object]] = [
            {
                "id": "local-1",
                "kind": "local",
                "name": "MockComfy",
                "url": fake_url,
                "online": True,
                "checkpoints": [],
                "loras": [],
                "hardware": None,
            }
        ]
        with patch("comfy_studio.api.runtime_bridge.instances", return_value=fake_inst):
            self.call("/api/studio/instance?refresh=1")
            synced_1 = self.call("/api/studio/media/sync", {})
            self.assertEqual(synced_1["syncedCount"], 1)
            self.assertTrue((self.comfy_dir / "output" / "out.png").is_file())
            synced_2 = self.call("/api/studio/media/sync", {})
            self.assertEqual(synced_2["syncedCount"], 0)
            self.assertGreaterEqual(synced_2["skippedCount"], 1)

    def test_remote_gallery_refreshes_snapshot_and_keeps_instances_separate(self) -> None:
        class GalleryComfy(FakeComfyServer):
            render = "render-a.png"
            prompt_id = "one"
            extra = False

            def do_GET(self) -> None:
                if not self.path.startswith("/history?"):
                    super().do_GET()
                    return
                history = {
                    self.prompt_id: {"outputs": {"8": {"images": [{"filename": self.render, "type": "output"}]}}}
                }
                if self.extra:
                    history["newer"] = {"outputs": {"8": {"images": [{"filename": "later.png", "type": "output"}]}}}
                self._reply_json(history)

        class OtherComfy(GalleryComfy):
            render = "new-a.png"
            prompt_id = "one"
            extra = False

        first, second = self.start_http_server(GalleryComfy), self.start_http_server(OtherComfy)
        instances = [
            {"id": url, "url": url, "name": name, "kind": "local", "online": True}
            for url, name in ((first, "First"), (second, "Second"))
        ]
        route = "/api/studio/media/images?scope=output&source=remote&limit=24"
        with patch("comfy_studio.api.runtime_bridge.instances", return_value=instances):
            self.call("/api/studio/instance", {"url": first}, method="POST")
            self.assertEqual(self.call(route)["items"][0]["filename"], "render-a.png")
            GalleryComfy.render = "new-a.png"
            self.assertEqual(self.call(route)["items"][0]["filename"], "render-a.png")
            first_item = self.call(route + "&refresh=true")["items"][0]
            self.assertEqual(first_item["filename"], "new-a.png")
            local_data = sample_png_bytes(color=(180, 90, 30))
            (self.comfy_dir / "output" / "new-a.png").write_bytes(local_data)
            result, body = self.call_raw(first_item["imageUrl"])
            self.assertEqual(result, 200)
            remote_data = sample_png_bytes((24, 24), (60, 120, 220))
            self.assertEqual(body, remote_data)
            origin_query = urllib.parse.urlencode({"scope": "output", "path": "new-a.png", "instance": first})
            metadata = self.call(f"/api/studio/media/metadata?{origin_query}")
            self.assertEqual((metadata["item"]["width"], metadata["item"]["height"]), (24, 24))
            staged = self.call(
                "/api/studio/media/stage-output", {"scope": "output", "path": "new-a.png", "instance": first}
            )
            self.assertEqual(staged["sha256"], hashlib.sha256(remote_data).hexdigest())
            self.call(
                "/api/media/nsfw/check",
                {"items": [{"id": "first", "scope": "output", "path": "new-a.png", "remote": first_item["remote"]}]},
            )
            self.assertIn("nsfw", self.call(route)["items"][0])
            GalleryComfy.extra = True
            items = self.call(route + "&refresh=true")["items"]
            self.assertEqual(
                next(item for item in items if item["filename"] == "new-a.png")["thumbUrl"], first_item["thumbUrl"]
            )
            GalleryComfy.prompt_id = "replacement"
            items = self.call(route + "&refresh=true")["items"]
            self.assertNotEqual(
                next(item for item in items if item["filename"] == "new-a.png")["thumbUrl"], first_item["thumbUrl"]
            )
            self.call("/api/studio/instance", {"url": second}, method="POST")
            second_item = self.call(route)["items"][0]
            self.assertEqual(second_item["filename"], first_item["filename"])
            self.assertNotEqual(second_item["imageUrl"], first_item["imageUrl"])
            self.assertNotEqual(second_item["thumbUrl"], first_item["thumbUrl"])
            self.assertNotIn("nsfw", second_item)
            self.assertEqual(self.call_raw(first_item["imageUrl"]), (200, remote_data))

    def test_nsfw_guard_tiers_cache_and_settings(self) -> None:
        settings_res = self.call("/api/system/settings")
        self.assertEqual(settings_res["settings"]["showTagTranslations"], "on")
        updated = self.call("/api/system/settings", {"showTagTranslations": "off"})
        self.assertEqual(updated["settings"]["showTagTranslations"], "off")
        self.call("/api/system/settings", {"showTagTranslations": "on"})

        verdict_explicit = evaluate_tags_nsfw([("Rating", "explicit", 0.91), ("General", "1girl", 0.99)])
        self.assertIsNotNone(verdict_explicit)
        assert verdict_explicit is not None
        self.assertTrue(verdict_explicit.is_nsfw)
        self.assertEqual(verdict_explicit.level, "explicit")

        verdict_safe = evaluate_tags_nsfw(
            [("Rating", "general", 0.95), ("General", "1girl", 0.98), ("General", "smile", 0.88)]
        )
        self.assertIsNotNone(verdict_safe)
        assert verdict_safe is not None
        self.assertFalse(verdict_safe.is_nsfw)
        self.assertEqual(verdict_safe.level, "safe")

        self.assertIsNotNone(evaluate_prompt_text_nsfw("1girl, nude, nipples"))
        self.assertIsNone(evaluate_prompt_text_nsfw("1girl, blue sky, smile"))

        cool_img = Image.new("RGB", (96, 96), (30, 80, 170))
        self.assertFalse(evaluate_image_fast_visual(cool_img).is_nsfw)

        asset = self.import_sample_image(filename="tagged.png", size=(32, 32), color=(40, 80, 140))
        sha = str(asset["sha256"])
        with AssetStore(self.server.context.db_path) as store:
            store.replace_asset_tags(sha, [AssetTagEntry(sha, "Rating", "explicit", 0.94)])
            self.assertIn(sha, store.get_asset_tags_many([sha]))
            rec = NsfwCacheRecord("custom:1", 1, 2, True, "explicit", 0.94, "pixai", "2026-12-05T00:00:00Z")
            store.upsert_nsfw_cache(rec)
            self.assertEqual(store.get_nsfw_cache_many(["custom:1"])["custom:1"].level, "explicit")

        png_meta = PngImagePlugin.PngInfo()
        png_meta.add_text(
            "prompt",
            json.dumps(
                {"1": {"class_type": "PromptIDE", "inputs": {"positive": "1girl, topless, nude", "negative": ""}}}
            ),
        )
        buf = io.BytesIO()
        Image.new("RGB", (64, 64), (40, 100, 160)).save(buf, format="PNG", pnginfo=png_meta)
        (self.comfy_dir / "output" / "prompt_r18.png").write_bytes(buf.getvalue())

        check_res = self.call(
            "/api/media/nsfw/check",
            {
                "items": [
                    {"id": "a1", "sha256": sha},
                    {"id": "out1", "scope": "output", "path": "prompt_r18.png"},
                    {"id": "p1", "promptText": "1girl, explicit, nipples"},
                    {"id": "p2", "promptText": "1girl, sweater, library"},
                ]
            },
        )["results"]
        self.assertTrue(check_res["a1"]["isNsfw"])
        self.assertEqual(check_res["a1"]["source"], "pixai")
        self.assertTrue(check_res["out1"]["isNsfw"])
        self.assertEqual(check_res["out1"]["source"], "prompt_meta")
        self.assertTrue(check_res["p1"]["isNsfw"])
        self.assertFalse(check_res["p2"]["isNsfw"])

    def test_archived_outputs_identify_pose_and_final_and_use_separate_visual_verdict(self) -> None:
        pose_sha = self.import_sample_image(size=(24, 42), color=(1, 2, 3))["sha256"]
        final_sha = self.import_sample_image(size=(48, 84), color=(20, 90, 180))["sha256"]
        self.server.context.record_studio_run(
            {
                "submissionId": "stage-run",
                "workflowId": "e4f05503-254d-440f-af31-13e24da53edb",
                "outputs": [
                    {"filename": "mask.png", "type": "temp", "nodeExecutionId": "24", "localSha256": pose_sha},
                    {"filename": "base.png", "type": "output", "nodeExecutionId": "75", "localSha256": final_sha},
                    {"filename": "result.png", "type": "output", "nodeExecutionId": "77", "localSha256": final_sha},
                ],
            }
        )
        res = self.call(
            "/api/media/nsfw/check",
            {
                "items": [
                    {"id": "prompt", "sha256": pose_sha, "promptText": "nude"},
                    {"id": "pixels", "sha256": pose_sha, "imageOnly": True},
                ]
            },
        )["results"]
        self.assertTrue(res["prompt"]["isNsfw"])
        self.assertFalse(res["pixels"]["isNsfw"])
        for run in (self.call("/api/history/runs/stage-run"), self.call("/api/history/runs")["runs"][0]):
            outputs = run["outputs"]
            self.assertEqual([out["stage"] for out in outputs], ["pose", "base", "final"])
            self.assertNotIn("nsfw", outputs[0])
            self.assertEqual((outputs[2]["width"], outputs[2]["height"]), (48, 84))
            self.assertGreater(outputs[2]["sizeBytes"], 0)

    def test_nsfw_pixai_refinement_broadcasts_sse_event_and_batches_cache(self) -> None:
        asset = self.import_sample_image(filename="refine_me.png", size=(48, 48), color=(40, 80, 140))
        sha = str(asset["sha256"])
        sub_q = self.server.context.comfy_bridge.subscribe()
        self.addCleanup(self.server.context.comfy_bridge.unsubscribe, sub_q)

        with (
            patch.object(self.server.context.nsfw_service, "_pixai_ready", return_value=True),
            patch.object(
                self.server.context,
                "tag_raw_cached",
                return_value={"rating": {"explicit": 0.93}, "general": {"1girl": 0.99}},
            ),
        ):
            res = self.call("/api/media/nsfw/check", {"items": [{"id": "r1", "sha256": sha}]})["results"]
            self.assertEqual(res["r1"]["source"], "fast_visual")

            found_event: dict[str, object] | None = None
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                try:
                    raw_msg = sub_q.get(timeout=0.1)
                except queue.Empty:
                    continue
                parsed = cast(dict[str, object], json.loads(raw_msg))
                if parsed.get("event") == "nsfw_verdict":
                    found_event = parsed
                    break

        self.assertIsNotNone(found_event)
        assert found_event is not None
        self.assertEqual(found_event.get("type"), "nsfw_verdict")
        data = cast(dict[str, object], found_event["data"])
        self.assertEqual(data["key"], f"asset:{sha}")
        verdict = cast(dict[str, object], data["verdict"])
        self.assertTrue(verdict["isNsfw"])
        self.assertEqual(verdict["source"], "pixai")
        cached = self.server.context.asset_store.get_nsfw_cache_many([f"asset:{sha}"])
        self.assertEqual(cached[f"asset:{sha}"].source, "pixai")

    def test_state_precedence_and_run_traceability_end_to_end(self) -> None:
        wf_path = self.comfy_dir / "user" / "default" / "workflows" / "TraceTest.json"
        wf_path.write_text(json.dumps(_minimal_trace_workflow()), encoding="utf-8")

        schema = build_workflow_schema(
            "TraceTest.json",
            {"3:steps": 40, "steps": 18, "2:ckpt_name": "override.safetensors", "checkpoint": "stale.safetensors"},
            "2026-12-05T00:00:00Z",
            comfy_root=self.comfy_dir,
        )
        state_map = cast(dict[str, object], schema["state"])
        self.assertEqual(state_map["3:steps"], 40)
        self.assertEqual(state_map["2:ckpt_name"], "override.safetensors")

        fake_url = self.start_http_server(FakeComfyServer)
        fake_inst: list[dict[str, object]] = [
            {
                "id": "local-1",
                "kind": "local",
                "name": "MockComfy",
                "url": fake_url,
                "online": True,
                "checkpoints": ["base_v1.safetensors"],
                "loras": [],
                "hardware": None,
            }
        ]
        with (
            patch("comfy_studio.api.runtime_bridge.instances", return_value=fake_inst),
            patch.object(FakeComfyServer, "job_status", "in_progress"),
        ):
            self.call("/api/studio/instance?refresh=1")
            run_resp = self.call(
                "/api/studio/workflows/TraceTest.json/run",
                {
                    "positive": "1girl, smile",
                    "negative": "lowres",
                    "overrides": {"3:steps": 36, "3:cfg": 7.5},
                    "randomSeed": False,
                    "batchSize": 2,
                    "collectionTitle": "Demo Col",
                    "sceneTitle": "Scene A",
                },
            )
            submission_id = run_resp["id"]
            _ = self.wait_for_batch_state(submission_id, "running")
            run_resp = self.call(f"/api/history/runs/{submission_id}")
            self.assertEqual(run_resp["params"]["summary"]["steps"], 36)
            self.assertEqual(run_resp["params"]["summary"]["cfg"], 7.5)
            self.assertEqual(run_resp["params"]["collectionTitle"], "Demo Col")
            self.assertEqual(run_resp["params"]["batchSize"], 2)

            runs_running = self.call("/api/history/runs")["runs"]
            self.assertEqual(runs_running[0]["submissionId"], run_resp["submissionId"])
            self.assertEqual(runs_running[0]["state"], "running")

            FakeComfyServer.job_status = "completed"
            deadline = time.monotonic() + 5.0
            finished_run: dict[str, object] | None = None
            while time.monotonic() < deadline:
                latest_runs = self.call("/api/history/runs")["runs"]
                if latest_runs and latest_runs[0]["state"] == "succeeded":
                    finished_run = cast(dict[str, object], latest_runs[0])
                    break
                time.sleep(0.05)

            self.assertIsNotNone(finished_run)
            assert finished_run is not None
            outputs = cast(list[dict[str, object]], finished_run["outputs"])
            self.assertGreaterEqual(len(outputs), 1)
            sha = str(outputs[0]["localSha256"])

            meta = self.call(f"/api/studio/media/metadata?scope=output&path=out.png&sha256={sha}")
            self.assertIsNotNone(meta.get("runRecord"))
            self.assertEqual(meta["runRecord"]["submissionId"], run_resp["submissionId"])
            self.assertEqual(meta["runRecord"]["params"]["summary"]["steps"], 36)
            self.assertEqual(meta["positive"], "1girl, smile")

    def test_lora_item_auto_tags_preserved_beside_caption_override(self) -> None:
        self.call("/api/lora/projects", {"name": "copytest"})
        sample = self.import_sample_image(filename="lora_sample.png", size=(32, 32), color=(90, 110, 150))
        sha = str(sample["sha256"])
        self.call("/api/lora/projects/copytest/items", {"sha256": sha})
        raw_tags_path = Path(self.tmp.name) / "lora_projects" / "copytest" / "03_reports" / "raw_tags.json"
        raw_tags_path.parent.mkdir(parents=True, exist_ok=True)
        raw_tags_path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "images": {
                        sha: {
                            "categories": {
                                "general": {"1girl": 0.95, "solo": 0.91},
                                "rating": {"general": 0.98},
                            }
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        self.call("/api/lora/projects/copytest/caption", {"sha256": sha, "captionOverride": "1girl, solo, hand_typed"})
        proj_detail = self.call("/api/lora/projects/copytest")
        items = cast(list[JsonObject], proj_detail["items"])
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["tags"], ["1girl", "solo", "hand_typed"])
        self.assertEqual(items[0]["autoTags"], ["1girl", "solo"])


if __name__ == "__main__":
    unittest.main()

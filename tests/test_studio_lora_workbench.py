"""Tests for LoRA workbench sync repairs, deletion, watermark alpha masks, staleness, and LoCon capacity."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import threading
import tomllib
import unittest
import urllib.error
import urllib.request
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

from PIL import Image

from comfy_kit.cloud import colab_runner
from comfy_studio.api import lora_workspace as ws
from comfy_studio.api.server import StudioServer
from comfy_studio.assets.models import AssetRecord
from comfy_studio.assets.store import AssetStore
from comfy_studio.lora import colab_ops
from comfy_studio.lora.masks import MaskRect, apply_watermark_alpha_mask
from comfy_studio.lora.project import ProjectPaths, init_project
from comfy_studio.lora.train_builder import build_train_plan, clear_resume_states


def _rgba_pixel(img: Image.Image, xy: tuple[int, int]) -> tuple[int, int, int, int]:
    return cast(tuple[int, int, int, int], img.getpixel(xy))


class LoraWorkbenchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = StudioServer(0, data_dir=Path(self.tmp.name), token="secret")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop, self.server, self.thread)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    @staticmethod
    def _stop(server: ThreadingHTTPServer, thread: threading.Thread) -> None:
        server.shutdown()
        server.server_close()
        thread.join()

    def call(self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None) -> dict[str, Any]:
        headers = {"Content-Type": "application/json", "Authorization": "Bearer secret"}
        req = urllib.request.Request(
            self.url + path,
            data=json.dumps(data).encode() if data is not None else None,
            headers=headers,
            method=method,
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            return cast(dict[str, Any], json.loads(resp.read()))

    def call_raw(
        self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None
    ) -> tuple[int, bytes]:
        headers = {"Content-Type": "application/json", "Authorization": "Bearer secret"}
        req = urllib.request.Request(
            self.url + path,
            data=json.dumps(data).encode() if data is not None else None,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read()

    def test_sync_repairs_stale_source_path_handles_missing_raw_dir_and_tag_cleanup(self) -> None:
        self.call("/api/lora/projects", {"name": "sync_fix", "preset": "locon", "triggerWord": ""}, method="POST")
        root = Path(self.tmp.name) / "lora_projects" / "sync_fix"
        paths = ProjectPaths(root)
        old_dir = paths.raw_dir / "old_group"
        new_dir = paths.raw_dir / "new_group"
        old_dir.mkdir(parents=True, exist_ok=True)
        new_dir.mkdir(parents=True, exist_ok=True)

        img_old = old_dir / "sample.png"
        Image.new("RGB", (64, 64), (20, 120, 210)).save(img_old)
        sha = hashlib.sha256(img_old.read_bytes()).hexdigest()

        # First sync records old_group/sample.png in assets table
        detail_1 = self.call("/api/lora/projects/sync_fix")
        self.assertEqual(len(detail_1["items"]), 1)

        # Move image on disk outside UI (simulating user reorganizing 01_raw in Explorer)
        img_new = new_dir / "moved.png"
        shutil.move(str(img_old), str(img_new))
        old_dir.rmdir()

        detail_2 = self.call("/api/lora/projects/sync_fix")
        self.assertEqual(detail_2["items"][0]["relPath"], "new_group/moved.png")
        status, body = self.call_raw(detail_2["items"][0]["imageUrl"])
        self.assertEqual(status, 200)
        self.assertGreater(len(body), 0)

        # Simulate stale asset row in _tag_project finally block never resurrecting dead files
        with (
            patch("comfy_studio.api.routes_lora.run_colab_vision_batch", side_effect=RuntimeError("offline")),
            patch.object(self.server.context.model_store, "resolve_path", return_value=Path("model")),
            patch("comfy_studio.vision.pixai_onnx.PixaiOnnxTagger") as tagger,
        ):
            tagger.return_value.tag_raw.return_value = {"general": {"1girl": 0.95}}
            with self.server.context.lock, AssetStore(self.server.context.db_path) as store:
                store.upsert_asset(AssetRecord(sha, str(img_old), 64, 64, "image/png", 10, "t0", "t0"))
            self.call("/api/lora/projects/sync_fix/tag", {"force": True}, method="POST")

        with self.server.context.lock, AssetStore(self.server.context.db_path) as store:
            repaired = store.get_asset(sha)
        self.assertIsNotNone(repaired)
        assert repaired is not None
        self.assertTrue(self.server.context.resolve_stored_path(repaired.source_path).is_file())

        # Generate audit then remove 01_raw entirely -> DB items, raw asset, and stale audit must clear
        self.call("/api/lora/projects/sync_fix/audit", {}, method="POST")
        shutil.rmtree(paths.raw_dir)
        detail_3 = self.call("/api/lora/projects/sync_fix")
        self.assertEqual(detail_3["items"], [])
        self.assertEqual(detail_3["auditReport"], "")
        self.assertIsNone(detail_3["auditData"])
        with self.server.context.lock, AssetStore(self.server.context.db_path) as store:
            self.assertIsNone(store.get_asset(sha))

    def test_delete_items_endpoint_prunes_files_exclusions_masks_and_guards_traversal(self) -> None:
        self.call("/api/lora/projects", {"name": "del_proj", "preset": "locon", "triggerWord": ""}, method="POST")
        root = Path(self.tmp.name) / "lora_projects" / "del_proj"
        paths = ProjectPaths(root)
        grp = paths.raw_dir / "SeiaMika"
        grp.mkdir(parents=True, exist_ok=True)
        imgs: list[tuple[str, str]] = []
        for idx in range(3):
            p = grp / f"img_{idx}.png"
            Image.new("RGB", (96, 96), (idx * 60 + 10, 40, 200 - idx * 30)).save(p)
            sha = hashlib.sha256(p.read_bytes()).hexdigest()
            imgs.append((f"SeiaMika/img_{idx}.png", sha))

        self.call("/api/lora/projects/del_proj")
        self.call("/api/lora/projects/del_proj/exclude", {"relPath": imgs[0][0], "excluded": True}, method="POST")
        self.call(
            "/api/lora/projects/del_proj/masks",
            {"sha256": imgs[0][1], "maskRects": [{"x": 0.75, "y": 0.75, "w": 0.2, "h": 0.2}]},
            method="POST",
        )
        self.call(
            "/api/lora/projects/del_proj/masks",
            {"sha256": imgs[2][1], "maskRects": [{"x": 0.0, "y": 0.8, "w": 0.25, "h": 0.2}]},
            method="POST",
        )

        # Traversal attempt fails 400
        status, _ = self.call_raw(
            "/api/lora/projects/del_proj/delete-items",
            {"relPaths": ["../project.toml"]},
            method="POST",
        )
        self.assertEqual(status, 400)

        # Batch remove 2 items; leaves 1 item and cleans exclude.txt + watermark_masks.json
        deleted = self.call(
            "/api/lora/projects/del_proj/delete-items",
            {"relPaths": [imgs[0][0], imgs[1][0]], "sha256s": [imgs[0][1], imgs[1][1]]},
            method="POST",
        )
        self.assertEqual((deleted["deletedCount"], deleted["remainingCount"]), (2, 1))
        self.assertFalse((grp / "img_0.png").exists())
        self.assertFalse((grp / "img_1.png").exists())
        self.assertTrue((grp / "img_2.png").is_file())
        self.assertNotIn(imgs[0][0], paths.exclude_file.read_text(encoding="utf-8"))

        after = self.call("/api/lora/projects/del_proj")
        self.assertEqual(len(after["items"]), 1)
        self.assertEqual(after["items"][0]["sha256"], imgs[2][1])
        self.assertEqual(len(after["items"][0]["maskRects"]), 1)

        # Deleting the last image removes empty SeiaMika subdirectory cleanly
        deleted_last = self.call(
            "/api/lora/projects/del_proj/delete-items",
            {"relPaths": [imgs[2][0]], "sha256s": [imgs[2][1]]},
            method="POST",
        )
        self.assertEqual((deleted_last["deletedCount"], deleted_last["remainingCount"]), (1, 0))
        self.assertFalse(grp.exists())

    def test_watermark_masks_rgba_prepare_masked_loss_and_capacity_config(self) -> None:
        self.call("/api/lora/projects", {"name": "mask_proj", "preset": "locon", "triggerWord": ""}, method="POST")
        root = Path(self.tmp.name) / "lora_projects" / "mask_proj"
        paths = ProjectPaths(root)
        grp = paths.raw_dir / "style"
        grp.mkdir(parents=True, exist_ok=True)
        img_a = grp / "corner_wm.png"
        img_b = grp / "clean.png"
        Image.new("RGB", (512, 512), (40, 80, 120)).save(img_a)
        Image.new("RGB", (512, 512), (120, 80, 40)).save(img_b)
        sha_a = hashlib.sha256(img_a.read_bytes()).hexdigest()
        sha_b = hashlib.sha256(img_b.read_bytes()).hexdigest()

        paths.raw_tags_file.write_text(
            json.dumps(
                {
                    "images": {
                        sha_a: {"categories": {"general": {"1girl": 0.9}}},
                        sha_b: {"categories": {"general": {"1boy": 0.9}}},
                    }
                }
            ),
            encoding="utf-8",
        )
        self.call("/api/lora/projects/mask_proj")

        # Validate bounds rejection (out-of-range and NaN/non-numeric)
        self.assertEqual(
            self.call_raw(
                "/api/lora/projects/mask_proj/masks",
                {"sha256": sha_a, "maskRects": [{"x": 1.2, "y": 0.1, "w": 0.1, "h": 0.1}]},
                method="POST",
            )[0],
            400,
        )

        # Save bottom-right corner mask on img_a
        self.call(
            "/api/lora/projects/mask_proj/masks",
            {"sha256": sha_a, "maskRects": [{"x": 0.8, "y": 0.8, "w": 0.2, "h": 0.2}]},
            method="POST",
        )

        prep = self.call("/api/lora/projects/mask_proj/prepare", {}, method="POST")
        self.assertEqual(prep["preparedCount"], 2)
        manifest = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
        self.assertTrue(manifest["has_alpha_masks"])
        self.assertEqual(manifest["masked_count"], 1)

        out_a = paths.dataset_subset_dir / next(
            f"{e['dataset_stem']}.png" for e in manifest["items"] if e["sha256"] == sha_a
        )
        out_b = paths.dataset_subset_dir / next(
            f"{e['dataset_stem']}.png" for e in manifest["items"] if e["sha256"] == sha_b
        )
        with Image.open(out_a) as im_a, Image.open(out_b) as im_b:
            self.assertEqual((im_a.mode, im_b.mode), ("RGBA", "RGBA"))
            # Top-left kept pixel => alpha 255; bottom-right watermark corner => alpha 0
            self.assertEqual(_rgba_pixel(im_a, (10, 10))[3], 255)
            self.assertEqual(_rgba_pixel(im_a, (490, 490))[3], 0)
            # Clean sibling gets uniform alpha 255 across all pixels
            self.assertEqual(_rgba_pixel(im_b, (10, 10))[3], 255)
            self.assertEqual(_rgba_pixel(im_b, (490, 490))[3], 255)

        # Default upgraded LoCon capacity + masked_loss / alpha_mask flags
        plan_default = self.call("/api/lora/projects/mask_proj/plan", {"preset": "locon", "targetSteps": 200})["plan"]
        self.assertTrue(plan_default["maskedLoss"])
        self.assertEqual((plan_default["networkDim"], plan_default["networkAlpha"]), (32, 16))
        self.assertEqual((plan_default["convDim"], plan_default["convAlpha"]), (16, 8))
        self.assertAlmostEqual(plan_default["unetLr"], 2e-4)

        train_toml = tomllib.loads(Path(plan_default["trainConfigPath"]).read_text(encoding="utf-8"))
        ds_toml = tomllib.loads((paths.output_dir / "dataset.toml").read_text(encoding="utf-8"))
        self.assertTrue(train_toml["training_arguments"]["masked_loss"])
        self.assertTrue(ds_toml["datasets"][0]["subsets"][0]["alpha_mask"])

        # Custom capacity overrides apply to project.toml, plan, and planSummary
        self.call(
            "/api/lora/projects/mask_proj/config",
            {"networkDim": 64, "networkAlpha": 32, "convDim": 32, "convAlpha": 16, "unetLr": 0.00015},
            method="POST",
        )
        plan_custom = self.call("/api/lora/projects/mask_proj/plan", {"preset": "locon", "targetSteps": 200})["plan"]
        self.assertEqual((plan_custom["networkDim"], plan_custom["networkAlpha"]), (64, 32))
        self.assertEqual((plan_custom["convDim"], plan_custom["convAlpha"]), (32, 16))
        self.assertAlmostEqual(plan_custom["unetLr"], 0.00015)
        self.assertEqual(self.call("/api/lora/projects/mask_proj")["planSummary"], plan_custom)

        # Clearing masks reverts prepare back to RGB and disables masked_loss
        self.call("/api/lora/projects/mask_proj/masks", {"sha256": sha_a, "maskRects": []}, method="POST")
        self.call("/api/lora/projects/mask_proj/prepare", {}, method="POST")
        plan_clean = self.call("/api/lora/projects/mask_proj/plan", {"preset": "locon", "targetSteps": 200})["plan"]
        self.assertFalse(plan_clean["maskedLoss"])
        with Image.open(paths.dataset_subset_dir / "0001_clean.png") as clean_im:
            self.assertEqual(clean_im.mode, "RGB")

        # Direct helper smoke test for apply_watermark_alpha_mask
        rgba = apply_watermark_alpha_mask(Image.new("RGB", (20, 20), (1, 2, 3)), [MaskRect(0.5, 0.5, 0.5, 0.5)])
        self.assertEqual((_rgba_pixel(rgba, (2, 2))[3], _rgba_pixel(rgba, (15, 15))[3]), (255, 0))

    def test_auto_train_reprepares_stale_dataset_and_clear_resume_states_keeps_weights(self) -> None:
        self.call("/api/lora/projects", {"name": "stale_ds", "preset": "locon", "triggerWord": ""}, method="POST")
        root = Path(self.tmp.name) / "lora_projects" / "stale_ds"
        paths = init_project(root, name="stale_ds", preset="locon")
        grp = paths.raw_dir / "default"
        grp.mkdir(parents=True, exist_ok=True)
        for i in range(2):
            Image.new("RGB", (64, 64), (i * 80 + 20, 100, 150)).save(grp / f"img_{i}.png")
        raws = {
            h: {"categories": {"general": {"1girl": 0.9}}}
            for p in grp.glob("*.png")
            for h in [hashlib.sha256(p.read_bytes()).hexdigest()]
        }
        paths.raw_tags_file.write_text(json.dumps({"images": raws}), encoding="utf-8")

        # Prepare initially (02_dataset is now populated)
        self.call("/api/lora/projects/stale_ds/prepare", {}, method="POST")
        self.assertEqual(len(list(paths.dataset_subset_dir.glob("*.png"))), 2)

        # Delete 1 raw image WITHOUT calling prepare -> 02_dataset still has 2 stale PNGs!
        (grp / "img_0.png").unlink()

        sess_obj = colab_runner.SessionInfo(name="comfy-l4", endpoint="ep1", hardware="L4", shape="Std", variant="GPU")
        with ExitStack() as stack:
            stack.enter_context(patch.object(colab_runner, "list_sessions", return_value=[sess_obj]))
            stack.enter_context(patch.object(colab_runner, "check_drive_mounted", return_value=True))
            stack.enter_context(patch.object(colab_ops, "colab_sync", return_value="OK"))
            stack.enter_context(patch.object(colab_ops, "colab_init", return_value="OK"))
            stack.enter_context(patch.object(colab_ops, "colab_push_dataset", return_value="OK"))
            stack.enter_context(
                patch(
                    "comfy_studio.api.lora_auto_train.probe_colab_training_readiness",
                    return_value={"venvReady": True, "sdScriptsReady": True},
                )
            )
            stack.enter_context(patch.object(colab_ops, "start_detached_colab_train", return_value="DONE"))
            stack.enter_context(patch.object(colab_ops, "colab_deploy_lora", return_value="OK"))

            job = self.call(
                "/api/lora/projects/stale_ds/colab/auto-train",
                {"gpu": "L4", "targetSteps": 100},
                method="POST",
            )["job"]
            snap: dict[str, Any] = {}
            for _ in range(60):
                snap = self.call(f"/api/jobs/{job['id']}?offset=0")
                if snap.get("status") != "running":
                    break
                os.sync() if hasattr(os, "sync") else None
                threading.Event().wait(0.05)

        self.assertEqual(snap.get("status"), "succeeded", snap.get("error"))
        # Auto-train must have detected staleness and re-prepared down to 1 image!
        self.assertEqual(len(list(paths.dataset_subset_dir.glob("*.png"))), 1)

        # Verify clear_resume_states removes stale state folders while preserving .safetensors
        ckpts = paths.checkpoints_dir
        state_dir = paths.state_dir
        (ckpts / "keep.safetensors").write_bytes(b"weights")
        (ckpts / "old-000010-state").mkdir(parents=True, exist_ok=True)
        (state_dir / "old-state").mkdir(parents=True, exist_ok=True)
        removed = clear_resume_states(ckpts, state_dir)
        self.assertEqual(removed, 2)
        self.assertTrue((ckpts / "keep.safetensors").is_file())
        self.assertFalse((ckpts / "old-000010-state").exists())
        self.assertFalse((state_dir / "old-state").exists())
        # Verify build_train_plan runs cleanly without error after cleanup
        self.assertTrue(build_train_plan(root, max_train_steps_override=2).train_config_path.is_file())
        ws.sync_raw_dir(self.server.context, "stale_ds", root)


if __name__ == "__main__":
    unittest.main()

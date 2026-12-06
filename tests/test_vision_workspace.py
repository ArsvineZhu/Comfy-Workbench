"""Visual analysis membership is independent of shared image storage."""

from __future__ import annotations

import base64
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from _studio_test_helpers import StudioTestCase, sample_png_bytes
from comfy_studio.assets.models import LoraProjectItem, LoraProjectRecord


class VisionWorkspaceTests(StudioTestCase):
    def test_workspace_only_contains_explicitly_added_assets_and_removal_preserves_references(self) -> None:
        generated = self.import_sample_image()
        pose = self.import_sample_image(color=(0, 0, 0))
        sha = generated["sha256"]
        store = self.server.context.asset_store
        timestamp = "2026-12-06T00:00:00Z"
        store.upsert_lora_project(LoraProjectRecord("project", "portrait", "base", "subject", timestamp, timestamp))
        store.upsert_lora_item(LoraProjectItem("project", sha, "default", None, False, timestamp))
        self.server.context.record_studio_run(
            {
                "submissionId": "run-1",
                "instanceKind": "local",
                "instanceName": "test",
                "workflowId": "test",
                "state": "succeeded",
                "createdAt": timestamp,
                "updatedAt": timestamp,
                "title": "Test",
                "positive": "",
                "negative": "",
                "outputs": [{"filename": "result.png", "subfolder": "", "type": "output", "localSha256": sha}],
                "raw": {},
            }
        )

        self.assertEqual(self.call("/api/vision/workspace")["assets"], [])
        self.call("/api/vision/workspace", {"sha256": sha})
        self.call("/api/vision/workspace", {"sha256": sha})
        self.assertEqual([item["sha256"] for item in self.call("/api/vision/workspace")["assets"]], [sha])
        self.assertNotEqual(sha, pose["sha256"])

        self.call(f"/api/vision/workspace/{sha}", method="DELETE")
        self.assertEqual(self.call("/api/vision/workspace")["assets"], [])
        self.assertEqual(self.request(generated["imageUrl"])[1], sample_png_bytes())
        self.assertEqual(store.list_lora_items("project")[0].sha256, sha)
        archived = self.call("/api/history/runs/run-1")
        self.assertEqual(archived["outputs"][0]["localSha256"], sha)
        self.assertEqual(self.request(archived["outputs"][0]["localImageUrl"])[1], sample_png_bytes())
        self.call("/api/vision/workspace", {"sha256": sha})
        self.assertEqual(self.call("/api/vision/workspace")["assets"][0]["sha256"], sha)

    def test_import_and_gallery_selection_add_to_workspace(self) -> None:
        imported = self.call(
            "/api/vision/workspace",
            {"imageBase64": base64.b64encode(sample_png_bytes()).decode()},
        )["asset"]
        root = Path(self.tmp.name) / "comfy"
        (root / "output").mkdir(parents=True)
        gallery_bytes = sample_png_bytes(color=(10, 20, 30))
        (root / "output" / "result.png").write_bytes(gallery_bytes)
        with patch.object(self.server.context, "local_runtime", SimpleNamespace(existing_root=root)):
            selected = self.call("/api/studio/media/vision", {"scope": "output", "path": "result.png"})["asset"]
        self.assertEqual(self.request(selected["imageUrl"])[1], gallery_bytes)
        self.assertEqual(
            {item["sha256"] for item in self.call("/api/vision/workspace")["assets"]},
            {imported["sha256"], selected["sha256"]},
        )

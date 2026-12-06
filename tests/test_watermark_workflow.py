"""Watermark regions are reviewed before being used by LoRA training."""

from __future__ import annotations

import time
from unittest.mock import patch

from _studio_test_helpers import StudioTestCase


class WatermarkWorkflowTests(StudioTestCase):
    def test_confirmed_regions_follow_an_image_into_lora_without_overwriting_project_edits(self) -> None:
        asset = self.import_sample_image()
        sha = asset["sha256"]
        path = f"/api/vision/watermarks/{sha}"
        regions = [{"x": 0.75, "y": 0.8, "w": 0.2, "h": 0.15}]
        self.assertEqual(self.call(path)["maskRects"], [])
        self.assertEqual(self.call(path, {"maskRects": regions}, method="PUT")["maskRects"], regions)
        self.call("/api/lora/projects", {"name": "watermark-test", "preset": "locon", "triggerWord": ""})
        self.call("/api/lora/projects/watermark-test/items", {"sha256": sha})
        self.assertEqual(self.call("/api/lora/projects/watermark-test")["items"][0]["maskRects"], regions)

        project_regions = [{"x": 0.1, "y": 0.1, "w": 0.1, "h": 0.1}]
        self.call("/api/lora/projects/watermark-test/masks", {"sha256": sha, "maskRects": project_regions})
        self.call("/api/lora/projects/watermark-test/items", {"sha256": sha})
        self.assertEqual(self.call("/api/lora/projects/watermark-test")["items"][0]["maskRects"], project_regions)
        self.assertEqual(self.call(path)["maskRects"], regions)

    def test_project_scan_caches_suggestions_without_changing_training_masks(self) -> None:
        asset = self.import_sample_image()
        sha = asset["sha256"]
        self.call("/api/lora/projects", {"name": "scan-test", "preset": "locon", "triggerWord": ""})
        self.call("/api/lora/projects/scan-test/items", {"sha256": sha})
        candidate = {"x": 0.8, "y": 0.8, "w": 0.15, "h": 0.1, "confidence": 0.82}
        with patch.object(self.server.context, "detect_watermarks", return_value=[candidate]):
            job = self.call("/api/lora/projects/scan-test/watermark-scan", {})["job"]
            deadline = time.monotonic() + 3
            while job["status"] == "running" and time.monotonic() < deadline:
                time.sleep(0.02)
                job = self.call(f"/api/jobs/{job['id']}")
        self.assertEqual(job["status"], "succeeded")
        self.assertEqual(self.call(f"/api/vision/watermarks/{sha}")["candidates"], [candidate])
        item = self.call("/api/lora/projects/scan-test")["items"][0]
        self.assertEqual(item["watermarkCandidates"], 1)
        self.assertEqual(item["maskRects"], [])
        self.call(
            "/api/lora/projects/scan-test/masks",
            {"sha256": sha, "maskRects": [{"x": 0.8, "y": 0.8, "w": 0.15, "h": 0.1}]},
        )
        self.assertEqual(self.call("/api/lora/projects/scan-test")["items"][0]["watermarkCandidates"], 0)
        self.call(f"/api/vision/watermarks/{sha}/suggestions", method="DELETE")
        self.assertIsNone(self.call(f"/api/vision/watermarks/{sha}")["candidates"])

    def test_detection_suggests_regions_without_modifying_saved_regions(self) -> None:
        asset = self.import_sample_image()
        sha = asset["sha256"]
        path = f"/api/vision/watermarks/{sha}"
        candidate = {"x": 0.8, "y": 0.8, "w": 0.15, "h": 0.1, "confidence": 0.82}
        with patch.object(self.server.context, "detect_watermarks", return_value=[candidate], create=True):
            self.assertEqual(self.call(f"{path}/detect", {})["candidates"], [candidate])
        self.assertEqual(self.call(path)["maskRects"], [])

    def test_region_validation_rejects_invalid_coordinates(self) -> None:
        sha = self.import_sample_image()["sha256"]
        status = self.call_status(
            f"/api/vision/watermarks/{sha}", {"maskRects": [{"x": 1.2, "y": 0, "w": 0.2, "h": 0.2}]}, method="PUT"
        )
        self.assertEqual(status, 400)

"""Tests for LoRA cleaned tag counts, blacklist/threshold config, and per-image caption overrides."""

from __future__ import annotations

import hashlib
import json
import tempfile
import threading
import tomllib
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

from PIL import Image

from comfy_studio.api.server import StudioServer
from comfy_studio.lora.project import ProjectPaths


class LoraTagManagementTests(unittest.TestCase):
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

    def call_status(self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None) -> int:
        headers = {"Content-Type": "application/json", "Authorization": "Bearer secret"}
        req = urllib.request.Request(
            self.url + path,
            data=json.dumps(data).encode() if data is not None else None,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status
        except urllib.error.HTTPError as err:
            with err:
                return err.code

    def test_cleaned_tag_counts_filtering_and_caption_overrides(self) -> None:
        self.call("/api/lora/projects", {"name": "tag_mgr", "preset": "locon", "triggerWord": ""}, method="POST")
        root = Path(self.tmp.name) / "lora_projects" / "tag_mgr"
        paths = ProjectPaths(root)
        group_dir = paths.raw_dir / "group_a"
        group_dir.mkdir(parents=True, exist_ok=True)
        img1 = group_dir / "sample1.png"
        img2 = group_dir / "sample2.png"
        Image.new("RGB", (640, 640), (30, 80, 140)).save(img1)
        Image.new("RGB", (640, 640), (140, 80, 30)).save(img2)
        sha1 = hashlib.sha256(img1.read_bytes()).hexdigest()
        sha2 = hashlib.sha256(img2.read_bytes()).hexdigest()

        general_1: dict[str, float] = {
            **{f"valid_tag_{i:02d}": round(0.95 - i * 0.02, 2) for i in range(1, 17)},
            "sunlight": 0.22,
            "ai-generated_art_(topic)": 0.85,
            "content_rating": 0.80,
            "censored": 0.78,
            "cel_shading": 0.88,
        }
        general_2: dict[str, float] = {
            "1girl": 0.96,
            "solo": 0.92,
            "censored": 0.81,
            "backlighting": 0.24,
        }
        raw_payload = {
            "images": {
                sha1: {
                    "categories": {
                        "general": general_1,
                        "meta": {"ai-generated": 0.99, "ai-assisted": 0.92},
                        "rating": {"rating:e": 0.95},
                    }
                },
                sha2: {
                    "categories": {
                        "general": general_2,
                        "meta": {"ai-generated": 0.97},
                        "rating": {"rating:s": 0.99},
                    }
                },
            }
        }
        paths.raw_tags_file.parent.mkdir(parents=True, exist_ok=True)
        paths.raw_tags_file.write_text(json.dumps(raw_payload), encoding="utf-8")

        detail_1 = self.call("/api/lora/projects/tag_mgr")
        items_by_sha = {item["sha256"]: item for item in detail_1["items"]}
        item1 = items_by_sha[sha1]
        self.assertEqual(len(item1["tagsPreview"]), 12)
        # 16 valid_tag_* + censored = 17; sunlight (<0.26) and blacklisted terms are omitted.
        self.assertEqual(item1["tagCount"], 17)
        self.assertGreater(item1["tagCount"], 12)
        self.assertEqual(len(item1["tags"]), 17)
        for blocked in ("ai-generated", "ai-assisted", "rating:e", "ai-generated art (topic)", "content rating"):
            self.assertNotIn(blocked, item1["tags"])

        # Prepare creates dataset .txt files cleanly without meta/rating/default-blacklist tags
        prep = self.call("/api/lora/projects/tag_mgr/prepare", {})
        self.assertEqual(prep["preparedCount"], 2)
        manifest = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
        txt_by_sha = {
            entry["sha256"]: paths.dataset_subset_dir / f"{entry['dataset_stem']}.txt" for entry in manifest["items"]
        }
        caption1 = txt_by_sha[sha1].read_text(encoding="utf-8")
        for blocked in ("ai-generated", "ai-assisted", "rating:e", "ai-generated art (topic)", "content rating"):
            self.assertNotIn(blocked, caption1)
        self.assertIn("censored", caption1)
        self.assertNotIn("sunlight", caption1)

        # Updating config updates TOML, live detail(), and already-prepared .txt files
        updated_proj = self.call(
            "/api/lora/projects/tag_mgr/config",
            {
                "extraBlacklist": ["censored"],
                "keepTags": ["cel_shading"],
                "generalThreshold": 0.20,
            },
            method="POST",
        )["project"]
        self.assertEqual(updated_proj["generalThreshold"], 0.2)
        self.assertEqual(updated_proj["extraBlacklist"], ["censored"])
        self.assertEqual(updated_proj["keepTags"], ["cel shading"])

        toml_data = tomllib.loads(paths.config_file.read_text(encoding="utf-8"))
        self.assertEqual(toml_data["general_threshold"], 0.2)
        self.assertEqual(toml_data["extra_blacklist"], ["censored"])
        self.assertEqual(toml_data["keep_tags"], ["cel shading"])

        detail_2 = self.call("/api/lora/projects/tag_mgr")
        item1_after = next(i for i in detail_2["items"] if i["sha256"] == sha1)
        self.assertNotIn("censored", item1_after["tags"])
        self.assertIn("cel shading", item1_after["tags"])
        self.assertIn("sunlight", item1_after["tags"])
        self.assertEqual(item1_after["tagCount"], 18)  # 16 valid + cel shading + sunlight

        synced_txt1 = txt_by_sha[sha1].read_text(encoding="utf-8")
        self.assertNotIn("censored", synced_txt1)
        self.assertIn("cel shading", synced_txt1)
        self.assertIn("sunlight", synced_txt1)

        # Invalid threshold returns 400
        self.assertEqual(
            self.call_status("/api/lora/projects/tag_mgr/config", {"generalThreshold": 2.0}, method="POST"),
            400,
        )

        # Per-image caption override updates SQLite + prepared .txt without duplicating 01_raw files
        raw_files_before = sorted(p.name for p in group_dir.iterdir())
        cap_res = self.call(
            "/api/lora/projects/tag_mgr/caption",
            {"sha256": sha2, "captionOverride": "1girl, solo, rim light, dramatic shadow"},
            method="POST",
        )
        self.assertEqual(cap_res["captionOverride"], "1girl, solo, rim light, dramatic shadow")
        self.assertEqual(sorted(p.name for p in group_dir.iterdir()), raw_files_before)
        self.assertEqual(
            txt_by_sha[sha2].read_text(encoding="utf-8"),
            "1girl, solo, rim light, dramatic shadow\n",
        )

        detail_3 = self.call("/api/lora/projects/tag_mgr")
        item2_override = next(i for i in detail_3["items"] if i["sha256"] == sha2)
        self.assertEqual(item2_override["tagCount"], 4)
        self.assertEqual(item2_override["tags"], ["1girl", "solo", "rim light", "dramatic shadow"])

        # Prepare preserves override
        self.call("/api/lora/projects/tag_mgr/prepare", {})
        manifest2 = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
        txt_sha2_after_prep = next(
            paths.dataset_subset_dir / f"{entry['dataset_stem']}.txt"
            for entry in manifest2["items"]
            if entry["sha256"] == sha2
        )
        self.assertEqual(txt_sha2_after_prep.read_text(encoding="utf-8"), "1girl, solo, rim light, dramatic shadow\n")

        # Clearing override restores auto-cleaned tags and syncs prepared .txt
        cleared = self.call(
            "/api/lora/projects/tag_mgr/caption",
            {"sha256": sha2, "captionOverride": None},
            method="POST",
        )
        self.assertIsNone(cleared["captionOverride"])
        restored_text = txt_sha2_after_prep.read_text(encoding="utf-8")
        self.assertIn("backlighting", restored_text)
        self.assertNotIn("censored", restored_text)
        self.assertNotIn("dramatic shadow", restored_text)


if __name__ == "__main__":
    unittest.main()

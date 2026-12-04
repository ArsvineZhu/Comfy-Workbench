"""Tests for LoRA gallery batch tag mutations and prepared caption sync."""

from __future__ import annotations

import hashlib
import json
import tomllib
import unittest
from pathlib import Path

from PIL import Image

from _studio_test_helpers import StudioTestCase
from comfy_studio.lora.project import ProjectPaths


class LoraBatchTagsTests(StudioTestCase):
    def test_batch_tags_add_remove_dedupe_and_sync_prepared_captions(self) -> None:
        self.call("/api/lora/projects", {"name": "batch_proj", "preset": "locon", "triggerWord": ""}, method="POST")
        root = Path(self.tmp.name) / "lora_projects" / "batch_proj"
        paths = ProjectPaths(root)
        grp = paths.raw_dir / "style"
        grp.mkdir(parents=True, exist_ok=True)
        img_a = grp / "a.png"
        img_b = grp / "b.png"
        Image.new("RGB", (64, 64), (30, 80, 140)).save(img_a)
        Image.new("RGB", (64, 64), (140, 80, 30)).save(img_b)
        sha_a = hashlib.sha256(img_a.read_bytes()).hexdigest()
        sha_b = hashlib.sha256(img_b.read_bytes()).hexdigest()

        paths.raw_tags_file.write_text(
            json.dumps(
                {
                    "images": {
                        sha_a: {"categories": {"general": {"1girl": 0.9, "standing": 0.8}}},
                        sha_b: {"categories": {"general": {"1boy": 0.9, "standing": 0.8}}},
                    }
                }
            ),
            encoding="utf-8",
        )
        self.call("/api/lora/projects/batch_proj")
        self.call(
            "/api/lora/projects/batch_proj/caption",
            {"sha256": sha_a, "captionOverride": "MyTrigger, 1girl, standing"},
            method="POST",
        )
        self.call("/api/lora/projects/batch_proj/prepare", {}, method="POST")

        res = self.call(
            "/api/lora/projects/batch_proj/batch-tags",
            {
                "sha256s": [sha_a, sha_b],
                "addTags": ["from_below", "1girl", "from below"],
                "removeTags": ["STANDING"],
            },
            method="POST",
        )
        self.assertEqual((res["ok"], res["updatedCount"], res["skippedCount"]), (True, 2, 0))

        detail = self.call("/api/lora/projects/batch_proj")
        by_sha = {item["sha256"]: item for item in detail["items"]}
        self.assertEqual(by_sha[sha_a]["tags"], ["MyTrigger", "1girl", "from below"])
        self.assertEqual(by_sha[sha_b]["tags"], ["1boy", "from below", "1girl"])

        manifest = json.loads(paths.dataset_manifest_file.read_text(encoding="utf-8"))
        stems = {item["sha256"]: item["dataset_stem"] for item in manifest["items"]}
        txt_a = (paths.dataset_subset_dir / f"{stems[sha_a]}.txt").read_text(encoding="utf-8").strip()
        txt_b = (paths.dataset_subset_dir / f"{stems[sha_b]}.txt").read_text(encoding="utf-8").strip()
        self.assertEqual(txt_a, "MyTrigger, 1girl, from below")
        self.assertEqual(txt_b, "1boy, from below, 1girl")

    def test_batch_tags_validation_rejects_empty_inputs(self) -> None:
        self.call("/api/lora/projects", {"name": "batch_err", "preset": "locon", "triggerWord": ""}, method="POST")
        status_empty_shas, _ = self.call_raw(
            "/api/lora/projects/batch_err/batch-tags",
            {"sha256s": [], "addTags": ["sunlight"], "removeTags": []},
            method="POST",
        )
        self.assertEqual(status_empty_shas, 400)
        status_empty_tags, _ = self.call_raw(
            "/api/lora/projects/batch_err/batch-tags",
            {"sha256s": ["a" * 64], "addTags": [], "removeTags": []},
            method="POST",
        )
        self.assertEqual(status_empty_tags, 400)

    def test_per_project_quick_tag_groups_roundtrip_and_validation(self) -> None:
        self.call("/api/lora/projects", {"name": "quick_proj", "preset": "locon", "triggerWord": ""}, method="POST")
        root = Path(self.tmp.name) / "lora_projects" / "quick_proj"
        paths = ProjectPaths(root)

        initial = self.call("/api/lora/projects/quick_proj")
        self.assertIsNone(initial["project"]["quickTagGroups"])

        updated = self.call(
            "/api/lora/projects/quick_proj/config",
            {
                "quickTagGroups": [
                    {"name": "专属服装", "tags": ["maid_headdress", "maid headdress", "apron", ">_<"]},
                    {"name": "特殊光影", "tags": ["chiaroscuro"]},
                ]
            },
            method="POST",
        )
        expected = [
            {"name": "专属服装", "tags": ["maid headdress", "apron", ">_<"]},
            {"name": "特殊光影", "tags": ["chiaroscuro"]},
        ]
        self.assertEqual(updated["project"]["quickTagGroups"], expected)
        parsed_toml = tomllib.loads(paths.config_file.read_text(encoding="utf-8"))
        self.assertEqual(parsed_toml["quick_tag_groups"], expected)

        reloaded = self.call("/api/lora/projects/quick_proj")
        self.assertEqual(reloaded["project"]["quickTagGroups"], expected)

        cleared = self.call(
            "/api/lora/projects/quick_proj/config",
            {"quickTagGroups": []},
            method="POST",
        )
        self.assertEqual(cleared["project"]["quickTagGroups"], [])

        reset = self.call(
            "/api/lora/projects/quick_proj/config",
            {"quickTagGroups": None},
            method="POST",
        )
        self.assertIsNone(reset["project"]["quickTagGroups"])
        self.assertNotIn("quick_tag_groups", tomllib.loads(paths.config_file.read_text(encoding="utf-8")))

        status_dup, _ = self.call_raw(
            "/api/lora/projects/quick_proj/config",
            {"quickTagGroups": [{"name": "Pose", "tags": []}, {"name": "pose", "tags": []}]},
            method="POST",
        )
        self.assertEqual(status_dup, 400)


if __name__ == "__main__":
    unittest.main()

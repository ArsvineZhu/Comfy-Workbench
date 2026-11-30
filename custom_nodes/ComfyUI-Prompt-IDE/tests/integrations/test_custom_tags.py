from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from typing import override

from prompt_ide._types import JsonObject, is_json_dict, is_object_list
from prompt_ide.integrations.custom_tags import load_custom_tags


class CustomTagOverlayTests(unittest.TestCase):
    folder: tempfile.TemporaryDirectory[str]
    tags_dir: Path

    @override
    def setUp(self) -> None:
        self.folder = tempfile.TemporaryDirectory()
        self.tags_dir = Path(self.folder.name) / "tags"
        self.addCleanup(self.folder.cleanup)

    def test_missing_or_empty_directory_returns_empty_overlay(self) -> None:
        missing = load_custom_tags(self.tags_dir)
        self.assertEqual(missing["revision"], "empty")
        self.assertEqual(missing["files"], [])
        self.assertEqual(missing["entries"], [])

        self.tags_dir.mkdir()
        (self.tags_dir / "README.txt").write_text("ignored", encoding="utf-8")
        (self.tags_dir / ".hidden.csv").write_text("1girl,女孩\n", encoding="utf-8")
        empty = load_custom_tags(self.tags_dir)
        self.assertEqual(empty["revision"], "empty")
        self.assertEqual(empty["files"], [])
        self.assertEqual(empty["entries"], [])

    def test_supports_multiple_csv_schemas_encodings_and_deterministic_override(self) -> None:
        self.tags_dir.mkdir()
        _ = (self.tags_dir / "01_base.csv").write_text(
            "long_hair,初始长发\n"
            "blue_eyes,0,2000000,\"cyan_eyes,blue_eye\",蓝眼\n"
            "custom_pose_tag,自定义姿势\n"
            "bad_single_column_row\n",
            encoding="utf-8-sig",
        )
        _ = (self.tags_dir / "02_amenorira_style.csv").write_text(
            "tag,category,aliases,zh,count,notes\n"
            "long_hair,0,长髪|披肩长发,飘逸长发,6134076,长度超过肩膀的头发\n"
            "original_artist,1,orig_art,原创画师,42,本地补充画师\n",
            encoding="gb18030",
        )
        _ = (self.tags_dir / "03_enhanced_style.csv").write_text(
            "name,cn_name,wiki,post_count,category,nsfw\n"
            "rim_light,\"轮廓光,逆光\",人物边缘强光勾勒,180000,0,0\n",
            encoding="utf-8",
        )

        payload = load_custom_tags(self.tags_dir)
        files = payload.get("files")
        entries = payload.get("entries")
        self.assertTrue(is_object_list(files))
        self.assertTrue(is_object_list(entries))
        if not is_object_list(files) or not is_object_list(entries):
            self.fail("Expected files and entries lists")

        self.assertEqual(len(files), 3)
        by_canonical: dict[str, JsonObject] = {}
        for item in entries:
            if not is_json_dict(item):
                continue
            canonical = item.get("canonical")
            if isinstance(canonical, str):
                by_canonical[canonical] = item

        long_hair = by_canonical["long_hair"]
        long_aliases = long_hair.get("aliases")
        self.assertEqual(long_hair["translation"], "飘逸长发")
        self.assertEqual(long_hair["wiki"], "长度超过肩膀的头发")
        if not is_object_list(long_aliases):
            self.fail("Expected aliases list on long_hair")
        self.assertIn("初始长发", long_aliases)
        self.assertIn("披肩长发", long_aliases)

        self.assertEqual(by_canonical["blue_eyes"]["category"], "General")
        self.assertEqual(by_canonical["blue_eyes"]["count"], 2000000)
        self.assertEqual(by_canonical["blue_eyes"]["translation"], "蓝眼")

        rim_light = by_canonical["rim_light"]
        rim_aliases = rim_light.get("aliases")
        self.assertEqual(rim_light["translation"], "轮廓光")
        if not is_object_list(rim_aliases):
            self.fail("Expected aliases list on rim_light")
        self.assertIn("逆光", rim_aliases)
        self.assertEqual(by_canonical["original_artist"]["category"], "Artist")
        self.assertEqual(by_canonical["custom_pose_tag"]["translation"], "自定义姿势")

        csv_path = self.tags_dir / "01_base.csv"
        old_stat = csv_path.stat()
        _ = csv_path.write_text("custom_pose_tag,新姿势译名\n", encoding="utf-8")
        os.utime(csv_path, ns=(old_stat.st_atime_ns + 1_000_000, old_stat.st_mtime_ns + 1_000_000))

        reloaded = load_custom_tags(self.tags_dir)
        self.assertNotEqual(reloaded["revision"], payload["revision"])
        reloaded_entries = reloaded.get("entries")
        self.assertTrue(is_object_list(reloaded_entries))
        if not is_object_list(reloaded_entries):
            self.fail("Expected reloaded entries list")
        pose = next(
            (item for item in reloaded_entries if is_json_dict(item) and item.get("canonical") == "custom_pose_tag"),
            None,
        )
        self.assertIsNotNone(pose)
        if pose is not None:
            self.assertEqual(pose["translation"], "新姿势译名")

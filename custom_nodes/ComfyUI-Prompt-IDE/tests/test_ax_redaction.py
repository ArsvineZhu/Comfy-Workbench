"""Unit tests for AX redaction matcher, AssetBlock double-content redaction, and subgraph run scrubbing."""

from __future__ import annotations

import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from prompt_ide._types import JsonObject
from prompt_ide.ax.nsfw_catalog import load_nsfw_catalog
from prompt_ide.ax.redaction import (
    REDACTED_IMAGE_TOKEN,
    REDACTED_TOKEN,
    RedactionMatcher,
    redact_rpc_payload,
    redact_work_record,
)
from prompt_ide.ax.run_redaction import redact_run_detail
from tests.helpers import as_dict, as_list, sample_freeze


class TestAxRedaction(unittest.TestCase):
    def test_matcher_regex_flags_underscore_normalization_and_invalid_fallback(self) -> None:
        matcher = RedactionMatcher(["/foo_bar\\d+/i", "secret_token", "/[unclosed/i", ""])
        self.assertEqual(matcher.pattern_count, 3)
        self.assertTrue(matcher.matches_text("prefix FOO_BAR42 suffix"))
        self.assertTrue(matcher.matches_text("secret token"))
        self.assertTrue(matcher.matches_text("/[unclosed/i"))
        self.assertFalse(matcher.matches_text("safe_tag"))

        masked = matcher.redact_opaque("1girl, secret_token; foo_bar99\nwide shot")
        self.assertEqual(masked, f"1girl, {REDACTED_TOKEN}; {REDACTED_TOKEN}\nwide shot")

    def test_asset_block_redacts_both_working_and_pinned_content_and_references(self) -> None:
        work_id = str(uuid4())
        pinned_freeze = sample_freeze(str(uuid4()), redacted_item=True, trigger_raw="pinned_secret")
        working_freeze = sample_freeze(str(uuid4()), redacted_item=True, trigger_raw="working_secret")
        work_record: JsonObject = {
            "freeze": {
                **working_freeze,
                "document": {
                    "kind": "prompt-ide.document",
                    "id": work_id,
                    "title": "AssetBlock Privacy",
                    "references": [],
                    "blockSeparator": {"positive": "\n", "negative": "\n"},
                    "blocks": [
                        {
                            "kind": "asset",
                            "id": str(uuid4()),
                            "label": "资产块",
                            "slot": None,
                            "enabled": True,
                            "locked": False,
                            "before": {"positive": None, "negative": None},
                            "pinned": {
                                "revision": "rev-1",
                                "asset": {
                                    "kind": "prompt-ide.asset",
                                    "id": str(uuid4()),
                                    "title": "Pinned Secret",
                                    "description": "",
                                    "tags": [],
                                    "references": [
                                        {"kind": "image", "provider": "comfy", "id": "img-pin", "name": "secret.png"}
                                    ],
                                    "content": as_dict(as_list(as_dict(pinned_freeze["document"])["blocks"])[0])[
                                        "content"
                                    ],
                                },
                            },
                            "working": as_dict(as_list(as_dict(working_freeze["document"])["blocks"])[0])["content"],
                        }
                    ],
                },
            }
        }
        redacted = redact_work_record(work_record, RedactionMatcher(["secret_neg"], redact_model_triggers=False))
        dumped = json.dumps(redacted, ensure_ascii=False)
        self.assertNotIn("working_secret", dumped)
        self.assertNotIn("pinned_secret", dumped)
        self.assertNotIn("secret_neg", dumped)
        self.assertNotIn("secret.png", dumped)
        self.assertNotIn("img-pin", dumped)
        self.assertIn(REDACTED_IMAGE_TOKEN, dumped)

    def test_run_detail_scrubs_subgraphs_and_named_widgets(self) -> None:
        work_id = str(uuid4())
        run_id = str(uuid4())
        freeze = sample_freeze(work_id, redacted_item=True, trigger_raw="sg_trigger_secret")
        run_record: JsonObject = {
            "submissionId": run_id,
            "createdAt": "2026-12-01T12:01:00+00:00",
            "workflowId": "wf-sg",
            "state": "succeeded",
            "promptId": str(uuid4()),
            "outputs": [{"nodeExecutionId": "75", "filename": "sample.png", "subfolder": "", "type": "output"}],
            "documents": [{"nodeExecutionId": "sub:97", "freeze": freeze}],
            "submittedPrompt": {
                "sub:97": {
                    "class_type": "PromptIDE",
                    "inputs": {"positive": freeze["positive"], "negative": freeze["negative"]},
                },
                "sub:8": {"class_type": "LoadImage", "inputs": {"image": "subgraph_pose.png"}},
            },
            "workflow": {
                "id": "wf-sg",
                "nodes": [
                    {
                        "id": 10,
                        "type": "PromptIDE",
                        "widgets_values": [freeze["positive"], freeze["negative"]],
                        "widgets_values_named": {"positive": freeze["positive"], "negative": freeze["negative"]},
                    }
                ],
                "definitions": {
                    "subgraphs": [
                        {
                            "id": "sg-1",
                            "nodes": [
                                {
                                    "id": 97,
                                    "type": "PromptIDE",
                                    "widgets_values": ["sg_trigger_secret, 1girl", "secret_neg, worst quality"],
                                    "widgets_values_named": {
                                        "positive": "sg_trigger_secret, 1girl",
                                        "negative": "secret_neg, worst quality",
                                    },
                                },
                                {
                                    "id": 8,
                                    "type": "LoadImage",
                                    "widgets_values": ["subgraph_pose.png"],
                                    "widgets_values_named": {"image": "subgraph_pose_named.webp"},
                                    "properties": {
                                        "Node name for S&R": "LoadImage",
                                        "image": "prop_pose.png",
                                        "nested": {"ref": "nested_ref.webp"},
                                    },
                                },
                            ],
                        }
                    ]
                },
            },
        }
        redacted = redact_run_detail(
            run_record,
            RedactionMatcher(["sg_trigger_secret", "secret_neg"], redact_model_triggers=True),
            allow_images=False,
        )
        dumped = json.dumps(redacted, ensure_ascii=False)
        self.assertNotIn("sg_trigger_secret", dumped)
        self.assertNotIn("secret_neg", dumped)
        self.assertNotIn("subgraph_pose.png", dumped)
        self.assertNotIn("subgraph_pose_named.webp", dumped)
        self.assertNotIn("prop_pose.png", dumped)
        self.assertNotIn("nested_ref.webp", dumped)
        self.assertIn(REDACTED_IMAGE_TOKEN, dumped)
        self.assertIn(REDACTED_TOKEN, dumped)

        preserved = redact_run_detail(
            run_record,
            RedactionMatcher(["sg_trigger_secret", "secret_neg"], redact_model_triggers=True),
            allow_images=True,
        )
        preserved_dump = json.dumps(preserved, ensure_ascii=False)
        self.assertIn("prop_pose.png", preserved_dump)
        self.assertIn("nested_ref.webp", preserved_dump)

    def test_redact_rpc_payload_scrubs_command_save_and_revision_mismatch(self) -> None:
        work_id = str(uuid4())
        freeze = sample_freeze(work_id, redacted_item=True, trigger_raw="rpc_secret")
        matcher = RedactionMatcher(["secret_neg"], redact_model_triggers=False)

        dispatch_payload: JsonObject = {"ok": True, "change": {"changed": True, "document": freeze["document"]}}
        dispatch_dump = json.dumps(redact_rpc_payload(dispatch_payload, matcher), ensure_ascii=False)
        self.assertNotIn("rpc_secret", dispatch_dump)
        self.assertNotIn("secret_neg", dispatch_dump)
        self.assertNotIn("private_ref.png", dispatch_dump)
        self.assertIn(REDACTED_TOKEN, dispatch_dump)
        self.assertIn(REDACTED_IMAGE_TOKEN, dispatch_dump)

        save_ok_payload: JsonObject = {
            "ok": True,
            "data": {"revision": "rev-1", "updatedAt": "2026-12-01T12:00:00Z", "freeze": freeze},
        }
        save_ok_dump = json.dumps(redact_rpc_payload(save_ok_payload, matcher), ensure_ascii=False)
        self.assertNotIn("rpc_secret", save_ok_dump)
        self.assertNotIn("secret_neg", save_ok_dump)
        self.assertNotIn("private_ref.png", save_ok_dump)

        mismatch_payload: JsonObject = {
            "ok": False,
            "error": {
                "code": "REVISION_MISMATCH",
                "message": "conflict",
                "retryable": False,
                "details": {"current": {"revision": "rev-2", "freeze": freeze}},
            },
        }
        mismatch_dump = json.dumps(redact_rpc_payload(mismatch_payload, matcher), ensure_ascii=False)
        self.assertNotIn("rpc_secret", mismatch_dump)
        self.assertNotIn("secret_neg", mismatch_dump)
        self.assertNotIn("private_ref.png", mismatch_dump)

    def test_load_nsfw_catalog_gb18030_aliases_custom_override_and_cache(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "prompt-ide"
            origin = root / "integrations" / "semantic" / "data" / "origin_database"
            origin.mkdir(parents=True)
            semantic_csv = origin / "tags_enhanced.csv"
            _ = semantic_csv.write_text(
                "name,cn_name,wiki,post_count,category,nsfw\n"
                "nude,裸体,wiki,700000,0,1\n"
                "breasts,胸部,wiki,5000000,0,1\n"
                "ass,屁股,wiki,800000,0,1\n"
                "pee,尿,wiki,10000,0,1\n"
                "cum,精液,wiki,300000,0,1\n"
                "pussy,阴部,wiki,500000,0,1\n"
                "sex_from_behind,后入,wiki,100000,0,1\n"
                "ahegao,阿黑颜,wiki,80000,0,1\n"
                "panties,内裤,wiki,800000,0,1\n"
                "white_panties,白内裤,wiki,250000,0,1\n"
                "black_panties,黑内裤,wiki,180000,0,0\n"
                "skinned,剥皮,wiki,149,0,1\n"
                "loli,萝莉,wiki,200000,0,1\n"
                "guro,猎奇,wiki,7000,0,1\n"
                "69,六九,wiki,5000,0,1\n"
                "pov,第一人称,wiki,200000,0,1\n"
                "色情,色情内容,wiki,10,0,1\n"
                "ganyu_(genshin_impact),甘雨,wiki,20000,4,1\n"
                "fate/stay_night,命运,wiki,44000,3,1\n"
                "glasses,眼镜,wiki,500000,0,0\n"
                "sunglasses,太阳镜,wiki,100000,0,0\n"
                "speech_bubble,对话框,wiki,100000,0,0\n"
                "floral_print,碎花,wiki,100000,0,0\n"
                "heterochromia,异色瞳,wiki,100000,0,0\n"
                "gothic_lolita,哥特萝莉,wiki,24000,0,0\n"
                "dark-skinned_female,深肤色女性,wiki,260000,0,0\n"
                "skyscraper,摩天大楼,wiki,10000,0,0\n"
                "cucumber,黄瓜,wiki,5000,0,0\n"
                "capybara,水豚,wiki,5000,0,0\n"
                "year_1969,1969年,wiki,100,0,0\n",
                encoding="gb18030",
            )
            alias_json = Path(tmp) / "tags-test.json"
            _ = alias_json.write_text(
                json.dumps({
                    "rows": [
                        ["nude", 0, 1000, ["naked", "/n", "x"]],
                        ["guro", 0, 500, ["gore"]],
                        ["breasts", 0, 9000, ["boobs", "/b"]],
                        ["cum", 0, 600, ["cumshot"]],
                        ["loli", 0, 700, ["lolicon"]],
                        ["ganyu_(genshin_impact)", 4, 2000, []],
                    ]
                }),
                encoding="utf-8",
            )

            catalog = load_nsfw_catalog(root, alias_source=alias_json)
            self.assertTrue(catalog.loaded)
            self.assertIn("tags_enhanced.csv", catalog.sources)
            self.assertIn("tags-test.json", catalog.sources)
            self.assertIs(load_nsfw_catalog(root, alias_source=alias_json), catalog)

            for hit in (
                "nude",
                "naked",
                "nakedgirl",
                "breasts",
                "hugebreasts",
                "white_panties",
                "black_panties",
                "pussylips",
                "cumshot",
                "sex_from_behind",
                "ahegaostyle",
                "gore",
                "loli_vampire",
                "69",
                "(69:1.2)",
                "(nude:1.2)",
                "pov",
                "色情内容",
            ):
                self.assertTrue(catalog.matches_text(hit), f"Expected NSFW hit for {hit!r}")

            for safe in (
                "glasses",
                "sunglasses",
                "speech_bubble",
                "floral_print",
                "heterochromia",
                "gothic_lolita",
                "dark-skinned_female",
                "skyscraper",
                "cucumber",
                "capybara",
                "ganyu_(genshin_impact)",
                "fate/stay_night",
                "(1girl:0.69)",
                "year_1969",
            ):
                self.assertFalse(catalog.matches_text(safe), f"Unexpected SFW false positive for {safe!r}")

            tags_dir = root / "tags"
            tags_dir.mkdir()
            override_csv = tags_dir / "local_nsfw.csv"
            _ = override_csv.write_text("tag,category,nsfw\ncunnystyle,0,1\npov,0,0\n", encoding="utf-8")
            updated = load_nsfw_catalog(root, alias_source=alias_json)
            self.assertTrue(updated.matches_text("cunnystyle"))
            self.assertTrue(updated.matches_text("(cunnystyle_v9:1.2)"))
            self.assertFalse(updated.matches_text("pov"))

            old_stat = override_csv.stat()
            _ = override_csv.write_text("tag,category,nsfw\ncustom_nsfw_term,0,1\n", encoding="utf-8")
            os.utime(override_csv, ns=(old_stat.st_atime_ns + 1_000_000, old_stat.st_mtime_ns + 1_000_000))
            reloaded = load_nsfw_catalog(root, alias_source=alias_json)
            self.assertTrue(reloaded.matches_text("custom_nsfw_term"))
            self.assertTrue(reloaded.matches_text("pov"))

    def test_missing_nsfw_sources_and_nsfw_only_matcher_contract(self) -> None:
        with TemporaryDirectory() as tmp:
            empty_root = Path(tmp) / "empty-ide"
            empty_root.mkdir()
            empty = load_nsfw_catalog(empty_root)
            self.assertFalse(empty.loaded)
            self.assertEqual(empty.tag_count, 0)
            self.assertFalse(empty.matches_text("nude"))

            origin = empty_root / "integrations" / "semantic" / "data" / "origin_database"
            origin.mkdir(parents=True)
            _ = (origin / "tags_enhanced.csv").write_text(
                "name,category,nsfw\nnude,0,1\npussy,0,1\n69,0,1\nglasses,0,0\n",
                encoding="utf-8",
            )
            no_alias = empty_root / "no-aliases.json"
            catalog = load_nsfw_catalog(empty_root, alias_source=no_alias)
            matcher = RedactionMatcher.nsfw_only(catalog)

            freeze = sample_freeze(str(uuid4()), redacted_item=True, trigger_raw="si_endfield")
            doc = as_dict(freeze["document"])
            blocks = as_list(doc["blocks"])
            groups = as_list(as_dict(as_dict(blocks[0])["content"])["groups"])
            pos_lane = as_dict(as_dict(as_dict(groups[0])["lanes"])["positive"])
            neg_lane = as_dict(as_dict(as_dict(groups[0])["lanes"])["negative"])
            items = as_list(as_dict(as_list(pos_lane["runs"])[0])["items"])
            items.append({
                "id": str(uuid4()),
                "before": None,
                "raw": "(69:1.2)",
                "enabled": True,
                "locked": False,
                "interpretation": {"kind": "tag", "canonical": "69"},
                "origin": {"kind": "manual"},
                "categories": [],
            })
            items.append({
                "id": str(uuid4()),
                "before": None,
                "raw": "pussylips",
                "enabled": True,
                "locked": False,
                "interpretation": {"kind": "opaque"},
                "origin": {"kind": "manual"},
                "categories": [],
            })
            as_dict(as_list(neg_lane["runs"])[0])["raw"] = "nude, glasses"

            redacted = redact_work_record({"freeze": freeze}, matcher)
            dumped = json.dumps(redacted, ensure_ascii=False)
            self.assertIn("si_endfield", dumped)
            self.assertIn("private_ref.png", dumped)
            self.assertIn("glasses", dumped)
            self.assertNotIn("69:1.2", dumped)
            self.assertNotIn("pussylips", dumped)
            self.assertNotIn("nude", dumped)
            self.assertIn(REDACTED_TOKEN, dumped)

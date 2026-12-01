"""Unit tests for AX redaction matcher, AssetBlock double-content redaction, and subgraph run scrubbing."""

from __future__ import annotations

import json
import unittest
from uuid import uuid4

from prompt_ide._types import JsonObject
from prompt_ide.ax.redaction import (
    REDACTED_IMAGE_TOKEN,
    REDACTED_TOKEN,
    RedactionMatcher,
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
        self.assertIn(REDACTED_IMAGE_TOKEN, dumped)
        self.assertIn(REDACTED_TOKEN, dumped)

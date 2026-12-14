from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

if str(_ROOT := Path(__file__).resolve().parents[1]) not in sys.path:
    sys.path.insert(0, str(_ROOT))
if True:
    from prompt_ide._types import JsonObject, is_json_dict
    from prompt_ide.hooks import on_prompt


class HookSanitizationTests(unittest.TestCase):
    def test_sanitizes_prompt_ide_widgets_without_dropping_prompt_graph(self) -> None:
        node: JsonObject = json.loads(
            '{"id":1,"type":"PromptIDE","widgets_values":["secret_pos","secret_neg"],"widgets_val'
            'ues_named":{"positive":"secret_pos","negative":"secret_neg"}}'
        )
        request: JsonObject = {
            "prompt": {"1": {"class_type": "PromptIDE", "inputs": {"positive": "a", "negative": "b"}}},
            "extra_data": {"extra_pnginfo": {"workflow": {"nodes": [node]}}},
        }
        result = on_prompt(request)
        self.assertEqual(node["widgets_values"], ["", ""])
        self.assertEqual(node["widgets_values_named"], {"positive": "", "negative": ""})
        prompt_out = result.get("prompt")
        self.assertTrue(is_json_dict(prompt_out))
        assert is_json_dict(prompt_out)
        self.assertIn("1", prompt_out)


if __name__ == "__main__":
    unittest.main()

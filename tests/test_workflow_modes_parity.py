"""Behavioral parity tests between Rust workflow_modes.json spec and Prompt-IDE Python evaluator."""

from __future__ import annotations

import importlib.util
import json
import sys
import types
import unittest
from collections.abc import Callable
from copy import deepcopy
from pathlib import Path
from typing import Protocol, cast
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
RUST_SPEC_PATH = ROOT / "crates" / "workflows" / "spec" / "workflow_modes.json"
PROMPT_IDE_PKG_DIR = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE" / "prompt_ide"
PROMPT_IDE_SPEC_PATH = PROMPT_IDE_PKG_DIR / "workflow_modes.json"
GOLDEN_PATH = ROOT / "tests" / "fixtures" / "workflow_modes_golden.json"


class _PromptIdeModesModule(Protocol):
    normalize_production_prompt: Callable[
        [dict[str, dict[str, object]], list[str] | None],
        dict[str, dict[str, object]],
    ]


def _load_prompt_ide_modes() -> _PromptIdeModesModule:
    pkg_name = "_v2_parity_prompt_ide"
    if f"{pkg_name}.workflow_modes" in sys.modules:
        return cast("_PromptIdeModesModule", sys.modules[f"{pkg_name}.workflow_modes"])

    pkg = types.ModuleType(pkg_name)
    pkg.__path__ = [str(PROMPT_IDE_PKG_DIR)]
    sys.modules[pkg_name] = pkg

    for mod_name in ("_types", "workflow_modes"):
        spec = importlib.util.spec_from_file_location(f"{pkg_name}.{mod_name}", PROMPT_IDE_PKG_DIR / f"{mod_name}.py")
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
    return cast("_PromptIdeModesModule", sys.modules[f"{pkg_name}.workflow_modes"])


class WorkflowModesParityTests(unittest.TestCase):
    def test_workflow_modes_spec_matches_rust_ssot_verbatim(self) -> None:
        self.assertTrue(RUST_SPEC_PATH.is_file(), f"Missing Rust spec: {RUST_SPEC_PATH}")
        self.assertTrue(PROMPT_IDE_SPEC_PATH.is_file(), f"Missing Prompt-IDE spec: {PROMPT_IDE_SPEC_PATH}")
        self.assertEqual(
            PROMPT_IDE_SPEC_PATH.read_bytes(),
            RUST_SPEC_PATH.read_bytes(),
            "prompt_ide/workflow_modes.json diverged from crates/workflows/spec/workflow_modes.json",
        )

    def test_prompt_ide_matches_all_golden_corpus_cases(self) -> None:
        raw = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))
        self.assertIsInstance(raw, dict)
        cases = cast("list[dict[str, object]]", raw["cases"])
        self.assertGreater(len(cases), 0)

        modes_mod = _load_prompt_ide_modes()
        output_node_cls = type("_OutputNode", (), {"OUTPUT_NODE": True})
        regular_node_cls = type("_RegularNode", (), {"OUTPUT_NODE": False})
        output_classes = {"PreviewImage", "SaveImage"}
        for case in cases:
            name = cast("str", case["name"])
            prompt = deepcopy(cast("dict[str, dict[str, object]]", case["prompt"]))
            targets = cast("list[str] | None", case.get("targets"))
            expected = cast("dict[str, dict[str, object]]", case["expected"])
            fake_nodes = types.ModuleType("nodes")
            mappings: dict[str, type] = {}
            for node in prompt.values():
                cls_name = node.get("class_type")
                if isinstance(cls_name, str):
                    mappings[cls_name] = output_node_cls if cls_name in output_classes else regular_node_cls
            fake_nodes.__dict__["NODE_CLASS_MAPPINGS"] = mappings
            with self.subTest(case=name), patch.dict(sys.modules, {"nodes": fake_nodes}):
                actual = modes_mod.normalize_production_prompt(prompt, targets)
                self.assertEqual(actual, expected)


if __name__ == "__main__":
    _ = unittest.main()

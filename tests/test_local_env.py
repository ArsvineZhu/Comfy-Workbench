"""Unit tests for GPU selection, local sync, workflow sanitization, and FineKnobs nodes."""

from __future__ import annotations

import dataclasses
import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest
from types import ModuleType
from typing import cast
from unittest import mock

from comfy_kit import bundled_nodes, gpu, local_env, workflow_sanitizer
from helpers import REPO_ROOT, as_dict, as_list, load_default_cfg


class _FakeImageTensor:
    """Minimal 4D `[B, H, W, C]` sliceable tensor stand-in to test FineKnobs without torch."""

    def __init__(self, data: list[list[list[list[float]]]]) -> None:
        self._data = data

    @property
    def shape(self) -> tuple[int, int, int, int]:
        return (len(self._data), len(self._data[0]), len(self._data[0][0]), len(self._data[0][0][0]))

    def clone(self) -> _FakeImageTensor:
        return _FakeImageTensor([[[list(px) for px in row] for row in img] for img in self._data])

    def __getitem__(self, idx: tuple[slice, slice, slice, slice]) -> list[list[list[list[float]]]]:
        b_s, y_s, x_s, c_s = idx
        return [[[px[c_s] for px in row[x_s]] for row in img[y_s]] for img in self._data[b_s]]

    def __setitem__(self, idx: tuple[slice, slice, slice, slice], val: list[list[list[list[float]]]]) -> None:
        b_s, y_s, x_s, c_s = idx
        b_idx = range(*b_s.indices(len(self._data)))
        y_idx = range(*y_s.indices(self.shape[1]))
        x_idx = range(*x_s.indices(self.shape[2]))
        for bi, b in enumerate(b_idx):
            for yi, y in enumerate(y_idx):
                for xi, x in enumerate(x_idx):
                    self._data[b][y][x][c_s] = val[bi][yi][xi]

    def pixel(self, y: int, x: int) -> list[float]:
        return self._data[0][y][x]


def _load_fineknobs_module() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "fineknobs_test_mod", REPO_ROOT / "custom_nodes/FineKnobs/__init__.py"
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class TestLocalEnvironment(unittest.TestCase):
    def test_nvidia_driver_selects_compatible_pytorch_wheel(self) -> None:
        cfg = load_default_cfg()
        fallback_gpu = gpu.parse_nvidia_smi_output("NVIDIA GeForce RTX 5070 Ti, 16303, 572.60\n")
        with (
            mock.patch.object(gpu.sys, "platform", "win32"),
            mock.patch.object(gpu, "detect_nvidia_gpu", return_value=fallback_gpu),
        ):
            self.assertEqual(gpu.select_backend(cfg).name, "cu128")
            self.assertIn("580", gpu.select_backend(cfg, "cu130").error)

        with mock.patch.object(gpu.sys, "platform", "linux"), mock.patch.object(gpu, "detect_nvidia_gpu") as detect:
            detect.return_value = gpu.GpuInfo("NVIDIA GeForce RTX 5070 Ti", 16303, "580.65.06")
            self.assertEqual(gpu.select_backend(cfg).name, "cu130")
            detect.return_value = None
            self.assertEqual(gpu.select_backend(cfg).name, "cpu")

        with (
            mock.patch.object(gpu.sys, "platform", "darwin"),
            mock.patch.object(gpu.platform, "machine", return_value="arm64"),
        ):
            self.assertEqual(gpu.select_backend(cfg).name, "mps")

    def test_sync_from_local_imports_only_workflows(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "kit"
            comfy = root / "host"
            source = repo / "custom_nodes/ComfyUI-Prompt-IDE/frontend/src/main.ts"
            source.parent.mkdir(parents=True)
            source.write_text("Kit source", encoding="utf-8")
            override = comfy / "custom_nodes/ComfyUI-Prompt-IDE/frontend/src/main.ts"
            override.parent.mkdir(parents=True)
            override.write_text("Local edit", encoding="utf-8")

            workflows = comfy / "user/default/workflows"
            workflows.mkdir(parents=True)
            (workflows / "dummy.json").write_text("{}", encoding="utf-8")

            cfg = load_default_cfg()
            cfg = dataclasses.replace(
                cfg,
                repo_root=repo,
                local=dataclasses.replace(cfg.local, comfy_root=comfy),
                sync=dataclasses.replace(cfg.sync, workflows=["dummy.json"]),
            )
            self.assertEqual(local_env.sync_from_local(cfg), ["dummy.json"])
            self.assertEqual(source.read_text(encoding="utf-8"), "Kit source")
            self.assertTrue((repo / "workflows/dummy.json").is_file())

    def test_sanitize_workflow_data_and_sync_from_local_scrub_private_fields(self) -> None:
        raw_workflow: dict[str, object] = {
            "id": "wf-private",
            "nodes": [
                {
                    "id": 97,
                    "type": "PromptIDE",
                    "widgets_values": ["secret pos", "secret neg", '{"freezeId":"123"}'],
                    "widgets_values_named": {"positive": "secret pos", "negative": "secret neg", "document_json": "x"},
                },
                {
                    "id": 114,
                    "type": "sg-cond",
                    "inputs": [
                        {"name": "text", "type": "STRING", "link": 303, "widget": {"name": "text"}},
                        {"name": "text_1", "type": "STRING", "link": 304, "widget": {"name": "text_1"}},
                    ],
                    "widgets_values": ["cached pos", "cached neg"],
                    "widgets_values_named": {"text": "cached pos", "text_1": "cached neg"},
                },
                {
                    "id": 8,
                    "type": "LoadImage",
                    "properties": {"image": "raw.png", "Node name for S&R": "LoadImage"},
                    "widgets_values": ["my_private_ref.png"],
                    "widgets_values_named": {"image": "my_private_ref.png"},
                },
                {
                    "id": 9,
                    "type": "LoadImage",
                    "widgets_values": ["prompt-ide/shared.png"],
                    "widgets_values_named": {"image": "prompt-ide/shared.png"},
                },
                {
                    "id": 50,
                    "type": "CLIPTextEncode",
                    "inputs": [{"name": "text", "type": "STRING"}],
                    "widgets_values": ["keep unlinked clip"],
                    "widgets_values_named": {"text": "keep unlinked clip"},
                },
            ],
            "definitions": {
                "subgraphs": [
                    {
                        "id": "sg-cond",
                        "inputs": [
                            {"name": "text", "type": "STRING", "linkIds": [184]},
                            {"name": "text_1", "type": "STRING", "linkIds": [185]},
                        ],
                        "nodes": [
                            {
                                "id": 29,
                                "type": "CLIPTextEncode",
                                "inputs": [{"name": "text", "type": "STRING", "link": 184, "widget": {"name": "text"}}],
                                "widgets_values": ["linked clip pos"],
                                "widgets_values_named": {"text": "linked clip pos"},
                            },
                            {
                                "id": 30,
                                "type": "CLIPTextEncode",
                                "inputs": [{"name": "text", "type": "STRING", "link": 185, "widget": {"name": "text"}}],
                                "widgets_values": ["linked clip neg"],
                                "widgets_values_named": {"text": "linked clip neg"},
                            },
                        ],
                        "links": [
                            {"id": 184, "origin_id": -10, "origin_slot": 0, "target_id": 29, "target_slot": 1},
                            {"id": 185, "origin_id": -10, "origin_slot": 1, "target_id": 30, "target_slot": 1},
                        ],
                    }
                ]
            },
            "extra": {
                "prompt_ide": {
                    "bindings": {"scene": {"nodeLocatorId": "8"}},
                    "run": {"submissionId": "sub-1", "documents": [{"nodeExecutionId": "97"}]},
                }
            },
        }

        local_clean = workflow_sanitizer.sanitize_workflow_data(raw_workflow, scrub_private_images=False)
        local_nodes = as_list(local_clean["nodes"])
        n0 = as_dict(local_nodes[0])
        n1 = as_dict(local_nodes[1])
        n2 = as_dict(local_nodes[2])
        n4 = as_dict(local_nodes[4])
        self.assertEqual(n0["widgets_values"], ["", ""])
        self.assertEqual(n0["widgets_values_named"], {"positive": "", "negative": ""})
        self.assertEqual(n1["widgets_values"], ["", ""])
        self.assertEqual(n1["widgets_values_named"], {"text": "", "text_1": ""})
        self.assertNotIn("image", as_dict(n2["properties"]))
        self.assertEqual(n2["widgets_values"], ["my_private_ref.png"])
        self.assertEqual(n4["widgets_values"], ["keep unlinked clip"])
        sg0_nodes = as_list(as_dict(as_list(as_dict(local_clean["definitions"])["subgraphs"])[0])["nodes"])
        self.assertEqual(as_dict(sg0_nodes[0])["widgets_values"], [""])
        self.assertEqual(as_dict(sg0_nodes[1])["widgets_values"], [""])
        local_pi = as_dict(as_dict(local_clean["extra"])["prompt_ide"])
        self.assertNotIn("run", local_pi)
        self.assertIn("bindings", local_pi)

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "kit"
            comfy = root / "host"
            workflows = comfy / "user/default/workflows"
            workflows.mkdir(parents=True)
            (workflows / "secret.json").write_text(json.dumps(raw_workflow), encoding="utf-8")

            cfg = load_default_cfg()
            cfg = dataclasses.replace(
                cfg,
                repo_root=repo,
                local=dataclasses.replace(cfg.local, comfy_root=comfy),
                sync=dataclasses.replace(cfg.sync, workflows=["secret.json"]),
            )
            self.assertEqual(local_env.sync_from_local(cfg), ["secret.json"])
            exported = as_dict(json.loads((repo / "workflows/secret.json").read_text(encoding="utf-8")))
            exp_nodes = as_list(exported["nodes"])
            self.assertEqual(as_dict(exp_nodes[2])["widgets_values"], ["example.png"])
            self.assertEqual(as_dict(exp_nodes[2])["widgets_values_named"], {"image": "example.png"})
            self.assertEqual(as_dict(exp_nodes[3])["widgets_values"], ["prompt-ide/shared.png"])

    def test_sync_to_local_installs_only_runtime_and_handles_locked_target(self) -> None:
        cfg = load_default_cfg()
        with tempfile.TemporaryDirectory() as tmp:
            comfy = pathlib.Path(tmp)
            (comfy / "main.py").touch()
            plugin = comfy / "custom_nodes/ComfyUI-Prompt-IDE"
            old = plugin / "web/assets/old.mjs"
            old.parent.mkdir(parents=True)
            old.touch()
            data = comfy / "user/prompt-ide/work.json"
            data.parent.mkdir(parents=True)
            data.write_text("{}", encoding="utf-8")
            test_cfg = dataclasses.replace(cfg, local=dataclasses.replace(cfg.local, comfy_root=comfy))

            self.assertIn("ComfyUI-Prompt-IDE", local_env.sync_to_local(test_cfg))
            self.assertTrue((plugin / "web/prompt-ide.js").is_file())
            self.assertFalse(old.exists())
            self.assertFalse((plugin / "frontend").exists())
            self.assertTrue(data.is_file())
            with self.assertRaisesRegex(ValueError, "over Kit source"):
                bundled_nodes.install_bundled_nodes(test_cfg, REPO_ROOT / "custom_nodes")

            # Also verify locked target fallback updates cleanly without deleting user files.
            old.parent.mkdir(parents=True, exist_ok=True)
            old.touch()
            stale = plugin / "frontend/stale.ts"
            stale.parent.mkdir(parents=True)
            stale.write_text("stale", encoding="utf-8")
            real_rename = pathlib.Path.rename

            def _locked_rename(self_path: pathlib.Path, target_path: str | pathlib.Path) -> pathlib.Path:
                if self_path == plugin:
                    raise PermissionError("locked")
                return real_rename(self_path, target_path)

            with mock.patch.object(pathlib.Path, "rename", new=_locked_rename):
                self.assertIn("ComfyUI-Prompt-IDE", local_env.sync_to_local(test_cfg))
            self.assertTrue((plugin / "web/prompt-ide.js").is_file())
            self.assertTrue((plugin / "prompt_ide/library/bindings.py").is_file())
            self.assertFalse(old.exists())
            self.assertFalse((plugin / "frontend").exists())
            self.assertTrue(data.is_file())

    def test_collect_prompt_ide_excludes_non_runtime_artifacts(self) -> None:
        cfg = load_default_cfg()
        files = bundled_nodes.bundled_node_files(cfg)[bundled_nodes.PROMPT_IDE]
        self.assertGreater(len(files), 10)
        rels = [rel for _, rel in files]
        self.assertIn("__init__.py", rels)
        self.assertIn("web/prompt-ide.js", rels)
        forbidden = {
            "__pycache__",
            "node_modules",
            "frontend",
            "fixtures",
            "sources",
            "tests",
            "dist",
            "venv",
            "user",
            ".cache",
        }
        for _, rel in files:
            self.assertEqual(set(pathlib.Path(rel).parts) & forbidden, set(), f"Forbidden path leaked: {rel}")
            self.assertFalse(rel.endswith((".pyc", ".pyo", ".csv", ".ts")), f"Non-runtime artifact leaked: {rel}")


class TestFineKnobs(unittest.TestCase):
    def test_fine_float_and_fine_shift_image(self) -> None:
        mod = _load_fineknobs_module()
        mappings = cast(dict[str, object], vars(mod)["NODE_CLASS_MAPPINGS"])
        self.assertEqual(set(mappings), {"FineFloat", "FineShiftImage"})

        fine_float = mod.FineFloat()
        self.assertEqual(mod.FineFloat.INPUT_TYPES()["required"]["value"][1]["step"], 0.01)
        self.assertEqual(fine_float.get_value(0.25), (0.25,))

        bg = _FakeImageTensor([[[[0.0], [0.0], [0.0]], [[0.0], [0.0], [0.0]], [[0.0], [0.0], [0.0]]]])
        fg = _FakeImageTensor([[[[1.0], [2.0]], [[3.0], [4.0]]]])
        shifter = mod.FineShiftImage()

        (in_bounds,) = shifter.shift(bg, fg, 1, 1)
        self.assertEqual(in_bounds.pixel(1, 1), [1.0])
        self.assertEqual(in_bounds.pixel(2, 2), [4.0])
        self.assertEqual(bg.pixel(1, 1), [0.0])

        (neg_cropped,) = shifter.shift(bg, fg, -1, -1)
        self.assertEqual(neg_cropped.pixel(0, 0), [4.0])
        self.assertEqual(neg_cropped.pixel(1, 1), [0.0])

        (off_canvas,) = shifter.shift(bg, fg, 10, 10)
        self.assertEqual(off_canvas.pixel(0, 0), [0.0])
        self.assertEqual(off_canvas.pixel(2, 2), [0.0])


if __name__ == "__main__":
    unittest.main()

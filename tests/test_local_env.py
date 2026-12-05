"""Unit tests for GPU selection, local sync, bundled node filters, and workflow sanitization."""

from __future__ import annotations

import dataclasses
import json
import pathlib
import tempfile
import unittest
from unittest import mock

from comfy_kit import bundled_nodes, gpu, local_env, workflow_sanitizer
from helpers import REPO_ROOT, as_dict, as_list, load_default_cfg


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
            source = repo / "custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/workflow_nodes.py"
            source.parent.mkdir(parents=True)
            source.write_text("# Kit source\n", encoding="utf-8")
            override = comfy / "custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/workflow_nodes.py"
            override.parent.mkdir(parents=True)
            override.write_text("# Local edit\n", encoding="utf-8")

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
            self.assertEqual(source.read_text(encoding="utf-8"), "# Kit source\n")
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
            stale = plugin / "prompt_ide/obsolete.py"
            stale.parent.mkdir(parents=True)
            stale.write_text("# stale", encoding="utf-8")
            test_cfg = dataclasses.replace(cfg, local=dataclasses.replace(cfg.local, comfy_root=comfy))

            self.assertEqual(local_env.sync_to_local(test_cfg), ["ComfyUI-Prompt-IDE"])
            self.assertTrue((plugin / "prompt_ide/workflow_nodes.py").is_file())
            self.assertFalse(stale.exists())
            with self.assertRaisesRegex(ValueError, "over Kit source"):
                bundled_nodes.install_bundled_nodes(test_cfg, REPO_ROOT / "custom_nodes")

            stale.write_text("# stale-again", encoding="utf-8")
            real_rename = pathlib.Path.rename

            def _locked_rename(self_path: pathlib.Path, target_path: str | pathlib.Path) -> pathlib.Path:
                if self_path == plugin:
                    raise PermissionError("locked")
                return real_rename(self_path, target_path)

            with mock.patch.object(pathlib.Path, "rename", new=_locked_rename):
                self.assertEqual(local_env.sync_to_local(test_cfg), ["ComfyUI-Prompt-IDE"])
            self.assertTrue((plugin / "prompt_ide/workflow_nodes.py").is_file())
            self.assertTrue((plugin / "prompt_ide/hooks.py").is_file())
            self.assertFalse(stale.exists())

    def test_bundled_node_files_excludes_untracked_color_profiles_and_non_runtime_artifacts(self) -> None:
        cfg = load_default_cfg()
        files = bundled_nodes.bundled_node_files(cfg)["ComfyUI-Prompt-IDE"]
        rels = [rel for _, rel in files]
        self.assertIn("__init__.py", rels)
        self.assertIn("prompt_ide/workflow_nodes.py", rels)
        self.assertIn("workflows/erase-mask.png", rels)
        for _, rel in files:
            self.assertNotIn("__pycache__", pathlib.Path(rel).parts)
            self.assertFalse(rel.endswith((".pyc", ".pyo")), f"Compiled bytecode leaked: {rel}")
            self.assertFalse(
                rel.startswith("prompt_ide/color_profiles/") and rel.endswith(".json"),
                f"Untracked color profile JSON leaked: {rel}",
            )

        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp)
            node_root = repo / "custom_nodes/ComfyUI-Prompt-IDE"
            (node_root / "prompt_ide/color_profiles").mkdir(parents=True)
            (node_root / "workflows").mkdir(parents=True)
            (node_root / "__init__.py").write_text("# init\n", encoding="utf-8")
            (node_root / "pyproject.toml").write_text("[project]\n", encoding="utf-8")
            (node_root / "workflows/erase-mask.png").write_bytes(b"png")
            (node_root / "prompt_ide/hooks.py").write_text("# hooks\n", encoding="utf-8")
            (node_root / "prompt_ide/color_profiles/UserCustom.json").write_text('{"version": 1}', encoding="utf-8")

            isolated_cfg = dataclasses.replace(cfg, repo_root=repo)
            isolated_rels = [rel for _, rel in bundled_nodes.bundled_node_files(isolated_cfg)["ComfyUI-Prompt-IDE"]]
            self.assertIn("prompt_ide/hooks.py", isolated_rels)
            self.assertNotIn("prompt_ide/color_profiles/UserCustom.json", isolated_rels)


if __name__ == "__main__":
    unittest.main()

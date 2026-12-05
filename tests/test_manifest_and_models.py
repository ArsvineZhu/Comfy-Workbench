"""Unit tests for manifest integrity, local overrides, resumable model sync, and offline import."""

from __future__ import annotations

import ast
import dataclasses
import hashlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
import urllib.request
from http.client import HTTPMessage
from typing import cast
from unittest import mock

from comfy_kit import cli, manifest, model_manager
from comfy_kit.cloud import remote_scripts
from comfy_kit.types import KitConfig, ModelSpec
from helpers import REPO_ROOT, as_dict, load_default_cfg, make_range_server, stop_http_server


class TestManifestConfig(unittest.TestCase):
    def test_manifest_models_nodes_and_remote_scripts(self) -> None:
        cfg = load_default_cfg()
        self.assertEqual(cfg.bundled_nodes, ["ComfyUI-Prompt-IDE"])
        self.assertNotIn("FineFloat", cfg.verify.required_nodes)
        self.assertNotIn("FineShiftImage", cfg.verify.required_nodes)
        self.assertIn("PromptIDEImageDesaturate", cfg.verify.required_nodes)
        self.assertIn("PromptIDELoraBlockWeight", cfg.verify.required_nodes)
        self.assertIn("PromptIDESkinLightingGrade", cfg.verify.required_nodes)
        self.assertIn("PromptIDEStyleRefSanitize", cfg.verify.required_nodes)
        self.assertTrue({"cunnylite", "cunnylite-min", "noobai", "all", "none"}.issubset(cfg.profiles))
        self.assertEqual(cfg.colab.stage_profile, "cunnylite")
        self.assertEqual(cfg.colab.stage_source, "auto")
        self.assertEqual({m.group for m in cfg.models if m.id.startswith("clipseg_")}, {"core"})

        staged_default = remote_scripts.resolve_stage_models(cfg, "cunnylite")
        default_include = set(cfg.profiles["cunnylite"].include)
        expected_default_count = sum(
            1 for m in cfg.models if m.group in {"core", "extra_loras"} or m.id in default_include
        )
        self.assertEqual(len(staged_default), expected_default_count)
        self.assertIn("noobai_vpred_10", {item["id"] for item in staged_default})
        tiers = [item["tier"] for item in staged_default]
        self.assertEqual(tiers, sorted(tiers))
        for tier in sorted(set(tiers)):
            sizes = [item["bytes"] for item in staged_default if item["tier"] == tier]
            self.assertEqual(sizes, sorted(sizes, reverse=True))

        staged_min = remote_scripts.resolve_stage_models(cfg, "cunnylite-min")
        self.assertTrue(all(item["tier"] == 0 for item in staged_min))
        staged_noobai_ids = {item["id"] for item in remote_scripts.resolve_stage_models(cfg, "noobai")}
        self.assertTrue({"noobai_vpred_10", "noobai_eps_11", "noob_tile_fp16"}.issubset(staged_noobai_ids))
        self.assertEqual(remote_scripts.resolve_stage_models(cfg, "none"), [])

        usdu = next(n for n in cfg.custom_nodes if n.name == "ComfyUI_UltimateSDUpscale")
        self.assertTrue(usdu.recursive)
        self.assertTrue(usdu.commit)

        seen_ids: set[str] = set()
        seen_rel: set[str] = set()
        for spec in cfg.models:
            self.assertNotIn(spec.id, seen_ids)
            self.assertNotIn(spec.rel_posix, seen_rel)
            seen_ids.add(spec.id)
            seen_rel.add(spec.rel_posix)
            self.assertGreater(spec.bytes, 0)
            self.assertEqual(len(spec.sha256), 64)
            int(spec.sha256, 16)
            if spec.source == "github_release":
                self.assertTrue(spec.release_asset)
                self.assertTrue(spec.release_asset.isascii())
                self.assertNotIn("'", spec.release_asset)
                self.assertNotIn(" ", spec.release_asset)

        setup_payload = remote_scripts.build_setup_payload(cfg, include_stager=True)
        link_payload = remote_scripts.build_link_start_payload(cfg)
        fetch_payload = remote_scripts.build_fetch_models_payload(cfg, verify_existing_sha256=True)
        self.assertTrue(setup_payload["stager_script"])
        self.assertEqual(setup_payload["bundled_nodes"], ["ComfyUI-Prompt-IDE"])
        self.assertEqual(link_payload["stager_script"], "")
        self.assertEqual(link_payload["stage_models"], [])
        self.assertIn("realesrgan_x2", {item["id"] for item in fetch_payload["hf_models"]})
        self.assertTrue(fetch_payload["drive_subdirs"])
        self.assertTrue(fetch_payload["required_check_paths"])

        for name, payload in (
            ("setup.py", setup_payload),
            ("link_and_start.py", link_payload),
            ("fetch_hf_models.py", fetch_payload),
        ):
            rendered = remote_scripts.render_remote_script(name, payload)
            magics = [i + 1 for i, ln in enumerate(rendered.splitlines()) if ln.lstrip().startswith(("%", "!"))]
            self.assertEqual(magics, [], f"{name} has IPython magics on lines {magics}")
            ast.parse(rendered)

        stager_src = remote_scripts.read_remote_script("nvme_stager.py")
        magics = [i + 1 for i, ln in enumerate(stager_src.splitlines()) if ln.lstrip().startswith(("%", "!"))]
        self.assertEqual(magics, [])
        ast.parse(stager_src)

    def test_local_toml_overrides(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            manifest_copy = root / "manifest.toml"
            manifest_copy.write_text((REPO_ROOT / "manifest.toml").read_text(encoding="utf-8"), encoding="utf-8")
            comfy_dir = root / "CustomComfy"
            comfy_dir.mkdir()
            py_exe = root / "py.exe"
            py_exe.write_text("", encoding="utf-8")
            local_toml = root / "local.toml"
            local_toml.write_text(
                "\n".join(
                    [
                        "[local]",
                        'mode = "existing"',
                        f'comfy_root = "{comfy_dir.as_posix()}"',
                        f'python_exe = "{py_exe.as_posix()}"',
                        'models_root = "shared-models"',
                        'backend = "cpu"',
                        'listen = "::"',
                        "port = 18299",
                        "[models]",
                        'hf_endpoint = "https://hf-mirror.com"',
                        'hf_token = "hf_test_tok"',
                        "[colab]",
                        'gpu = "A100"',
                        'session = "custom-a100"',
                        'stage_profile = "fast_test"',
                        'stage_source = "drive"',
                        "[profiles.fast_test]",
                        'groups = ["core"]',
                        'exclude = ["openpose"]',
                        'include = ["realesrgan_x2"]',
                    ]
                ),
                encoding="utf-8",
            )
            cfg = manifest.load_kit_config(manifest_copy, local_toml)
            self.assertEqual(cfg.local.mode, "existing")
            self.assertEqual(cfg.local.comfy_root, comfy_dir.resolve())
            self.assertEqual(cfg.local.models_root, (root / "shared-models").resolve())
            self.assertEqual(cfg.local.hf_endpoint, "https://hf-mirror.com")
            self.assertEqual(cfg.local.hf_token, "hf_test_tok")
            self.assertEqual(cfg.colab.gpu, "A100")
            self.assertEqual(cfg.colab.session, "custom-a100")
            self.assertEqual(cfg.colab.stage_profile, "fast_test")
            self.assertEqual(cfg.colab.stage_source, "drive")
            fast_items = remote_scripts.resolve_stage_models(cfg, "fast_test")
            fast_ids = {item["id"] for item in fast_items}
            self.assertNotIn("openpose", fast_ids)
            self.assertIn("realesrgan_x2", fast_ids)
            wai_item = next(item for item in fast_items if item["id"] == "wai")
            self.assertTrue(wai_item["url"].startswith("https://hf-mirror.com/"))

            fetch_payload = remote_scripts.build_fetch_models_payload(cfg)
            hf_ids = {m.id for m in cfg.models if m.source == "hf"}
            self.assertTrue(
                all(
                    item["url"].startswith("https://hf-mirror.com/")
                    for item in fetch_payload["hf_models"]
                    if item["id"] in hf_ids
                )
            )
            realesrgan = next(item for item in fetch_payload["hf_models"] if item["id"] == "realesrgan_x2")
            self.assertTrue(realesrgan["url"].startswith("https://github.com/"))

            with self.assertRaises(ValueError):
                remote_scripts.resolve_stage_models(cfg, "nonexistent_profile")

    def test_start_uses_configured_python_port_backend_and_models(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            comfy_dir = root / "ComfyUI"
            comfy_dir.mkdir()
            main = comfy_dir / "main.py"
            main.write_text(
                "from pathlib import Path\nimport json, sys\n"
                "Path('launch.json').write_text(json.dumps(sys.argv[1:]))\n",
                encoding="utf-8",
            )
            local_toml = root / "local.toml"
            local_toml.write_text(
                f"""[local]
mode = "existing"
comfy_root = {json.dumps(comfy_dir.as_posix())}
python_exe = {json.dumps(pathlib.Path(sys.executable).as_posix())}
models_root = {json.dumps((root / "model bank").as_posix())}
backend = "cpu"
listen = "::"
port = 18299
""",
                encoding="utf-8",
            )
            status = cli.main(
                ["--manifest", str(REPO_ROOT / "manifest.toml"), "--local", str(local_toml), "start", "--no-verify"]
            )
            self.assertEqual(status, 0)
            args = cast(list[str], json.loads((comfy_dir / "launch.json").read_text(encoding="utf-8")))
            self.assertEqual(args[:4], ["--listen", "::", "--port", "18299"])
            self.assertIn("--cpu", args)
            models_root = root / "model bank"
            self.assertTrue(models_root.samefile(args[args.index("--models-directory") + 1]))
            self.assertTrue(models_root.is_dir())


class TestModelManager(unittest.TestCase):
    def test_hf_mirror_rewrite_and_cross_host_redirect_strips_auth(self) -> None:
        spec = ModelSpec(
            id="wai",
            dest="models/checkpoints",
            save_as="model.safetensors",
            source="hf",
            group="core",
            bytes=10,
            sha256="0" * 64,
            url="https://huggingface.co/Org/Repo/resolve/main/model.safetensors",
        )
        rewritten = model_manager.resolve_model_url(spec, hf_endpoint="https://hf-mirror.com/")
        self.assertEqual(rewritten, "https://hf-mirror.com/Org/Repo/resolve/main/model.safetensors")

        handler = model_manager.NoAuthCrossHostRedirectHandler()
        req = urllib.request.Request(
            "https://api.github.com/repos/a/b/releases/assets/1",
            headers={"Authorization": "Bearer secret-tok", "Accept": "application/octet-stream"},
        )
        redirected = handler.redirect_request(
            req,
            io.BytesIO(b""),
            302,
            "Found",
            HTTPMessage(),
            "https://objects.githubusercontent.com/some-blob",
        )
        self.assertIsNotNone(redirected)
        assert redirected is not None
        all_keys = {k.lower() for k in (*redirected.headers, *redirected.unredirected_hdrs)}
        self.assertNotIn("authorization", all_keys)

    def test_resolve_github_token_from_git_origin(self) -> None:
        base_cfg = load_default_cfg()
        url_with_pat = "https://x-access-token:github_pat_test123@github.com/ArsvineZhu/comfy-kit.git\n"
        plain_url = "https://github.com/ArsvineZhu/comfy-kit.git\n"

        def _find_git_only(cmd: str) -> str | None:
            return "git" if cmd == "git" else None

        with (
            mock.patch.dict(os.environ, {"GH_TOKEN": "", "GITHUB_TOKEN": ""}, clear=False),
            mock.patch("comfy_kit.model_manager.find_tool", side_effect=_find_git_only),
            mock.patch(
                "comfy_kit.model_manager.subprocess.run",
                return_value=subprocess.CompletedProcess(["git"], 0, stdout=url_with_pat, stderr=""),
            ),
        ):
            self.assertEqual(model_manager.resolve_github_token(None, base_cfg), "github_pat_test123")

        with (
            mock.patch.dict(os.environ, {"GH_TOKEN": "", "GITHUB_TOKEN": ""}, clear=False),
            mock.patch("comfy_kit.model_manager.find_tool", side_effect=_find_git_only),
            mock.patch(
                "comfy_kit.model_manager.subprocess.run",
                return_value=subprocess.CompletedProcess(["git"], 0, stdout=plain_url, stderr=""),
            ),
        ):
            self.assertIsNone(model_manager.resolve_github_token(None, base_cfg))

    def test_resumable_download_and_offline_import(self) -> None:
        sample = b"comfy-kit-resumable-test-payload-" * 2048
        digest = hashlib.sha256(sample).hexdigest()
        srv, thread, url = make_range_server(sample)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp)
                dest = root / "models/checkpoints/test_model.safetensors"
                part = dest.with_name(dest.name + ".part")
                part.parent.mkdir(parents=True, exist_ok=True)
                part.write_bytes(sample[: len(sample) // 2])

                model_manager.download_file_resumable(url, dest, len(sample), digest, label="test")
                self.assertTrue(dest.is_file())
                self.assertFalse(part.exists())
                self.assertEqual(dest.read_bytes(), sample)
                self.assertEqual(model_manager.sha256_file(dest), digest)

                base_cfg = load_default_cfg()
                tiny_spec = ModelSpec(
                    id="kaltsit_esperanta",
                    dest="models/loras",
                    save_as="kal'tsit_esperanta.safetensors",
                    source="github_release",
                    group="extra_loras",
                    bytes=len(sample),
                    sha256=digest,
                    release_asset="lora_kaltsit_esperanta.safetensors",
                )
                cfg: KitConfig = dataclasses.replace(
                    base_cfg,
                    models=[tiny_spec],
                    local=dataclasses.replace(base_cfg.local, models_root=root / "target_models"),
                )
                drop_dir = root / "offline_pack"
                drop_dir.mkdir()
                (drop_dir / "arbitrary_alias.safetensors").write_bytes(sample)
                (drop_dir / "corrupted_same_size.safetensors").write_bytes(b"X" * len(sample))

                imp = model_manager.import_models_from_dir(cfg, drop_dir)
                self.assertEqual(imp["imported"], ["models/loras/kal'tsit_esperanta.safetensors"])
                self.assertEqual(len(imp["unmatched_same_size"]), 1)
                expected_dst = root / "target_models/loras/kal'tsit_esperanta.safetensors"
                self.assertEqual(expected_dst.read_bytes(), sample)
                verified = model_manager.verify_models(cfg, full_sha256=True)
                self.assertEqual((len(verified), verified[0].state), (1, "OK"))
        finally:
            stop_http_server(srv, thread)

    def test_bundled_workflows_graph_integrity_and_mode_gating(self) -> None:
        cfg = load_default_cfg()
        self.assertEqual(cfg.sync.workflows, ["CunnyLite-EX-V1.json", "NoobAI-VPred-V1.json"])
        for wf_name in cfg.sync.workflows:
            raw = as_dict(json.loads((REPO_ROOT / "workflows" / wf_name).read_text(encoding="utf-8")))
            wf_id = str(raw["id"])
            top_nodes = {int(cast(int, n["id"])): n for n in cast(list[dict[str, object]], raw["nodes"])}
            top_links = {int(cast(int, row[0])): row for row in cast(list[list[object]], raw["links"])}
            sgs = {str(sg["id"]): sg for sg in cast(list[dict[str, object]], as_dict(raw["definitions"])["subgraphs"])}
            for nid, node in top_nodes.items():
                ntype = str(node["type"])
                if ntype in sgs:
                    sg = sgs[ntype]
                    node_in = cast(list[dict[str, object]], node["inputs"])
                    sg_in = cast(list[dict[str, object]], sg["inputs"])
                    widget_inputs = [i for i in node_in if "widget" in i]
                    self.assertGreaterEqual(len(cast(list[object], node["widgets_values"])), len(widget_inputs))
                    sg_names = [i["name"] for i in sg_in]
                    node_names = [i["name"] for i in node_in]
                    self.assertTrue(set(node_names).issubset(sg_names))
                    self.assertEqual([n for n in sg_names if n in set(node_names)], node_names)
                for inp in cast(list[dict[str, object]], node["inputs"]):
                    lid = inp.get("link")
                    if lid is not None:
                        lk = top_links[int(cast(int, lid))]
                        self.assertIn(int(cast(int, lk[1])), top_nodes)
                        self.assertEqual(int(cast(int, lk[3])), nid)
            for sg in sgs.values():
                sg_nodes = {int(cast(int, n["id"])): n for n in cast(list[dict[str, object]], sg["nodes"])}
                for lk in cast(list[dict[str, object]], sg["links"]):
                    oid, tid = int(cast(int, lk["origin_id"])), int(cast(int, lk["target_id"]))
                    self.assertTrue(oid == -10 or oid in sg_nodes, f"{wf_name} sg {sg['name']} bad origin {oid}")
                    self.assertTrue(tid == -20 or tid in sg_nodes, f"{wf_name} sg {sg['name']} bad target {tid}")
            # Both EX and NoobAI gate #113 style IPA and #125 skin reference via #98.use_scene.
            top113 = top_nodes[113]
            top125 = top_nodes[125]
            scene_113 = next(i for i in cast(list[dict[str, object]], top113["inputs"]) if i["name"] == "scene_active")
            ref_125 = next(
                i for i in cast(list[dict[str, object]], top125["inputs"]) if i["name"] == "reference_enabled"
            )
            self.assertEqual(top_links[int(cast(int, scene_113["link"]))][1:3], [98, 0])
            self.assertEqual(top_links[int(cast(int, ref_125["link"]))][1:3], [98, 0])
            bindings = as_dict(as_dict(as_dict(raw["extra"])["prompt_ide"])["bindings"])
            for target in bindings.values():
                self.assertEqual(as_dict(target)["workflowId"], wf_id)

        noob = as_dict(json.loads((REPO_ROOT / "workflows" / "NoobAI-VPred-V1.json").read_text(encoding="utf-8")))
        noob_nodes = {int(cast(int, n["id"])): n for n in cast(list[dict[str, object]], noob["nodes"])}
        self.assertNotIn(116, noob_nodes)
        self.assertNotIn(88, noob_nodes)
        noob_sgs = {
            str(sg["id"]): sg for sg in cast(list[dict[str, object]], as_dict(noob["definitions"])["subgraphs"])
        }
        sg112_nodes = cast(list[dict[str, object]], noob_sgs[str(noob_nodes[112]["type"])]["nodes"])
        sg112_types = {str(n["type"]) for n in sg112_nodes}
        self.assertTrue({"ModelSamplingDiscrete", "RescaleCFG"}.issubset(sg112_types))


if __name__ == "__main__":
    unittest.main()

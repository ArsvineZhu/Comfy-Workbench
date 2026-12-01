"""Unit tests for manifest integrity, local overrides, resumable model sync, and offline import."""

from __future__ import annotations

import ast
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import TYPE_CHECKING, cast
from unittest import mock

from comfy_kit import cli, manifest, model_manager
from comfy_kit.types import KitConfig, ModelSpec

if TYPE_CHECKING:
    from socketserver import BaseServer

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]


def _make_range_server(payload: bytes) -> tuple[ThreadingHTTPServer, threading.Thread, str]:
    class RangeHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            rng = self.headers.get("Range")
            if rng and rng.startswith("bytes="):
                start_str = rng.removeprefix("bytes=").split("-", 1)[0]
                start = int(start_str)
                body = payload[start:]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{len(payload) - 1}/{len(payload)}")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: object) -> None:
            _ = (format, args)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), RangeHandler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, f"http://127.0.0.1:{port}/model.safetensors"


def _stop_server(srv: BaseServer, thread: threading.Thread) -> None:
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=2.0)


class TestManifestConfig(unittest.TestCase):
    def test_manifest_models_nodes_and_remote_scripts(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        self.assertEqual(cfg.local.mode, "managed")
        self.assertEqual(cfg.repo.github, "ArsvineZhu/comfy-kit")
        self.assertEqual(len(cfg.custom_nodes), 5)
        self.assertEqual(len(cfg.verify.required_nodes), 16)
        self.assertIn("PromptIDEImageDesaturate", cfg.verify.required_nodes)
        self.assertIn("PromptIDELoraBlockWeight", cfg.verify.required_nodes)
        self.assertIn("PromptIDESkinLightingGrade", cfg.verify.required_nodes)
        self.assertIn("PromptIDEStyleRefSanitize", cfg.verify.required_nodes)
        self.assertEqual(len(cfg.models), 37)

        usdu = next(n for n in cfg.custom_nodes if n.name == "ComfyUI_UltimateSDUpscale")
        self.assertTrue(usdu.recursive)
        self.assertEqual(usdu.commit, "a5547db")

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

        ext_manifest = pathlib.Path(r"G:\Cunnylite_PRO\models.manifest.json")
        if ext_manifest.is_file():
            raw_obj: object = json.loads(ext_manifest.read_text(encoding="utf-8"))
            self.assertIsInstance(raw_obj, dict)
            raw_dict = cast(dict[str, object], raw_obj)
            models_raw = cast(list[dict[str, object]], raw_dict["models"])
            by_save_as = {spec.save_as: spec for spec in cfg.models}
            for item in models_raw:
                save_as = str(item["save_as"])
                self.assertIn(save_as, by_save_as)
                self.assertEqual(by_save_as[save_as].sha256, str(item["sha256"]).lower())
                self.assertEqual(by_save_as[save_as].bytes, int(cast(int, item["bytes"])))

        payload = manifest.build_remote_payload(cfg, include_fineknobs=True)
        fk_path = REPO_ROOT / "custom_nodes/FineKnobs/__init__.py"
        if fk_path.is_file():
            self.assertEqual(payload["fineknobs_fallback"], fk_path.read_text(encoding="utf-8"))

        for name in ("setup.py", "fetch_hf_models.py", "link_and_start.py"):
            rendered = manifest.render_remote_script(name, payload)
            magics = [i + 1 for i, ln in enumerate(rendered.splitlines()) if ln.lstrip().startswith(("%", "!"))]
            self.assertEqual(magics, [], f"{name} has IPython magics on lines {magics}")
            ast.parse(rendered)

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
                        "[colab]",
                        'gpu = "A100"',
                        'session = "custom-a100"',
                    ]
                ),
                encoding="utf-8",
            )
            cfg = manifest.load_kit_config(manifest_copy, local_toml)
            self.assertEqual(cfg.local.mode, "existing")
            self.assertEqual(cfg.local.comfy_root, comfy_dir.resolve())
            self.assertEqual(cfg.local.models_root, (root / "shared-models").resolve())
            self.assertEqual(cfg.local.hf_endpoint, "https://hf-mirror.com")
            self.assertEqual(cfg.colab.gpu, "A100")
            self.assertEqual(cfg.colab.session, "custom-a100")

    def test_start_uses_configured_python_port_backend_and_models(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            comfy_dir = root / "ComfyUI"
            comfy_dir.mkdir()
            main = comfy_dir / "main.py"
            main.write_text(
                """from pathlib import Path
import json
import sys

Path('launch.json').write_text(json.dumps(sys.argv[1:]))
""",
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
        import io
        from http.client import HTTPMessage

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
        base_cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        url_with_pat = "https://x-access-token:github_pat_test123@github.com/ArsvineZhu/comfy-kit.git\n"
        plain_url = "https://github.com/ArsvineZhu/comfy-kit.git\n"

        def _which_git_only(cmd: str) -> str | None:
            return "git" if cmd == "git" else None

        with (
            mock.patch.dict(os.environ, {"GH_TOKEN": "", "GITHUB_TOKEN": ""}, clear=False),
            mock.patch("comfy_kit.model_manager.shutil.which", side_effect=_which_git_only),
            mock.patch(
                "comfy_kit.model_manager.subprocess.run",
                return_value=subprocess.CompletedProcess(["git"], 0, stdout=url_with_pat, stderr=""),
            ),
        ):
            self.assertEqual(model_manager.resolve_github_token(None, base_cfg), "github_pat_test123")

        with (
            mock.patch.dict(os.environ, {"GH_TOKEN": "", "GITHUB_TOKEN": ""}, clear=False),
            mock.patch("comfy_kit.model_manager.shutil.which", side_effect=_which_git_only),
            mock.patch(
                "comfy_kit.model_manager.subprocess.run",
                return_value=subprocess.CompletedProcess(["git"], 0, stdout=plain_url, stderr=""),
            ),
        ):
            self.assertIsNone(model_manager.resolve_github_token(None, base_cfg))

    def test_resumable_download_and_offline_import(self) -> None:
        sample = b"comfy-kit-resumable-test-payload-" * 2048
        digest = hashlib.sha256(sample).hexdigest()
        srv, thread, url = _make_range_server(sample)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp)
                dest = root / "models/checkpoints/test_model.safetensors"
                part = dest.with_name(dest.name + ".part")
                part.parent.mkdir(parents=True, exist_ok=True)
                split = len(sample) // 2
                part.write_bytes(sample[:split])

                model_manager.download_file_resumable(url, dest, len(sample), digest, label="test")
                self.assertTrue(dest.is_file())
                self.assertFalse(part.exists())
                self.assertEqual(dest.read_bytes(), sample)
                self.assertEqual(model_manager.sha256_file(dest), digest)

                # Test offline import matching both renamed alias and asset name while skipping wrong SHA.
                base_cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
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
                import dataclasses

                custom_local = dataclasses.replace(base_cfg.local, models_root=root / "target_models")
                cfg: KitConfig = dataclasses.replace(base_cfg, models=[tiny_spec], local=custom_local)

                drop_dir = root / "offline_pack"
                drop_dir.mkdir()
                (drop_dir / "arbitrary_alias.safetensors").write_bytes(sample)
                (drop_dir / "corrupted_same_size.safetensors").write_bytes(b"X" * len(sample))

                imp = model_manager.import_models_from_dir(cfg, drop_dir)
                self.assertEqual(imp["imported"], ["models/loras/kal'tsit_esperanta.safetensors"])
                self.assertEqual(len(imp["unmatched_same_size"]), 1)
                expected_dst = root / "target_models/loras/kal'tsit_esperanta.safetensors"
                self.assertTrue(expected_dst.is_file())
                self.assertEqual(expected_dst.read_bytes(), sample)
                verified = model_manager.verify_models(cfg, full_sha256=True)
                self.assertEqual(len(verified), 1)
                self.assertEqual(verified[0].state, "OK")
        finally:
            _stop_server(srv, thread)


if __name__ == "__main__":
    unittest.main()

"""Unit tests for verifier, CLI parsers, cloud command handlers, and live/staging sync."""

from __future__ import annotations

import contextlib
import dataclasses
import io
import json
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

from comfy_kit import bundled_nodes, cli, verifier
from comfy_kit.cloud import cli_cloud, colab_runner, share, syncer
from comfy_kit.cloud.syncer import LiveSyncResult
from helpers import as_dict, load_default_cfg


class TestCloudCliAndSync(unittest.TestCase):
    def test_verifier_and_cli_parsers(self) -> None:
        cfg = load_default_cfg()
        stats: dict[str, object] = {
            "system": {"comfyui_version": "0.46.0", "python_version": "3.13", "pytorch_version": "2.14.1"},
            "devices": [{"name": "cuda:0 NVIDIA RTX 5070 Ti", "vram_total": 16 * 1024**3}],
        }
        object_info: dict[str, object] = {n: {"input": {"required": {}}} for n in cfg.verify.required_nodes}
        grouped_models: dict[str, dict[str, object]] = {}
        for key, vals in cfg.verify.required_models.items():
            node_name, field_name = key.split(".", 1)
            grouped_models.setdefault(node_name, {})[field_name] = [list(vals), {}]
        for node_name, req_map in grouped_models.items():
            object_info[node_name] = {"input": {"required": req_map}}
        res = verifier.check_object_info(cfg, stats, object_info, cfg.verify.workflows)
        self.assertTrue(res.ok)
        self.assertEqual(res.lora_count, 2)

        kit_parser = cli.build_kit_parser()
        for argv in (
            ["setup", "--cuda", "cu130", "--hf-mirror", "--group", "core"],
            ["update", "--skip-models"],
            ["start", "--port", "8188", "--open"],
            ["verify", "--json"],
            ["doctor", "--json"],
            ["models", "verify", "--sha256", "--json"],
            ["models", "sync", "--hf-mirror", "--skip-release"],
            ["models", "import", "."],
            ["release", "publish", "--dry-run"],
            ["release", "status", "--json"],
            ["sync-from-local"],
            ["cloud", "status", "--json"],
        ):
            self.assertEqual(kit_parser.parse_args(argv).command, argv[0])

        cloud_parser = cli.build_cloud_parser()
        for argv in (
            ["up", "--gpu", "L4"],
            ["up", "--gpu", "L4", "--profile", "noobai", "--source", "hf"],
            ["up", "--share"],
            ["watch", "--up", "--profile", "cunnylite-min", "--source", "drive"],
            ["share", "-s", "comfy-l4"],
            ["status", "--json"],
            ["down", "--all"],
            ["fetch-models", "--verify"],
            ["doctor"],
        ):
            self.assertEqual(cloud_parser.parse_args(argv).cloud_command, argv[0])

    def test_tunnel_selects_browser_runtime_without_local_name(self) -> None:
        cfg = load_default_cfg()
        cloud_parser = cli.build_cloud_parser()
        browser = colab_runner.SessionInfo("?", "gpu-l4-browser", "L4", "Standard", "GPU")
        other = colab_runner.SessionInfo("?", "gpu-l4-other", "L4", "Standard", "GPU")
        with (
            mock.patch.object(
                colab_runner, "list_sessions", side_effect=[[browser], [other, browser], [other, browser]]
            ),
            mock.patch.object(colab_runner, "track_session", return_value=browser.endpoint) as track,
            mock.patch.object(cli_cloud, "run_tunnel", return_value=0) as tunnel,
        ):
            self.assertEqual(cli_cloud.cmd_tunnel(cfg, cloud_parser.parse_args(["tunnel"])), 0)
            self.assertEqual(cli_cloud.cmd_tunnel(cfg, cloud_parser.parse_args(["tunnel", "-s", browser.endpoint])), 0)
            with self.assertRaisesRegex(colab_runner.ColabCliError, browser.endpoint):
                cli_cloud.cmd_tunnel(cfg, cloud_parser.parse_args(["tunnel"]))
            self.assertEqual(track.call_args_list, [mock.call(browser), mock.call(browser)])
            self.assertEqual(tunnel.call_count, 2)
            self.assertEqual(tunnel.call_args.kwargs["session"], browser.endpoint)

    def test_cmd_down_untracked_and_failure(self) -> None:
        cfg = load_default_cfg()
        args = cli.build_cloud_parser().parse_args(["down"])
        untracked = colab_runner.SessionInfo("?", "gpu-l4-s-x", "L4", "Standard", "GPU")
        idle_usage = colab_runner.UsageInfo(balance=980.0, rate_hourly=0.0, active_assignments=0)
        with (
            mock.patch.object(colab_runner, "list_sessions", side_effect=[[untracked], []]),
            mock.patch.object(colab_runner, "stop_session_info") as mock_stop,
            mock.patch.object(colab_runner, "get_usage", return_value=idle_usage),
            mock.patch.object(cli_cloud, "stop_local_tunnels", return_value=0),
        ):
            self.assertEqual(cli_cloud.cmd_down(cfg, args), 0)
        mock_stop.assert_called_once_with(untracked)

        active_usage = colab_runner.UsageInfo(balance=980.0, rate_hourly=2.33, active_assignments=1)
        with (
            mock.patch.object(colab_runner, "list_sessions", side_effect=[[untracked], [untracked]]),
            mock.patch.object(
                colab_runner, "stop_session_info", side_effect=colab_runner.ColabCliError("still active")
            ),
            mock.patch.object(colab_runner, "get_usage", return_value=active_usage),
            mock.patch.object(cli_cloud, "stop_local_tunnels", return_value=0),
        ):
            self.assertEqual(cli_cloud.cmd_down(cfg, args), 1)

    def test_share_script_cmd_share_and_cmd_up(self) -> None:
        log = "2026-11-30T00:00:00Z INF |  https://brave-otter-42.trycloudflare.com  |\n"
        self.assertEqual(share.extract_share_url(log), "https://brave-otter-42.trycloudflare.com")
        self.assertIsNone(share.extract_share_url("no url here"))
        script = share.build_share_script(8188)
        self.assertIn("PORT = 8188", script)
        compile(script, "<share-script>", "exec")

        cfg = load_default_cfg()
        cloud_parser = cli.build_cloud_parser()
        tracked = colab_runner.SessionInfo("comfy-l4", "ep-9", "L4", "Standard", "GPU")
        out = io.StringIO()
        with (
            mock.patch.object(colab_runner, "list_sessions", return_value=[tracked]),
            mock.patch.object(
                cli_cloud, "start_share_tunnel", return_value="https://brave-otter-42.trycloudflare.com"
            ) as mock_share,
            contextlib.redirect_stdout(out),
        ):
            rc = cli_cloud.cmd_share(cfg, cloud_parser.parse_args(["share"]))
        self.assertEqual(rc, 0)
        mock_share.assert_called_once_with("comfy-l4", cfg.colab.remote_port)
        self.assertIn("https://brave-otter-42.trycloudflare.com", out.getvalue())

        untracked = colab_runner.SessionInfo("?", "ep-10", "L4", "Standard", "GPU")
        with (
            mock.patch.object(colab_runner, "list_sessions", return_value=[untracked]),
            mock.patch.object(cli_cloud, "start_share_tunnel") as mock_share,
        ):
            self.assertEqual(cli_cloud.cmd_share(cfg, cloud_parser.parse_args(["share"])), 1)
        mock_share.assert_not_called()

        up_args = cloud_parser.parse_args(["up", "--no-tunnel", "--share"])
        with (
            mock.patch.object(colab_runner, "list_sessions", return_value=[]),
            mock.patch.object(colab_runner, "create_session") as mock_create,
            mock.patch.object(cli_cloud, "deploy_and_tunnel", return_value=0) as mock_deploy,
        ):
            self.assertEqual(cli_cloud.cmd_up(cfg, up_args), 0)
        mock_create.assert_called_once()
        self.assertTrue(mock_deploy.call_args.kwargs["share"])
        self.assertEqual(mock_deploy.call_args.kwargs["stage_profile"], cfg.colab.stage_profile)
        self.assertEqual(mock_deploy.call_args.kwargs["stage_source"], cfg.colab.stage_source)
        self.assertEqual(mock_deploy.call_args.args[1], cfg.colab.session)

    def test_cmd_fetch_models_wires_hf_token_and_cmd_watch(self) -> None:
        base_cfg = load_default_cfg()
        cfg = dataclasses.replace(base_cfg, local=dataclasses.replace(base_cfg.local, hf_token="hf_secret_tok"))
        cloud_parser = cli.build_cloud_parser()
        with (
            mock.patch.object(colab_runner, "list_sessions", return_value=[]),
            mock.patch.object(colab_runner, "create_session") as mock_create,
            mock.patch.object(colab_runner, "mount_drive"),
            mock.patch.object(colab_runner, "exec_script", return_value=(0, "ALL_ASSETS_READY\n")) as mock_exec,
            mock.patch.object(colab_runner, "stop_session") as mock_stop,
        ):
            rc = cli_cloud.cmd_fetch_models(cfg, cloud_parser.parse_args(["fetch-models", "--verify"]))
        self.assertEqual(rc, 0)
        mock_create.assert_called_once_with("fetch", gpu=None)
        mock_stop.assert_called_once_with("fetch")
        self.assertEqual(mock_exec.call_args.kwargs["env"], {"HF_TOKEN": "hf_secret_tok"})

        watch_args = cloud_parser.parse_args(["watch", "--gpu", "L4", "--up", "--max", "2", "--interval", "0"])
        with (
            mock.patch.object(colab_runner, "list_sessions", return_value=[]),
            mock.patch.object(cli_cloud, "reserve_gpu_session", return_value=0) as mock_reserve,
            mock.patch.object(cli_cloud, "deploy_and_tunnel", return_value=0) as mock_deploy,
        ):
            self.assertEqual(cli_cloud.cmd_watch(cfg, watch_args), 0)
        mock_reserve.assert_called_once_with("comfy-l4", gpu="L4", max_probes=2, interval=0)
        mock_deploy.assert_called_once()

    def test_sync_live_fallbacks_and_local_workflow_sanitization(self) -> None:
        cfg = load_default_cfg()
        fake_stats: LiveSyncResult = {
            "archive_mb": 0.01,
            "workflows": [],
            "prompt_ide_files": 1,
            "fineknobs": False,
            "transport": "",
            "restarted": False,
        }
        with (
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"tarbytes", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer.upload_file") as mock_up_single,
            mock.patch("comfy_kit.cloud.syncer.exec_script", return_value=(0, "LIVE_SYNC_APPLIED\n")),
        ):
            res_single = syncer.sync_live(cfg, "comfy-l4")
            self.assertEqual((res_single["transport"], mock_up_single.call_count), ("upload", 1))
            self.assertEqual(mock_up_single.call_args.args[2], "content/_comfy_sync.tar.gz")

        with (
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"0123456789", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer._UPLOAD_PART_BYTES", 4),
            mock.patch("comfy_kit.cloud.syncer.upload_file") as mock_up,
            mock.patch("comfy_kit.cloud.syncer.exec_script", return_value=(0, "LIVE_SYNC_APPLIED\n")) as mock_exec,
        ):
            res = syncer.sync_live(cfg, "comfy-l4")
            self.assertEqual((res["transport"], mock_up.call_count), ("upload", 3))
            self.assertIn("needs_assemble", mock_exec.call_args.args[1])

        with (
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"abc", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer.upload_file", side_effect=colab_runner.ColabCliError("413")),
            mock.patch("comfy_kit.cloud.syncer.ensure_ssh_key", return_value=pathlib.Path("k")),
            mock.patch(
                "comfy_kit.cloud.syncer.ssh_run",
                return_value=subprocess.CompletedProcess(["ssh"], 0, b"LIVE_SYNC_APPLIED\n", b""),
            ),
        ):
            self.assertEqual(syncer.sync_live(cfg, "comfy-l4")["transport"], "ssh")

        with (
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"abc", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer.upload_file", side_effect=colab_runner.ColabCliError("413")),
            mock.patch("comfy_kit.cloud.syncer.ensure_ssh_key", return_value=pathlib.Path("k")),
            mock.patch(
                "comfy_kit.cloud.syncer.ssh_run",
                return_value=subprocess.CompletedProcess(["ssh"], 255, b"", b"kex"),
            ),
            mock.patch("comfy_kit.cloud.syncer.exec_script", return_value=(0, "LIVE_SYNC_APPLIED\n")),
        ):
            self.assertEqual(syncer.sync_live(cfg, "comfy-l4")["transport"], "exec")

        raw, stats = syncer.build_sync_tar_gz(cfg, plugins_only=True)
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
            actual = set(archive.getnames())
        expected = {
            f"local_custom_nodes/{name}/{rel}"
            for name, files in bundled_nodes.bundled_node_files(cfg).items()
            for _, rel in files
        }
        self.assertEqual((actual, stats["workflows"]), (expected, []))

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            comfy = root / "comfy"
            wf_dir = comfy / "user/default/workflows"
            wf_dir.mkdir(parents=True)
            secret_wf = {
                "nodes": [
                    {
                        "id": 1,
                        "type": "PromptIDE",
                        "widgets_values": ["top-secret-prompt", "neg", "{}"],
                        "widgets_values_named": {"positive": "top-secret-prompt", "negative": "neg"},
                    },
                    {
                        "id": 2,
                        "type": "LoadImage",
                        "widgets_values": ["private_face.png"],
                        "widgets_values_named": {"image": "private_face.png"},
                    },
                ]
            }
            (wf_dir / "local_only.json").write_text(json.dumps(secret_wf), encoding="utf-8")
            scfg = dataclasses.replace(
                cfg,
                repo_root=repo,
                local=dataclasses.replace(cfg.local, comfy_root=comfy),
                colab=dataclasses.replace(cfg.colab, staging_root=root / "staging"),
                sync=dataclasses.replace(cfg.sync, workflows=["local_only.json"]),
            )
            syncer.sync_to_staging(scfg, workflows_only=True)
            staged_wf = as_dict(json.loads((root / "staging/workflows/local_only.json").read_text(encoding="utf-8")))
            self.assertNotIn("top-secret-prompt", json.dumps(staged_wf))
            self.assertNotIn("private_face.png", json.dumps(staged_wf))

            tar_raw, _ = syncer.build_sync_tar_gz(scfg, workflows_only=True)
            with tarfile.open(fileobj=io.BytesIO(tar_raw), mode="r:gz") as archive:
                member = archive.extractfile("workflows/local_only.json")
                assert member is not None
                packed = member.read().decode("utf-8")
            self.assertNotIn("top-secret-prompt", packed)
            self.assertNotIn("private_face.png", packed)

    def test_remote_extract_skips_uninstalled_comfy_root(self) -> None:
        def _make_tar(marker: str) -> bytes:
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode="w:gz") as archive:
                for rel in ("FineKnobs/__init__.py", "ComfyUI-Prompt-IDE/__init__.py"):
                    data = marker.encode("utf-8")
                    info = tarfile.TarInfo(name=f"local_custom_nodes/{rel}")
                    info.size = len(data)
                    info.mode = 0o644
                    archive.addfile(info, io.BytesIO(data))
            return buf.getvalue()

        base_cfg = load_default_cfg()
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            drive = root / "drive"
            comfy = root / "ComfyUI"
            tar_copy = root / "uploaded.tar.gz"
            drive.mkdir()
            scfg = dataclasses.replace(
                base_cfg,
                colab=dataclasses.replace(base_cfg.colab, drive_root=str(drive), remote_comfy_root=str(comfy)),
            )
            fake_stats: LiveSyncResult = {
                "archive_mb": 0.01,
                "workflows": [],
                "prompt_ide_files": 1,
                "fineknobs": True,
                "transport": "",
                "restarted": False,
            }

            def _fake_upload(_session: str, local_path: pathlib.Path, _remote: str, **_kw: object) -> None:
                tar_copy.write_bytes(local_path.read_bytes())

            def _fake_exec(_session: str, script: str, **_kw: object) -> tuple[int, str]:
                patched = script.replace("/content/_comfy_sync.tar.gz", tar_copy.as_posix())
                proc = subprocess.run([sys.executable, "-I", "-c", patched], capture_output=True, text=True, check=True)
                return proc.returncode, proc.stdout

            with (
                mock.patch("comfy_kit.cloud.syncer.upload_file", side_effect=_fake_upload),
                mock.patch("comfy_kit.cloud.syncer.exec_script", side_effect=_fake_exec),
            ):
                with mock.patch(
                    "comfy_kit.cloud.syncer.build_sync_tar_gz",
                    return_value=(_make_tar("# sync-1"), fake_stats.copy()),
                ):
                    syncer.sync_live(scfg, "comfy-l4")
                drive_fk = drive / "local_custom_nodes/FineKnobs/__init__.py"
                self.assertEqual(drive_fk.read_text(encoding="utf-8"), "# sync-1")
                self.assertFalse(comfy.exists())

                (comfy / ".git").mkdir(parents=True)
                with mock.patch(
                    "comfy_kit.cloud.syncer.build_sync_tar_gz",
                    return_value=(_make_tar("# sync-2"), fake_stats.copy()),
                ):
                    syncer.sync_live(scfg, "comfy-l4")
                self.assertEqual(drive_fk.read_text(encoding="utf-8"), "# sync-2")
                self.assertEqual((comfy / "custom_nodes/FineKnobs/__init__.py").read_text(encoding="utf-8"), "# sync-2")
                self.assertTrue((comfy / "custom_nodes/ComfyUI-Prompt-IDE/__init__.py").is_file())


if __name__ == "__main__":
    unittest.main()

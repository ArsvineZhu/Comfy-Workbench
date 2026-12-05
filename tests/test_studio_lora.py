"""Tests for LoRA data preparation, training plans, and Colab packaging."""

from __future__ import annotations

import io
import json
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw

from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_studio.lora import colab_ops, colab_train_ops
from comfy_studio.lora.audit import (
    assign_sdxl_bucket,
    cluster_duplicates,
    compute_dhash,
    hamming_distance,
    inspect_images,
    render_audit_markdown,
    run_audit,
)
from comfy_studio.lora.audit_data import build_audit_data
from comfy_studio.lora.prepare import run_prepare
from comfy_studio.lora.project import ProjectPaths, discover_raw_images, init_project, normalize_tag
from comfy_studio.lora.remote import run_train
from comfy_studio.lora.train_builder import build_train_plan
from comfy_studio.services.lora_item_ops import build_plan_summary


def gradient(size: tuple[int, int], *, alpha: bool = False) -> Image.Image:
    image = Image.new("RGBA" if alpha else "RGB", size)
    draw = ImageDraw.Draw(image)
    w, h = size
    for y in range(0, h, 8):
        shade = int(200 * y / h)
        color = (min(255, 40 + shade // 2), min(255, 80 + shade // 3), min(255, 140 + shade // 4))
        draw.rectangle((0, y, w, min(h, y + 8)), fill=(*color, 180) if alpha else color)
    draw.ellipse((w // 4, h // 4, w * 3 // 4, h * 3 // 4), fill=(140, 40, 80, 255) if alpha else (140, 40, 80))
    return image


def checker(size: tuple[int, int]) -> Image.Image:
    image = Image.new("RGB", size, (250, 240, 220))
    draw = ImageDraw.Draw(image)
    w, h = size
    for x in range(0, w, 64):
        for y in range(0, h, 64):
            if (x // 64 + y // 64) % 2 == 0:
                draw.rectangle((x, y, min(w, x + 63), min(h, y + 63)), fill=(35, 75, 190))
    return image


class LoraPipelineTests(unittest.TestCase):
    def test_normalize_tag(self) -> None:
        self.assertEqual(normalize_tag("long_hair"), "long hair")
        self.assertEqual(normalize_tag("watercolor_(medium)"), "watercolor (medium)")
        for tag in ("^_^", "o_o", ">_<"):
            self.assertEqual(normalize_tag(tag), tag)

    def test_sdxl_bucket(self) -> None:
        self.assertEqual(assign_sdxl_bucket(800, 1200), (768, 1152))
        width, height = assign_sdxl_bucket(600, 900, no_upscale=True)
        self.assertLessEqual(width * height, 600 * 900)
        self.assertLessEqual(abs(width / height - 600 / 900), 0.1)

    def test_audit_prepare_and_train_plan(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary) / "style_test"
            paths = init_project(project, name="style_test", preset="locon")
            first = paths.raw_dir / "char_alpha"
            second = paths.raw_dir / "char_beta"
            first.mkdir()
            second.mkdir()
            gradient((1600, 2400), alpha=True).save(first / "a1.png")
            gradient((800, 1200)).save(first / "a1_variant.png")
            checker((640, 960)).save(second / "b1.png")
            checker((320, 480)).save(second / "b_small.png")
            (second / "broken.png").write_bytes(b"NOT_A_VALID_PNG")
            checker((900, 900)).save(second / "drop_me.png")
            paths.exclude_file.write_text("char_beta/drop_me.png\n", encoding="utf-8")
            categories = {
                "general": {
                    "1girl": 0.96,
                    "long_hair": 0.88,
                    "sunlight": 0.72,
                    "cel_shading": 0.91,
                    "masterpiece": 0.85,
                    "signature": 0.44,
                    "low_conf_noise": 0.14,
                },
                "character": {"char_alpha_tag": 0.78},
                "style": {"anime_style": 0.65},
            }
            entries = {raw.sha256: {"categories": categories} for raw in discover_raw_images(project)}
            paths.raw_tags_file.write_text(json.dumps({"images": entries}), encoding="utf-8")

            prepared = run_prepare(project)
            self.assertEqual((prepared.prepared_count, prepared.skipped_excluded, prepared.skipped_corrupt), (4, 1, 1))
            self.assertEqual(prepared.downscaled_count, 1)
            audits, report = run_audit(project)
            self.assertEqual(len(cluster_duplicates(audits, 8)), 1)
            self.assertIn("WARN 超配额", report.read_text(encoding="utf-8"))
            self.assertIn("char_beta/broken.png", report.read_text(encoding="utf-8"))
            self.assertIn("sunlight", report.read_text(encoding="utf-8"))
            self.assertLessEqual(
                hamming_distance(compute_dhash(gradient((100, 100))), compute_dhash(gradient((200, 200)))), 8
            )

            images = sorted(paths.dataset_subset_dir.glob("*.png"))
            self.assertEqual(len(images), 4)
            with Image.open(images[0]) as resized:
                self.assertEqual(resized.mode, "RGB")
                self.assertEqual(max(resized.size), 2048)
            with Image.open(images[2]) as medium:
                self.assertEqual(medium.size, (640, 960))
            caption = images[0].with_suffix(".txt").read_text(encoding="utf-8")
            for tag in ("1girl", "long hair", "sunlight"):
                self.assertIn(tag, caption)
            for tag in ("cel shading", "masterpiece", "signature", "low conf noise"):
                self.assertNotIn(tag, caption)

            paths.exclude_file.write_text("char_beta/drop_me.png\nchar_alpha/a1_variant.png\n", encoding="utf-8")
            self.assertEqual(run_prepare(project).prepared_count, 3)
            self.assertEqual(len(list(paths.dataset_subset_dir.glob("*.png"))), 3)

            locon = build_train_plan(project, preset="locon", target_steps=2000)
            train = tomllib.loads(locon.train_config_path.read_text(encoding="utf-8"))
            dataset = tomllib.loads(locon.dataset_config_path.read_text(encoding="utf-8"))
            self.assertEqual(train["network_arguments"]["network_module"], "lycoris.kohya")
            self.assertEqual(train["training_arguments"]["noise_offset"], 0.0)
            self.assertFalse(train["model_arguments"]["v_parameterization"])
            self.assertFalse(train["dataset_arguments"]["cache_text_encoder_outputs"])
            self.assertTrue(dataset["general"]["shuffle_caption"])
            self.assertTrue(dataset["general"]["bucket_no_upscale"])
            lora = build_train_plan(project, preset="lora", image_count_override=120, target_steps=2000)
            train = tomllib.loads(lora.train_config_path.read_text(encoding="utf-8"))
            self.assertEqual(train["network_arguments"]["network_module"], "networks.lora")
            self.assertEqual(train["network_arguments"]["network_dim"], 32)
            self.assertEqual(lora.steps_per_epoch, 30)

    def test_toolchain_archive_is_self_contained(self) -> None:
        archive = colab_ops.build_lora_toolchain_tar_gz()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
                names = tar.getnames()
                tar.extractall(root, filter="data")
            self.assertIn("src/comfy_studio/__init__.py", names)
            self.assertIn("src/comfy_studio/lora/train_builder.py", names)
            self.assertIn("src/comfy_studio/lora/remote/run_train.py", names)
            self.assertIn("src/comfy_studio/lora/configs/sdxl_locon_wai170.toml", names)
            self.assertFalse(any("__pycache__" in name or name.endswith((".pyc", ".pyo")) for name in names))
            self.assertFalse(any("/assets/" in name or "/vision/" in name for name in names))
            script = (
                f"import sys; sys.path.insert(0, {str(root / 'src')!r}); "
                "from comfy_studio.lora.train_builder import build_train_plan; "
                "import comfy_studio.lora.remote.run_train"
            )
            result = subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_colab_sync_upload_and_remote_extraction(self) -> None:
        with (
            patch("comfy_kit.cloud.colab_runner.check_drive_mounted", return_value=True),
            patch.object(colab_ops, "upload_file") as upload,
            patch.object(colab_ops, "exec_script", return_value=(0, "synced")) as execute,
        ):
            self.assertEqual(colab_ops.colab_sync(session="test"), "synced")
            upload.assert_called_once()
            upload_session, tar_path, remote_target = upload.call_args.args
            self.assertEqual(upload_session, "test")
            self.assertEqual(remote_target, "content/_lora_toolchain.tar.gz")
            self.assertFalse(tar_path.exists())
            self.assertIn('tf.extractall(stage, filter="data")', execute.call_args.args[1])
            upload.side_effect = ColabCliError("upload failed")
            with self.assertRaisesRegex(ColabCliError, "upload failed"):
                colab_ops.colab_sync(session="test")
            self.assertEqual(execute.call_count, 1)

    def test_colab_uses_shared_runner_and_reports_failures(self) -> None:
        with (
            patch("comfy_kit.cloud.colab_runner.check_drive_mounted", return_value=True) as mounted,
            patch.object(colab_ops, "exec_script", return_value=(0, "LORA_INIT_OK")) as execute,
        ):
            self.assertEqual(colab_ops.colab_init(session="test", project="style"), "LORA_INIT_OK")
            mounted.assert_called_once_with("test", colab_ops.DEFAULT_DRIVE_ROOT)
            self.assertEqual(execute.call_count, 1)
            args, kwargs = execute.call_args
            self.assertEqual(args[0], "test")
            self.assertIn("LORA_INIT_OK", args[1])
            self.assertEqual(kwargs, {"timeout": 60.0, "stream": True})
            execute.return_value = (7, "failure")
            with self.assertRaisesRegex(ColabCliError, "exit 7"):
                colab_ops.colab_setup(session="test")
        with (
            patch("comfy_kit.cloud.colab_runner.check_drive_mounted", return_value=False),
            self.assertRaisesRegex(ColabCliError, "not mounted"),
        ):
            colab_ops.colab_init(session="test", project="style")

    def test_plan_summary_honors_max_train_steps(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            proj_dir = Path(temporary) / "lora_projects" / "plan_steps"
            paths: ProjectPaths = init_project(proj_dir, preset="locon")
            (paths.output_dir / "train_config.toml").write_text(
                "[training_arguments]\n"
                "gradient_accumulation_steps = 2\n"
                "max_train_epochs = 20\n"
                "max_train_steps = 350\n"
                "masked_loss = true\n"
                "[network_arguments]\n"
                'network_module = "lycoris.kohya"\n'
                "network_dim = 32\n"
                "network_alpha = 16\n"
                'network_args = ["conv_dim=16", "conv_alpha=8"]\n'
                "[optimizer_arguments]\n"
                "lr_warmup_steps = 1\n"
                "unet_lr = 0.0002\n"
                "[saving_arguments]\n"
                "save_every_n_epochs = 4\n",
                encoding="utf-8",
            )
            (paths.output_dir / "dataset.toml").write_text("[[datasets]]\nbatch_size = 2\n", encoding="utf-8")
            paths.dataset_manifest_file.write_text(
                json.dumps({"items": [{"sha256": str(i)} for i in range(40)]}),
                encoding="utf-8",
            )
            summary = build_plan_summary(paths)
            assert summary is not None
            self.assertEqual(
                (summary["totalSteps"], summary["stepsPerEpoch"], summary["maxTrainEpochs"]), (350, 10, 35)
            )
            self.assertEqual((summary["convDim"], summary["convAlpha"]), (16, 8))
            self.assertTrue(summary["maskedLoss"])

    def test_build_audit_data_metrics_and_clusters(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "proj"
            paths = init_project(root, name="style", preset="locon")
            char_a = paths.raw_dir / "char_a"
            char_a.mkdir(parents=True, exist_ok=True)
            img1 = char_a / "a1.png"
            img2 = char_a / "a2.png"
            gradient((1024, 1024)).save(img1)
            gradient((1024, 1024)).save(img2)
            small = paths.raw_dir / "small.png"
            gradient((256, 256)).save(small)
            from comfy_studio.lora.project import load_exclude_set, load_project_config

            cfg = load_project_config(root)
            audits = inspect_images(discover_raw_images(root), load_exclude_set(root))
            raw_tags = {
                audits[0].raw.sha256: {
                    "categories": {
                        "character": {"heroine": 0.9},
                        "style": {"anime": 0.8},
                        "general": {
                            "1girl": 0.95,
                            "solo": 0.9,
                            "backlighting": 0.8,
                            "upper_body": 0.8,
                            "dress": 0.8,
                            "hat": 0.8,
                            "ribbon": 0.8,
                            "smile": 0.8,
                            "outdoors": 0.8,
                            "blue_sky": 0.8,
                            "grass": 0.8,
                            "long_hair": 0.8,
                        },
                    }
                }
            }
            data = build_audit_data(audits, raw_tags, cfg)
            self.assertEqual(data["summary"]["activeCount"], 3)
            self.assertEqual(data["summary"]["goldResCount"], 2)
            self.assertEqual(data["summary"]["lowResCount"], 1)
            self.assertGreaterEqual(data["summary"]["duplicateClusterCount"], 1)
            self.assertTrue(data["buckets"])
            self.assertTrue(data["folders"])
            self.assertEqual(data["characters"][0]["name"], "heroine")
            lighting_names = {item["name"] for item in data["lighting"]}
            self.assertIn("backlighting", lighting_names)
            self.assertIn("outdoors", lighting_names)
            self.assertGreater(data["summary"]["uniqueTagCount"], 0)
            self.assertGreater(data["summary"]["avgTagsPerImage"], 0)
            tag_stat_names = {item["name"] for item in data["tagStats"]}
            self.assertIn("1girl", tag_stat_names)
            self.assertIn("dress", tag_stat_names)
            self.assertIn("## 11. 高频词条统计", render_audit_markdown(data))

            overridden = build_audit_data(
                audits,
                raw_tags,
                cfg,
                caption_overrides={audits[0].raw.sha256: "1girl, solo, sunset"},
            )
            self.assertEqual(overridden["summary"]["uniqueTagCount"], 3)
            overridden_names = {item["name"] for item in overridden["tagStats"]}
            self.assertEqual(overridden_names, {"1girl", "solo", "sunset"})

    def test_colab_push_dataset_uploads_and_cleans_tmp(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "proj"
            paths = init_project(root, name="style", preset="locon")
            paths.dataset_subset_dir.mkdir(parents=True, exist_ok=True)
            gradient((512, 512)).save(paths.dataset_subset_dir / "001.png")
            (paths.dataset_subset_dir / "001.txt").write_text("1girl\n", encoding="utf-8")
            (paths.reports_dir / "exclude.txt").write_text("", encoding="utf-8")
            captured: list[bytes] = []

            def fake_upload(_session: str, local_path: Path, remote_target: str) -> None:
                self.assertEqual(remote_target, "content/_lora_dataset.tar.gz")
                captured.append(local_path.read_bytes())

            with (
                patch.object(colab_ops, "check_drive_mounted", return_value=True),
                patch.object(colab_ops, "upload_file", side_effect=fake_upload),
                patch.object(colab_ops, "exec_script", return_value=(0, "LORA_DATASET_PUSHED")) as execute,
            ):
                out = colab_ops.colab_push_dataset(session="s1", project="style", local_project_dir=root)
                self.assertEqual(out, "LORA_DATASET_PUSHED")
                execute.assert_called_once()
            with tarfile.open(fileobj=io.BytesIO(captured[0]), mode="r:gz") as tar:
                names = tar.getnames()
                self.assertIn("project.toml", names)
                self.assertIn("02_dataset/1_style/001.png", names)
                self.assertIn("02_dataset/1_style/001.txt", names)

    def test_run_train_resume_repairs_epoch_rollback_and_prefers_complete_state(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            ckpts = root / "checkpoints"
            state_dir = root / "state"
            s33 = ckpts / "demo_locon-000033-state"
            s33.mkdir(parents=True)
            for fn in ("model.safetensors", "optimizer.bin", "scheduler.bin"):
                (s33 / fn).write_bytes(b"ok")
            (s33 / "train_state.json").write_text('{"current_epoch": 33, "current_step": 465}', encoding="utf-8")
            incomplete = ckpts / "demo_locon-000040-state"
            incomplete.mkdir(parents=True)
            (incomplete / "model.safetensors").write_bytes(b"partial")

            with patch.object(run_train, "_read_scheduler_step", return_value=1023):
                self.assertEqual(run_train.read_resume_progress(s33, steps_per_epoch=31), (33, 1023))
                self.assertEqual(run_train.read_resume_progress(s33, steps_per_epoch=30), (33, 1023))
                self.assertEqual(run_train.find_latest_resume_state(ckpts, state_dir, steps_per_epoch=31), s33)

    def test_run_train_sync_latent_caches_copies_only_npz(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            local_sub = root / "local"
            drive_sub = root / "drive"
            local_sub.mkdir()
            drive_sub.mkdir()
            (local_sub / "a.png").write_bytes(b"png")
            (local_sub / "a.txt").write_text("1girl\n", encoding="utf-8")
            (local_sub / "a_1024x1024.npz").write_bytes(b"latent-npz")

            run_train.sync_latent_caches(local_sub, drive_sub)
            self.assertEqual((drive_sub / "a_1024x1024.npz").read_bytes(), b"latent-npz")
            self.assertFalse((drive_sub / "a.png").exists())

    def test_start_detached_colab_train_uses_background_kernel_and_cleans_stale(self) -> None:
        with (
            patch.object(colab_train_ops, "require_drive_mounted"),
            patch.object(colab_train_ops, "load_kit_config", return_value=object()),
            patch.object(colab_train_ops.remote_scripts, "resolve_hf_env", return_value={"HF_TOKEN": "hf_x"}),
            patch.object(
                colab_train_ops,
                "poll_detached_colab_train",
                return_value={"running": False, "pid": None, "kernelId": "k-old"},
            ),
            patch.object(colab_train_ops.colab_kernel, "delete_kernel") as del_k,
            patch.object(
                colab_train_ops.colab_kernel,
                "start_background_kernel_job",
                return_value=("k-new", "LORA_DETACHED_PID 99"),
            ) as start_k,
            patch.object(colab_train_ops, "_tail_until_exit", return_value="DONE"),
        ):
            res = colab_train_ops.start_detached_colab_train(session="s1", project="demo", preset="locon", resume=True)
            self.assertEqual(res, "DONE")
            del_k.assert_called_once_with("s1", "k-old")
            start_k.assert_called_once()
            self.assertEqual(start_k.call_args.kwargs["ready_marker"], "LORA_DETACHED_PID")
            self.assertEqual(start_k.call_args.kwargs["env"], {"HF_TOKEN": "hf_x"})
            self.assertIn("start_new_session=True", start_k.call_args.args[1])

    def test_ensure_training_kernel_watchdog_reuses_busy_and_spawns_missing(self) -> None:
        poll_val = {"running": True, "pid": 12708, "kernelId": "k-live"}
        with (
            patch.object(colab_train_ops, "poll_detached_colab_train", return_value=poll_val),
            patch.object(
                colab_train_ops.colab_kernel,
                "list_kernels",
                side_effect=[
                    [{"id": "k-live", "execution_state": "busy"}],
                    [{"id": "k-live", "execution_state": "idle"}],
                ],
            ),
            patch.object(colab_train_ops.colab_kernel, "delete_kernel") as del_k,
            patch.object(
                colab_train_ops.colab_kernel,
                "start_background_kernel_job",
                return_value=("k-wd", "LORA_WATCHDOG_READY 12708"),
            ) as start_k,
        ):
            self.assertEqual(colab_train_ops.ensure_training_kernel_watchdog(session="s1", project="demo"), "k-live")
            start_k.assert_not_called()
            self.assertEqual(colab_train_ops.ensure_training_kernel_watchdog(session="s1", project="demo"), "k-wd")
            del_k.assert_called_once_with("s1", "k-live")
            self.assertEqual(start_k.call_args.kwargs["ready_marker"], "LORA_WATCHDOG_READY")


if __name__ == "__main__":
    unittest.main()

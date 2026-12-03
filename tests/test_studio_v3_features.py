"""Tests for U2Net mask caching, paletteOnly fast path, train_progress, settings, and plan summary."""

from __future__ import annotations

import hashlib
import json
import threading
import tomllib
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import numpy as np
from PIL import Image

from _studio_test_helpers import StudioTestCase
from comfy_kit.cloud import colab_runner
from comfy_studio.api.jobs import JobManager
from comfy_studio.api.lora_item_ops import build_plan_summary
from comfy_studio.api.settings_store import read_settings, write_settings
from comfy_studio.lora import colab_ops
from comfy_studio.lora.project import ProjectPaths, init_project
from comfy_studio.lora.train_builder import build_train_plan
from comfy_studio.lora.train_progress import parse_train_progress
from comfy_studio.vision.translations import TagTranslator
from comfy_studio.vision.u2net import SubjectMask


def _fake_annotate(_category: str, _tag: str) -> SimpleNamespace:
    return SimpleNamespace(chinese="角色", is_nsfw=False)


class StudioV3FeatureTests(StudioTestCase):
    def test_subject_mask_png_roundtrip_and_api_mask_endpoint_and_palette_only(self) -> None:
        raw_values = np.array([0.0, 0.25, 0.5, 0.75, 1.0, 0.1], dtype=np.float32)
        mask = SubjectMask(width=3, height=2, values=raw_values)
        decoded = SubjectMask.from_png_bytes(mask.to_png_bytes())
        self.assertEqual((decoded.width, decoded.height), (3, 2))
        self.assertLess(float(np.max(np.abs(decoded.values - raw_values))), 0.01)

        asset = self.import_sample_image(filename="subject.png", size=(4, 4), color=(180, 90, 60))
        sha = str(asset["sha256"])
        img_status_no_origin, _, img_headers_no_origin = self.request(str(asset["imageUrl"]), auth=False)
        self.assertEqual(img_status_no_origin, 200)
        self.assertEqual(img_headers_no_origin.get("Vary"), "Origin")
        self.assertIsNone(img_headers_no_origin.get("Access-Control-Allow-Origin"))

        img_status_cors, _, img_headers_cors = self.request(
            str(asset["imageUrl"]), auth=False, origin="http://tauri.localhost"
        )
        self.assertEqual(img_status_cors, 200)
        self.assertEqual(img_headers_cors.get("Vary"), "Origin")
        self.assertEqual(img_headers_cors.get("Access-Control-Allow-Origin"), "http://tauri.localhost")

        self.assertIsNone(asset["maskUrl"])
        self.assertEqual(self.request(f"/api/assets/{sha}/mask")[0], 404)

        translator = SimpleNamespace(annotate=_fake_annotate, search=list)
        fake_mask = SubjectMask(4, 4, np.linspace(0.0, 1.0, 16, dtype=np.float32))
        with (
            patch.object(self.server.context, "translator", return_value=translator),
            patch.object(self.server.context.model_store, "resolve_path", return_value=Path("model")),
            patch("comfy_studio.api.routes_core.run_colab_vision_batch", side_effect=RuntimeError("no cloud")),
            patch("comfy_studio.vision.pixai_onnx.PixaiOnnxTagger") as tagger,
            patch("comfy_studio.vision.u2net.U2NetExtractor") as extractor,
        ):
            tagger.return_value.tag_raw.return_value = {"general": {"solo": 0.91}}
            extractor.return_value.extract.return_value = fake_mask
            analyzed = self.call(f"/api/vision/analyze/{sha}", {"useSubjectMask": True, "threshold": 0.5})

        mask_url = analyzed["asset"]["maskUrl"]
        self.assertIsInstance(mask_url, str)
        self.assertTrue(str(mask_url).startswith(f"/api/assets/{sha}/mask?token="))
        self.assertEqual(self.request(f"/api/assets/{sha}/mask", auth=False)[0], 401)

        status, body, headers = self.request(str(mask_url), auth=False)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "image/png")
        self.assertIn("immutable", headers.get("Cache-Control", ""))
        decoded_api_mask = SubjectMask.from_png_bytes(body)
        self.assertEqual((decoded_api_mask.width, decoded_api_mask.height), (4, 4))

        with (
            patch.object(self.server.context, "translator", return_value=translator),
            patch.object(self.server.context, "tag_raw_cached", side_effect=AssertionError("must not tag")),
            patch.object(
                self.server.context, "extract_mask_cached", side_effect=AssertionError("must not extract mask")
            ),
        ):
            reparsed = self.call(
                f"/api/vision/analyze/{sha}",
                {"useSubjectMask": True, "threshold": 0.7, "colorCount": 4, "paletteOnly": True},
            )
        self.assertEqual(reparsed["compute"]["backend"], "cached")
        self.assertTrue(reparsed["palette"]["isSubject"])

        self.assertTrue(self.call(f"/api/assets/{sha}", method="DELETE")["ok"])
        self.assertEqual(self.request(str(mask_url), auth=False)[0], 404)

    def test_train_progress_parser_and_job_snapshot(self) -> None:
        lines = [
            "[run_train] Resuming demo-000010-state: epoch 10/40 (step 300/1200) -> epoch 11",
            "2026-12-03 01:21:42 INFO     epoch is incremented. current_epoch: dataset.py:551",
            "                             12, epoch: 13",
            "steps:  25%|██▌ | 225/1200 [10:00<15:00,  2.00it/s, avr_loss=0.0642]",
        ]
        prog = parse_train_progress(lines, fallback_total_epochs=40)
        assert prog is not None
        self.assertTrue(prog["resumed"])
        self.assertEqual(
            (prog["resumeBaseStep"], prog["sessionStep"], prog["cumulativeStep"], prog["totalSteps"]),
            (300, 225, 525, 1200),
        )
        self.assertEqual((prog["currentEpoch"], prog["totalEpochs"]), (13, 40))
        self.assertAlmostEqual(float(prog["secPerIt"]), 0.5, places=4)
        self.assertAlmostEqual(float(prog["avrLoss"]), 0.0642, places=4)
        self.assertEqual(prog["etaSeconds"], 338)

        mgr = JobManager()
        done = threading.Event()

        def train_fn(_log: object, _stop: threading.Event) -> dict[str, object]:
            print("epoch 2/10")
            print("steps: 50%|█████| 50/100 [01:00<01:00, 1.20s/it, avr_loss=0.0500]")
            done.set()
            return {"ok": True}

        train_job = mgr.start("lora-train", "Train", train_fn)
        self.assertTrue(done.wait(timeout=3))
        for _ in range(30):
            snap = mgr.snapshot(str(train_job["id"]))
            if snap["status"] != "running":
                assert snap["trainProgress"] is not None
                self.assertEqual(snap["trainProgress"]["cumulativeStep"], 50)
                break
            threading.Event().wait(0.02)

        sync_done = threading.Event()

        def sync_fn(_log: object, _stop: threading.Event) -> dict[str, object]:
            sync_done.set()
            return {"ok": True}

        sync_job = mgr.start("colab-sync", "Sync", sync_fn)
        self.assertTrue(sync_done.wait(timeout=3))
        for _ in range(30):
            sync_snap = mgr.snapshot(str(sync_job["id"]))
            if sync_snap["status"] != "running":
                self.assertIsNone(sync_snap["trainProgress"])
                break
            threading.Event().wait(0.02)

    def test_plan_summary_honors_max_train_steps_and_settings_store(self) -> None:
        proj_dir = Path(self.tmp.name) / "lora_projects" / "plan_steps"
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
        self.assertEqual((summary["totalSteps"], summary["stepsPerEpoch"], summary["maxTrainEpochs"]), (350, 10, 35))
        self.assertEqual((summary["convDim"], summary["convAlpha"]), (16, 8))
        self.assertTrue(summary["maskedLoss"])

        settings_path = Path(self.tmp.name) / "settings.json"
        saved = write_settings(
            settings_path,
            {
                "locale": "en-US",
                "appearance": "system",
                "palette": "slate",
                "accent": "indigo",
                "uiFont": "custom",
                "uiFontCustom": "Segoe UI",
                "monoFont": "jetbrains",
                "monoFontCustom": "Custom Mono",
                "uiFontSize": "comfortable",
                "monoFontSize": "14",
                "tagFont": "jetbrains",
                "tagFontCustom": "Cascadia Code",
                "tagFontSize": "12",
            },
        )
        self.assertEqual((saved["locale"], saved["palette"], saved["accent"]), ("en-US", "slate", "indigo"))
        self.assertEqual(
            (saved["tagFont"], saved["tagFontCustom"], saved["tagFontSize"]), ("jetbrains", "Cascadia Code", "12")
        )
        cleared = write_settings(settings_path, {"uiFontCustom": "", "monoFontCustom": "", "tagFontCustom": ""})
        self.assertEqual((cleared["uiFontCustom"], cleared["monoFontCustom"], cleared["tagFontCustom"]), ("", "", ""))
        self.assertEqual(read_settings(settings_path)["uiFontCustom"], "")
        with self.assertRaises(ValueError):
            write_settings(settings_path, {"palette": "neon"})
        with self.assertRaises(ValueError):
            write_settings(settings_path, {"tagFont": "comic_sans"})

        fonts_res = self.call("/api/system/fonts")
        self.assertIsInstance(fonts_res["fonts"], list)
        self.assertGreater(len(fonts_res["fonts"]), 0)

        real_translator = TagTranslator({"1girl": ("少女", "1girl"), "bad_tag": ("坏", "bad_tag")}, {"bad_tag"})
        self.assertEqual(
            real_translator.translate_batch(["1girl", "bad tag", "rating:e", "unknown", " "]),
            {
                "1girl": {"chinese": "少女", "isNsfw": False},
                "bad tag": {"chinese": "坏", "isNsfw": True},
                "rating:e": {"chinese": "", "isNsfw": True},
                "unknown": {"chinese": "", "isNsfw": False},
            },
        )
        with patch.object(self.server.context, "translator", return_value=real_translator):
            tr = self.call("/api/vision/tags/translate", {"tags": ["1girl", "rating:e", "bad tag"]})
            self.assertEqual(tr["translations"]["1girl"]["chinese"], "少女")
            self.assertTrue(tr["translations"]["rating:e"]["isNsfw"])
            self.assertTrue(tr["translations"]["bad tag"]["isNsfw"])
            self.assertEqual(self.call_status("/api/vision/tags/translate", {"tags": "bad"}), 400)

    def test_high_step_plan_state_pruning_and_auto_train_gpu_matching(self) -> None:
        proj_dir = Path(self.tmp.name) / "lora_projects" / "high_steps"
        init_project(proj_dir, name="high_steps", preset="locon")

        plan_120 = build_train_plan(proj_dir, preset="locon", target_steps=3600, image_count_override=120)
        self.assertEqual(
            (plan_120.max_train_epochs, plan_120.total_steps, plan_120.save_every_n_epochs), (120, 3600, 10)
        )
        cfg_120 = tomllib.loads(plan_120.train_config_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg_120["saving_arguments"]["save_last_n_epochs_state"], 2)

        plan_100 = build_train_plan(proj_dir, preset="locon", target_steps=3600, image_count_override=100)
        self.assertEqual(
            (plan_100.max_train_epochs, plan_100.total_steps, plan_100.save_every_n_epochs), (144, 3600, 12)
        )

        self.call("/api/lora/projects", {"name": "a100_gpu", "preset": "locon", "triggerWord": ""}, method="POST")
        a100_root = Path(self.tmp.name) / "lora_projects" / "a100_gpu"
        a100_paths = ProjectPaths(a100_root)
        raw_grp = a100_paths.raw_dir / "default"
        raw_grp.mkdir(parents=True, exist_ok=True)
        img_file = raw_grp / "sample.png"
        Image.new("RGB", (64, 64), (120, 140, 180)).save(img_file)
        sha = hashlib.sha256(img_file.read_bytes()).hexdigest()
        a100_paths.raw_tags_file.write_text(
            json.dumps({"images": {sha: {"categories": {"general": {"1girl": 0.9}}}}}),
            encoding="utf-8",
        )

        l4_sess = colab_runner.SessionInfo(name="comfy-l4", endpoint="ep-l4", hardware="L4", shape="Std", variant="GPU")
        with ExitStack() as stack:
            stack.enter_context(patch.object(colab_runner, "list_sessions", return_value=[l4_sess]))
            create_mock = stack.enter_context(patch.object(colab_runner, "create_session", return_value="OK"))
            stop_mock = stack.enter_context(patch.object(colab_runner, "stop_session_info", return_value="OK"))
            stack.enter_context(patch.object(colab_runner, "check_drive_mounted", return_value=True))
            stack.enter_context(patch.object(colab_ops, "colab_sync", return_value="OK"))
            stack.enter_context(patch.object(colab_ops, "colab_init", return_value="OK"))
            stack.enter_context(patch.object(colab_ops, "colab_push_dataset", return_value="OK"))
            stack.enter_context(
                patch(
                    "comfy_studio.api.lora_auto_train.probe_colab_training_readiness",
                    return_value={"venvReady": True, "sdScriptsReady": True},
                )
            )
            train_mock = stack.enter_context(patch.object(colab_ops, "start_detached_colab_train", return_value="DONE"))
            stack.enter_context(patch.object(colab_ops, "colab_deploy_lora", return_value="OK"))

            job = self.call(
                "/api/lora/projects/a100_gpu/colab/auto-train",
                {"gpu": "A100", "targetSteps": 100},
                method="POST",
            )["job"]
            snap: dict[str, Any] = {}
            for _ in range(60):
                snap = self.call(f"/api/jobs/{job['id']}?offset=0")
                if snap.get("status") != "running":
                    break
                threading.Event().wait(0.05)

            self.assertEqual(snap.get("status"), "succeeded", snap.get("error"))
            create_mock.assert_called_once_with("comfy-a100", gpu="A100")
            stop_mock.assert_not_called()
            self.assertEqual(train_mock.call_args.kwargs["session"], "comfy-a100")

            job2 = self.call(
                "/api/lora/projects/a100_gpu/colab/auto-train",
                {"gpu": "A100", "session": "comfy-l4", "targetSteps": 100},
                method="POST",
            )["job"]
            snap2: dict[str, Any] = {}
            for _ in range(60):
                snap2 = self.call(f"/api/jobs/{job2['id']}?offset=0")
                if snap2.get("status") != "running":
                    break
                threading.Event().wait(0.05)

            self.assertEqual(snap2.get("status"), "succeeded", snap2.get("error"))
            stop_mock.assert_called_once_with(l4_sess)
            create_mock.assert_any_call("comfy-l4", gpu="A100")

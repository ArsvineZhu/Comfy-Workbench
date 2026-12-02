import json
import sqlite3
import unittest
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

from comfy_studio.assets import (
    AssetPaletteRecord,
    AssetRecord,
    AssetStore,
    AssetTagEntry,
    LoraProjectItem,
    LoraProjectRecord,
    PaletteSwatch,
    RunRecord,
)
from comfy_studio.vision.oklab import PaletteEntry, Rgb, analyze_image, delta_e00, rgb_to_oklab, wcag_contrast
from comfy_studio.vision.ort_adapter import OrtUnavailableError, TensorMeta, create_session, select_providers
from comfy_studio.vision.pixai_onnx import PixaiOnnxTagger, TagCatalog, preprocess_pixai_image
from comfy_studio.vision.u2net import SubjectMask, U2NetExtractor, preprocess_u2net_image


class AssetStoreTests(unittest.TestCase):
    def test_persistence_replacement_and_cascades(self) -> None:
        first = "2026-12-01T00:00:00Z"
        last = "2026-12-02T00:00:00Z"
        asset = AssetRecord("a" * 64, "source.png", 10, 20, "image/png", 1024, first, first)
        updated = replace(asset, source_path="renamed.png", updated_at=last)
        red = AssetTagEntry(asset.sha256, "general", "red", 0.9)
        blue = replace(red, tag="blue", score=0.8)
        palette = AssetPaletteRecord(
            asset.sha256, False, 1.0, "#FF0000", "#FF0000", (PaletteSwatch("#FF0000", 255, 0, 0, 1.0),), first
        )
        subject = replace(palette, is_subject=True, coverage=0.8)
        project = LoraProjectRecord("portrait", "portrait", "base-model", "subject", first, first)
        item = LoraProjectItem(project.name, asset.sha256, "portraits", None, False, first)
        run = RunRecord("run", "instance", "workflow", "prompt", asset.sha256, None, "queued", first)

        with TemporaryDirectory() as directory:
            path = Path(directory) / "assets.sqlite"
            with AssetStore(path) as store:
                store.upsert_asset(asset)
                store.replace_asset_tags(asset.sha256, [red])
                store.upsert_asset(replace(updated, created_at=last))
                self.assertEqual(store.get_asset_tags(asset.sha256), [red])
                store.replace_asset_tags(asset.sha256, [blue])
                with self.assertRaises(sqlite3.IntegrityError):
                    store.replace_asset_tags(asset.sha256, [red, red])
                with self.assertRaises(sqlite3.IntegrityError):
                    store.replace_asset_tags("absent", [replace(red, sha256="absent")])
                store.upsert_asset_palette(palette)
                store.upsert_asset_palette(subject)
                store.upsert_lora_project(project)
                store.upsert_lora_item(item)
                store.record_run(run)
                store.record_run(replace(run, status="completed"))

            with AssetStore(path) as store:
                self.assertEqual(store.get_asset(asset.sha256), updated)
                self.assertEqual(store.list_assets(), [updated])
                self.assertEqual(store.get_asset_tags(asset.sha256), [blue])
                self.assertEqual(store.get_asset_palette(asset.sha256), palette)
                self.assertEqual(store.get_asset_palette(asset.sha256, True), subject)
                self.assertEqual(store.list_lora_items(project.name), [item])
                self.assertEqual(store.list_runs("instance"), [replace(run, status="completed")])
                store.delete_asset(asset.sha256)
                self.assertIsNone(store.get_asset(asset.sha256))
                self.assertEqual(store.get_asset_tags(asset.sha256), [])
                self.assertIsNone(store.get_asset_palette(asset.sha256, True))
                self.assertEqual(store.list_lora_items(project.name), [])
                self.assertEqual(store.list_runs(), [])
                store.upsert_asset(asset)
                store.upsert_lora_item(item)

            with AssetStore(Path(directory) / "other.sqlite") as store, self.assertRaises(sqlite3.IntegrityError):
                store.upsert_lora_item(item)

            with closing(sqlite3.connect(path)) as db, db:
                journal_mode = db.execute("PRAGMA journal_mode").fetchone()
                self.assertEqual(journal_mode, ("wal",))
                db.execute("PRAGMA foreign_keys = ON")
                db.execute("DELETE FROM lora_projects WHERE name = ?", (project.name,))

            with AssetStore(path) as store:
                self.assertEqual(store.list_lora_items(project.name), [])
                self.assertEqual(store.get_asset(asset.sha256), asset)


class ColorAnalysisTests(unittest.TestCase):
    def test_color_conversions_and_distance(self) -> None:
        black, white, red, green = Rgb(0, 0, 0), Rgb(255, 255, 255), Rgb(255, 0, 0), Rgb(0, 255, 0)
        self.assertEqual(Rgb.try_parse(" #f00 "), red)
        self.assertIsNone(Rgb.try_parse("#zzzzzz"))
        self.assertEqual(red.hex, "#FF0000")
        self.assertEqual(red.css, "rgb(255 0 0)")
        np.testing.assert_allclose(
            rgb_to_oklab([[255, 0, 0], [255, 255, 255]]),
            [[0.62795536, 0.22486306, 0.12584630], [1, 0, 0]],
            atol=1e-7,
        )
        self.assertAlmostEqual(wcag_contrast(black, white), 21)
        self.assertAlmostEqual(wcag_contrast(red, black), 5.252)
        self.assertAlmostEqual(delta_e00(black, white), 100, places=4)
        self.assertAlmostEqual(delta_e00(red, green), 86.6082, places=3)
        self.assertAlmostEqual(delta_e00(green, red), delta_e00(red, green))
        self.assertEqual(delta_e00(red, red), 0)

    def test_analysis_uses_alpha_mask_and_rgb_bin_weights(self) -> None:
        image = Image.new("RGBA", (4, 1))
        image.putdata([(255, 0, 0, 255), (249, 0, 0, 255), (0, 0, 255, 128), (0, 255, 0, 0)])
        whole = analyze_image(image, color_count=1)
        self.assertEqual((whole.width, whole.height, whole.coverage, whole.is_subject), (4, 1, 1.0, False))
        self.assertEqual([entry.color for entry in whole.palette], [Rgb(252, 0, 0), Rgb(0, 0, 255)])
        self.assertAlmostEqual(whole.palette[0].fraction, 2 / (2 + 128 / 255))
        self.assertEqual(whole.average, Rgb(201, 0, 51))
        self.assertEqual(whole.average, whole.selected_average)

        mask = SubjectMask(4, 1, np.array([1, 0.75, 0.25, 1], dtype=np.float32))
        subject = analyze_image(image, mask, threshold=0.7)
        self.assertTrue(subject.is_subject)
        self.assertEqual(subject.palette, (PaletteEntry(Rgb(252, 0, 0), 1.0),))
        self.assertAlmostEqual(subject.coverage, 2 / (2 + 128 / 255))
        self.assertEqual(subject.average, whole.average)
        self.assertEqual(subject.selected_average, Rgb(252, 0, 0))

    def test_analysis_rejects_empty_selections(self) -> None:
        with self.assertRaisesRegex(ValueError, "no visible pixels"):
            _ = analyze_image(Image.new("RGBA", (1, 1)))
        with self.assertRaisesRegex(ValueError, "no visible subject pixels"):
            _ = analyze_image(Image.new("RGB", (1, 1)), SubjectMask(1, 1, np.zeros(1, dtype=np.float32)))


class U2NetTests(unittest.TestCase):
    def test_preprocessing_and_mask_interpolation(self) -> None:
        image = Image.new("RGBA", (1, 1), (0, 0, 0, 0))
        tensor = preprocess_u2net_image(image)
        self.assertEqual(tensor.shape, (1, 3, 320, 320))
        self.assertEqual(tensor.dtype, np.dtype(np.float32))
        np.testing.assert_allclose(
            tensor[0, :, 10, 10], [(1 - 0.485) / 0.229, (1 - 0.456) / 0.224, (1 - 0.406) / 0.225]
        )
        tensor = preprocess_u2net_image(Image.new("RGB", (1, 1), (50, 100, 0)))
        np.testing.assert_allclose(
            tensor[0, :, 0, 0], [(0.5 - 0.485) / 0.229, (1 - 0.456) / 0.224, -0.406 / 0.225], atol=1e-7
        )

        mask = SubjectMask(2, 2, np.array([0, 1, 0.5, 0], dtype=np.float32))
        np.testing.assert_allclose(mask.sample_grid(3, 3), [[0, 0.5, 1], [0.25, 0.375, 0.5], [0.5, 0.25, 0]])
        self.assertEqual(mask.sample_grid(1, 1).dtype, np.dtype(np.float64))

    def test_extraction_runs_cpu_session_and_clamps_output(self) -> None:
        with patch("comfy_studio.vision.u2net.create_session") as create:
            session = create.return_value[0]
            session.run.return_value = [np.array([[[[-1, 0.5], [0.75, 2]]]], dtype=np.float32)]
            create.return_value = (session, ["CPUExecutionProvider"])
            mask = U2NetExtractor(Path("subject.onnx")).extract(Image.new("RGB", (4, 4)))
            self.assertFalse(create.call_args.kwargs["prefer_gpu"])
            self.assertEqual(create.call_args.kwargs["graph_optimization"], "disable")
            self.assertEqual(session.run.call_args.args[0], ["1959"])
            self.assertEqual(session.run.call_args.args[1]["input.1"].shape, (1, 3, 320, 320))
        self.assertEqual((mask.width, mask.height), (2, 2))
        np.testing.assert_array_equal(mask.values, [0, 0.5, 0.75, 1])


class PixaiTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.config_path = Path(directory.name) / "config.json"
        self.config = {
            "tags": [f"tag_{index}" for index in range(30_877)],
            "tags_split": [["general", 30_875], ["rating", 2]],
            "category_best_threshold": {"general": 0.5, "rating": 0.8},
        }
        _ = self.config_path.write_text(json.dumps(self.config), encoding="utf-8")

    def test_letterbox_preserves_aspect_alpha_and_exif_orientation(self) -> None:
        image = Image.new("RGBA", (4, 2), (255, 0, 128, 255))
        image.putpixel((0, 0), (0, 0, 0, 0))
        tensor = preprocess_pixai_image(image, size=4)
        self.assertEqual(tensor.shape, (1, 3, 4, 4))
        self.assertEqual(tensor.dtype, np.dtype(np.float32))
        np.testing.assert_array_equal(tensor[0, :, [0, 3], :], -1)
        np.testing.assert_array_equal(tensor[0, :, 1, 0], [1, 1, 1])
        np.testing.assert_allclose(tensor[0, :, 1, 1], [1, -1, 128 / 127.5 - 1], atol=1e-7)
        image.getexif()[274] = 6
        rotated = preprocess_pixai_image(image, size=4)
        np.testing.assert_array_equal(rotated[0, :, :, [0, 3]], -1)
        np.testing.assert_array_equal(rotated[0, :, 0, 2], [1, 1, 1])

    def test_selection_thresholds_order_rounding_and_validation(self) -> None:
        catalog = TagCatalog.load(self.config_path)
        scores = np.zeros(30_877, dtype=np.float32)
        scores[:4] = [0.6, 0.93567, 0.6, 0.5]
        scores[-2:] = [0.75, 0.9]
        default = catalog.select(scores)
        self.assertEqual(list(default["general"].items()), [("tag_1", 0.9357), ("tag_0", 0.6), ("tag_2", 0.6)])
        self.assertEqual(default["rating"], {"tag_30876": 0.9})
        self.assertEqual(catalog.select(scores, threshold_override=0.6)["general"], {"tag_1": 0.9357})
        with self.assertRaisesRegex(ValueError, "30877 PixAI tag scores"):
            _ = catalog.select(scores[:-1])
        scores[17] = np.nan
        with self.assertRaisesRegex(ValueError, "finite"):
            _ = catalog.select(scores)
        self.config["tags_split"] = [["general", 30_874], ["rating", 2]]
        _ = self.config_path.write_text(json.dumps(self.config), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "match the tag list"):
            _ = TagCatalog.load(self.config_path)

    def test_tagger_checks_metadata_and_dispatches_both_modes(self) -> None:
        with patch("comfy_studio.vision.pixai_onnx.create_session") as create:
            session = create.return_value[0]
            session.get_inputs.return_value = [TensorMeta("input", ("batch", 3, 1008, 1008), "float")]
            session.get_outputs.return_value = [TensorMeta("prediction", (1, 30_877), "float")]
            scores = np.zeros((1, 30_877), dtype=np.float32)
            scores[0, :2] = [0.2, 0.1]
            session.run.return_value = [scores]
            create.return_value = (session, ["CPUExecutionProvider"])
            tagger = PixaiOnnxTagger(Path("tagger.onnx"), self.config_path, prefer_gpu=False)
            image = Image.new("RGB", (2, 2), "white")
            self.assertEqual(tagger.providers_used, ["CPUExecutionProvider"])
            self.assertEqual(tagger.tag_default(image), {})
            self.assertEqual(tagger.tag_raw(image), {"general": {"tag_0": 0.2}})
            self.assertFalse(create.call_args.kwargs["enable_mem_pattern"])
            self.assertEqual(session.run.call_args.args[0], ["prediction"])
            self.assertEqual(session.run.call_args.args[1]["input"].shape, (1, 3, 1008, 1008))
            session.get_outputs.return_value = [TensorMeta("prediction", (1, 30_876), "float")]
            with self.assertRaisesRegex(ValueError, "prediction"):
                _ = PixaiOnnxTagger(Path("tagger.onnx"), self.config_path)


class OrtAdapterTests(unittest.TestCase):
    def test_provider_order_and_session_options(self) -> None:
        available = ["CPUExecutionProvider", "CUDAExecutionProvider", "DmlExecutionProvider", "CoreMLExecutionProvider"]
        expected = ["DmlExecutionProvider", "CoreMLExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"]
        with patch("comfy_studio.vision.ort_adapter.importlib.import_module") as load:
            ort = load.return_value
            ort.get_available_providers.return_value = available
            self.assertEqual(select_providers(), expected)
            self.assertEqual(select_providers(False), ["CPUExecutionProvider"])
            raw_session = ort.InferenceSession.return_value
            raw_session.get_providers.return_value = expected
            raw_session.get_inputs.return_value = [SimpleNamespace(name="input", shape=[None, 3], type="tensor(float)")]
            session, providers = create_session(
                Path("model.onnx"),
                graph_optimization="disable",
                sequential=False,
                intra_op_num_threads=2,
                inter_op_num_threads=1,
                enable_mem_pattern=False,
                session_configs={"session.intra_op.allow_spinning": "0"},
            )
            self.assertEqual(session.get_inputs(), [TensorMeta("input", (-1, 3), "float")])
            self.assertEqual(providers, expected)
            options = ort.SessionOptions.return_value
            ort.InferenceSession.assert_called_once_with("model.onnx", options, expected)
            self.assertEqual(options.graph_optimization_level, ort.GraphOptimizationLevel.ORT_DISABLE_ALL)
            self.assertEqual(options.execution_mode, ort.ExecutionMode.ORT_PARALLEL)
            self.assertEqual(options.intra_op_num_threads, 2)
            self.assertEqual(options.inter_op_num_threads, 1)
            self.assertFalse(options.enable_mem_pattern)
            options.add_session_config_entry.assert_called_once_with("session.intra_op.allow_spinning", "0")

    def test_unavailable_runtime_surfaces_a_studio_error(self) -> None:
        with (
            patch("comfy_studio.vision.ort_adapter.importlib.import_module", side_effect=ImportError("missing")),
            self.assertRaises(OrtUnavailableError),
        ):
            _ = select_providers()

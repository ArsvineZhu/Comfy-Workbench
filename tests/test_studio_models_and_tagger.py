from __future__ import annotations

import hashlib
import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import cast
from unittest.mock import patch

from PIL import Image

from comfy_studio.assets.models import AssetRecord, AssetTagEntry
from comfy_studio.assets.store import AssetStore
from comfy_studio.lora.project import discover_raw_images, init_project
from comfy_studio.lora.tagger import run_lora_tagging
from comfy_studio.paths import default_data_dir
from comfy_studio.vision.model_store import ModelSpec, StudioModelStore
from comfy_studio.vision.translations import TagAnnotation, TagTranslator


class ModelStoreTests(unittest.TestCase):
    def test_paths_status_and_model_specs(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            with patch.dict(os.environ, {"COMFY_STUDIO_DATA_DIR": str(root)}):
                self.assertEqual(default_data_dir(), root)
            local_toml = root / "local.toml"
            local_toml.write_text('[studio]\ndata_dir = "custom_portable"\n', encoding="utf-8")
            with patch.dict(os.environ, {"COMFY_STUDIO_DATA_DIR": "", "COMFY_KIT_LOCAL": str(local_toml)}):
                self.assertEqual(default_data_dir(), root / "custom_portable")
            with (
                patch.dict(os.environ, {"COMFY_STUDIO_DATA_DIR": "", "COMFY_KIT_LOCAL": ""}),
                patch("comfy_studio.paths.find_studio_repo_root", return_value=root / "repo"),
            ):
                self.assertEqual(default_data_dir(), root / "repo" / "studio_data")
            with (
                patch.dict(os.environ, {"COMFY_STUDIO_DATA_DIR": "", "COMFY_KIT_LOCAL": ""}),
                patch("comfy_studio.paths.find_studio_repo_root", side_effect=FileNotFoundError),
            ):
                with (
                    patch("comfy_studio.paths.sys.frozen", True, create=True),
                    patch("comfy_studio.paths.sys.executable", str(root / "bin" / "studio.exe")),
                ):
                    self.assertEqual(default_data_dir(), root / "bin" / "studio_data")
                with (
                    patch("comfy_studio.paths.sys.frozen", False, create=True),
                    patch("comfy_studio.paths.Path.cwd", return_value=root / "work"),
                ):
                    self.assertEqual(default_data_dir(), root / "work" / "studio_data")
            store = StudioModelStore(root)
            self.assertIn("watermark_detector", {model.id for model in store.status_all()})
            self.assertEqual(store.models_dir, root / "models")
            status = store.status("pixai_onnx")
            self.assertFalse(status.installed)
            self.assertEqual(status.expected_bytes, 992_916_002)
            with self.assertRaisesRegex(FileNotFoundError, "PixAI Tagger"):
                _ = store.resolve_path("pixai_onnx")
            status.path.parent.mkdir(parents=True, exist_ok=True)
            _ = status.path.write_bytes(b"short")
            self.assertFalse(store.status("pixai_onnx").installed)

    def test_download_checks_size_hash_and_cleans_failed_partial_files(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.bin"
            data = b"known model data"
            _ = source.write_bytes(data)
            spec = ModelSpec(
                "pixai_onnx",
                "PixAI Tagger",
                "pixai-tagger-v1.0/model_fp16.onnx",
                source.as_uri(),
                len(data),
                hashlib.sha256(data).hexdigest().upper(),
            )
            store = StudioModelStore(root)
            with patch.dict("comfy_studio.vision.model_store._MODEL_SPECS", {"pixai_onnx": spec}):
                installed = store.download("pixai_onnx")
                self.assertTrue(installed.installed)
                self.assertEqual(installed.path.read_bytes(), data)
                self.assertEqual(store.resolve_path("pixai_onnx"), installed.path)
                _ = source.write_bytes(b"too short")
                with self.assertRaisesRegex(ValueError, "bytes; expected"):
                    _ = store.download("pixai_onnx")
                self.assertEqual(installed.path.read_bytes(), data)
                self.assertEqual(list(installed.path.parent.glob("*.part")), [])
                _ = source.write_bytes(b"x" * len(data))
                with self.assertRaisesRegex(ValueError, "SHA-256"):
                    _ = store.download("pixai_onnx")
                self.assertEqual(installed.path.read_bytes(), data)
                self.assertEqual(list(installed.path.parent.glob("*.part")), [])
                source.unlink()
                with self.assertRaises(OSError):
                    _ = store.download("pixai_onnx")
                self.assertEqual(list(installed.path.parent.glob("*.part")), [])


class TranslatorTests(unittest.TestCase):
    def test_compact_v1_translation_annotations_and_aliases(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            compact = root / "tags.json"
            payload: dict[str, object] = {
                "format": "compact-v1",
                "revision": "test-rich",
                "categories": ["General", "Artist", "Copyright", "Character", "Meta", "Unknown"],
                "rows": [
                    ["1girl", 0, 5000000, ["girl"], "一个女孩", ""],
                    ["long_hair", 0, 1200000, [], "长发", ""],
                    ["hair_ornament", 0, 500000, ["hair ornament"], "发饰", ""],
                    ["nude", 0, 300000, ["completely nude"], "裸体", ""],
                    ["amiya_(arknights)", 3, 35000, ["amiya"], "阿米娅", ""],
                ],
            }
            _ = compact.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            translator = TagTranslator.load(compact_tags_path=compact)
            self.assertEqual(translator.annotate("general", "long hair"), TagAnnotation("长发", False))
            self.assertEqual(translator.annotate("general", "LONG_HAIR"), TagAnnotation("长发", False))
            self.assertEqual(translator.annotate("general", "hair_ornament"), TagAnnotation("发饰", False))
            self.assertEqual(translator.annotate("general", "completely nude"), TagAnnotation("裸体", True))
            self.assertEqual(translator.annotate("character", "amiya"), TagAnnotation("阿米娅", False))
            self.assertEqual(translator.annotate("rating", "rating:q"), TagAnnotation("", True))
            self.assertEqual(translator.annotate("rating", "rating:e"), TagAnnotation("", True))
            self.assertEqual(
                TagTranslator.load(compact_tags_path=root / "missing.json").annotate("general", "x"),
                TagAnnotation("", False),
            )

    def test_builtin_nsfw_and_group_classification(self) -> None:
        translator = TagTranslator.load(compact_tags_path=None)
        for nsfw_tag in ("nipples", "nude", "pussy", "no panties", "censored", "sex", "ahegao"):
            self.assertTrue(translator.annotate("general", nsfw_tag).is_nsfw, nsfw_tag)
        for safe_tag in (
            "1girl",
            "skirt",
            "miniskirt",
            "thighs",
            "sweat",
            "open clothes",
            "on bed",
            "bed sheet",
            "glasses",
            "grass",
            "classroom",
            "breasts",
            "bikini",
            "adult pose",
        ):
            self.assertFalse(translator.annotate("general", safe_tag).is_nsfw, safe_tag)

        batch = translator.translate_batch(
            [
                "nipples",
                "1girl",
                "long hair",
                "pleated skirt",
                "smile",
                "from below",
                "sunlight",
                "totally_unknown_misc_tag",
            ]
        )
        self.assertEqual(batch["nipples"]["group"], "nsfw")
        self.assertEqual(batch["1girl"]["group"], "subject")
        self.assertEqual(batch["long hair"]["group"], "appearance")
        self.assertEqual(batch["pleated skirt"]["group"], "wardrobe")
        self.assertEqual(batch["smile"]["group"], "pose")
        self.assertEqual(batch["from below"]["group"], "composition")
        self.assertEqual(batch["sunlight"]["group"], "scene")
        self.assertEqual(batch["totally_unknown_misc_tag"]["group"], "other")


class LoraTaggingTests(unittest.TestCase):
    def test_reuses_caches_and_writes_new_tags_to_asset_store(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            project = root / "project"
            paths = init_project(project)
            for name, color in (("a.png", "red"), ("b.png", "green"), ("c.png", "blue"), ("d.png", "white")):
                Image.new("RGB", (8, 6), color).save(paths.raw_dir / name)
            _ = paths.exclude_file.write_text("d.png\n", encoding="utf-8")
            images = {item.rel_path: item for item in discover_raw_images(project)}
            raw_cached = {"general": {"project tag": 0.91}}
            _ = paths.raw_tags_file.write_text(
                json.dumps({"images": {images["a.png"].sha256: {"categories": raw_cached}}}), encoding="utf-8"
            )
            with AssetStore(root / "assets.sqlite") as store:
                for name in ("a.png", "b.png"):
                    item = images[name]
                    store.upsert_asset(
                        AssetRecord(item.sha256, str(item.path), 8, 6, "image/png", item.size_bytes, "old", "old")
                    )
                store.replace_asset_tags(
                    images["a.png"].sha256, [AssetTagEntry(images["a.png"].sha256, "general", "wrong", 0.1)]
                )
                cached = [
                    AssetTagEntry(images["b.png"].sha256, "general", "cached tag", 0.71234),
                    AssetTagEntry(images["b.png"].sha256, "rating", "rating:s", 0.97),
                ]
                store.replace_asset_tags(images["b.png"].sha256, cached)
                calls: list[tuple[int, int]] = []

                def tag(image: Image.Image) -> dict[str, dict[str, float]]:
                    calls.append(image.size)
                    return {"general": {"new tag": 0.8321}, "rating": {"rating:s": 0.95}}

                summary = run_lora_tagging(project, asset_store=store, tag_fn=tag, checkpoint_interval=1)
                self.assertEqual(
                    (summary.total_active, summary.cached_hits, summary.newly_tagged, summary.failed), (3, 2, 1, 0)
                )
                self.assertEqual(calls, [(8, 6)])
                cache = cast(
                    dict[str, dict[str, dict[str, object]]],
                    json.loads(summary.raw_tags_path.read_text(encoding="utf-8")),
                )
                self.assertEqual(cache["images"][images["a.png"].sha256]["categories"], raw_cached)
                self.assertEqual(
                    cache["images"][images["b.png"].sha256]["categories"],
                    {"general": {"cached tag": 0.71234}, "rating": {"rating:s": 0.97}},
                )
                asset = store.get_asset(images["c.png"].sha256)
                self.assertIsNotNone(asset)
                assert asset is not None
                self.assertEqual((asset.width, asset.height, asset.mime_type), (8, 6, "image/png"))
                self.assertEqual(
                    store.get_asset_tags(images["c.png"].sha256),
                    [
                        AssetTagEntry(images["c.png"].sha256, "general", "new tag", 0.8321),
                        AssetTagEntry(images["c.png"].sha256, "rating", "rating:s", 0.95),
                    ],
                )
                with patch("comfy_studio.lora.tagger.PixaiOnnxTagger", side_effect=AssertionError("model loaded")):
                    repeated = run_lora_tagging(project, asset_store=store)
                self.assertEqual((repeated.cached_hits, repeated.newly_tagged), (3, 0))
                summary.raw_tags_path.unlink()
                with patch("comfy_studio.lora.tagger.PixaiOnnxTagger", side_effect=AssertionError("model loaded")):
                    from_assets = run_lora_tagging(project, asset_store=store)
                self.assertEqual((from_assets.cached_hits, from_assets.newly_tagged), (3, 0))
                cache = cast(
                    dict[str, dict[str, dict[str, object]]],
                    json.loads(from_assets.raw_tags_path.read_text(encoding="utf-8")),
                )
                self.assertEqual(
                    cache["images"][images["b.png"].sha256]["categories"],
                    {"general": {"cached tag": 0.71234}, "rating": {"rating:s": 0.97}},
                )

    def test_force_and_failed_images_keep_working(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            paths = init_project(root)
            Image.new("RGB", (3, 2), "red").save(paths.raw_dir / "good.png")
            _ = (paths.raw_dir / "bad.png").write_bytes(b"not an image")
            with AssetStore(root / "assets.sqlite") as store:
                first = run_lora_tagging(root, asset_store=store, tag_fn=lambda _: {"general": {"old": 0.3}})
                self.assertEqual((first.newly_tagged, first.failed), (1, 1))
                item = next(image for image in discover_raw_images(root) if image.rel_path == "good.png")
                previous = store.get_asset(item.sha256)
                assert previous is not None
                second = run_lora_tagging(
                    root, asset_store=store, force=True, tag_fn=lambda _: {"general": {"new": 0.8}}
                )
                self.assertEqual((second.cached_hits, second.newly_tagged, second.failed), (0, 1, 1))
                self.assertEqual(store.get_asset_tags(item.sha256), [AssetTagEntry(item.sha256, "general", "new", 0.8)])
                current = store.get_asset(item.sha256)
                assert current is not None
                self.assertEqual(current.created_at, previous.created_at)

    def test_lazy_onnx_tagger_uses_project_threshold(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            paths = init_project(root)
            Image.new("RGB", (4, 4), "red").save(paths.raw_dir / "image.png")
            models = StudioModelStore(root / "data")
            for model_id in ("pixai_onnx", "pixai_config"):
                path = models.status(model_id).path
                path.parent.mkdir(parents=True, exist_ok=True)
                _ = path.write_bytes(b"test")
            spec = ModelSpec("pixai_onnx", "PixAI Tagger", "pixai-tagger-v1.0/model_fp16.onnx", "", 4, None)
            with (
                patch.dict("comfy_studio.vision.model_store._MODEL_SPECS", {"pixai_onnx": spec}),
                patch("comfy_studio.lora.tagger.PixaiOnnxTagger") as cls,
            ):
                cls.return_value.tag_raw.return_value = {"general": {"tag": 0.6}}
                summary = run_lora_tagging(root, model_store=models, prefer_gpu=False)
                self.assertEqual(summary.newly_tagged, 1)
                self.assertEqual(
                    cls.call_args.args, (models.resolve_path("pixai_onnx"), models.resolve_path("pixai_config"))
                )
                self.assertFalse(cls.call_args.kwargs["prefer_gpu"])
                self.assertEqual(cls.return_value.tag_raw.call_args.kwargs["raw_threshold"], 0.1)


if __name__ == "__main__":
    unittest.main()

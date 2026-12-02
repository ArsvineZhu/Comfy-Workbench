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
from comfy_studio.vision.model_store import ModelSpec, StudioModelStore, default_data_dir
from comfy_studio.vision.translations import TagAnnotation, TagSearchHit, TagTranslator


class ModelStoreTests(unittest.TestCase):
    def test_paths_status_and_local_translations(self) -> None:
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
                patch("comfy_studio.vision.model_store.find_repo_root", return_value=root / "repo"),
            ):
                self.assertEqual(default_data_dir(), root / "repo" / "studio_data")
            with (
                patch.dict(os.environ, {"COMFY_STUDIO_DATA_DIR": "", "COMFY_KIT_LOCAL": ""}),
                patch("comfy_studio.vision.model_store.find_repo_root", side_effect=FileNotFoundError),
            ):
                with (
                    patch("comfy_studio.vision.model_store.sys.frozen", True, create=True),
                    patch("comfy_studio.vision.model_store.sys.executable", str(root / "bin" / "studio.exe")),
                ):
                    self.assertEqual(default_data_dir(), root / "bin" / "studio_data")
                with (
                    patch("comfy_studio.vision.model_store.sys.frozen", False, create=True),
                    patch("comfy_studio.vision.model_store.Path.cwd", return_value=root / "work"),
                ):
                    self.assertEqual(default_data_dir(), root / "work" / "studio_data")
            store = StudioModelStore(root)
            self.assertEqual(len(store.status_all()), 4)
            self.assertEqual(store.models_dir, root / "models")
            status = store.status("pixai_onnx")
            self.assertFalse(status.installed)
            self.assertEqual(status.expected_bytes, 992_916_002)
            with self.assertRaisesRegex(FileNotFoundError, "PixAI Tagger"):
                _ = store.resolve_path("pixai_onnx")
            with self.assertRaisesRegex(ValueError, "no download URL"):
                _ = store.download("tag_translations")
            translation = store.status("tag_translations").path
            translation.parent.mkdir(parents=True)
            _ = translation.write_text("{}", encoding="utf-8")
            self.assertEqual(store.download("tag_translations").path, translation)
            self.assertEqual(store.resolve_path("tag_translations"), translation)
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
    def test_translation_nsfw_and_bilingual_search(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            translations = root / "translations.json"
            csv_path = root / "tags_enhanced.csv"
            entries = {
                "long_hair": ["长发", "long_hair"],
                "hair ornament": ["发饰", "hair_ornament"],
                "adult pose": ["成人姿势", "canonical_adult"],
                "rating:q": ["敏感", "rating:q"],
            }
            _ = translations.write_text(json.dumps({"entries": entries}, ensure_ascii=False), encoding="utf-8")
            csv_data = (
                "name,category,nsfw,other\n"
                "canonical adult,general,yes,中文\n"
                "long_hair,1,true,角色\n"
                "hair ornament,0,false,装饰\n"
                "another_tag,,1,中文\n"
            )
            _ = csv_path.write_bytes(csv_data.encode("gb18030"))
            translator = TagTranslator.load(translations, nsfw_csv_path=csv_path)
            self.assertEqual(translator.annotate("general", "ADULT_POSE"), TagAnnotation("成人姿势", True))
            self.assertEqual(translator.annotate("general", "another tag"), TagAnnotation("", True))
            self.assertEqual(translator.annotate("character", "adult pose"), TagAnnotation("成人姿势", False))
            self.assertEqual(translator.annotate("rating", "rating:q"), TagAnnotation("敏感", True))
            self.assertEqual(translator.annotate("rating", "rating:e"), TagAnnotation("", True))
            self.assertEqual(translator.annotate("general", "long hair"), TagAnnotation("长发", False))
            self.assertEqual(
                translator.search("HAIR"),
                [TagSearchHit("hair ornament", "发饰", False), TagSearchHit("long_hair", "长发", False)],
            )
            self.assertEqual(translator.search("成人", 1), [TagSearchHit("adult pose", "成人姿势", True)])
            self.assertEqual(translator.search("hair_orn"), [TagSearchHit("hair ornament", "发饰", False)])
            self.assertEqual(translator.search("", 30), [])
            self.assertEqual(TagTranslator.load(None, nsfw_csv_path=root / "missing.csv").search("hair"), [])
            _ = csv_path.write_text("name,nsfw\nadult pose,yes\n", encoding="utf-8")
            self.assertFalse(
                TagTranslator.load(translations, nsfw_csv_path=csv_path).annotate("general", "adult pose").is_nsfw
            )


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

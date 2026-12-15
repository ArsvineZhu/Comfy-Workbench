from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from typing import cast
from unittest import mock

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from workbench_worker.vision import ort as ort_mod
from workbench_worker.vision.oklab import analyze_image
from workbench_worker.vision.ort import TensorMeta
from workbench_worker.vision.pixai import PixaiOnnxTagger
from workbench_worker.vision.u2net import SubjectMask, U2NetExtractor
from workbench_worker.vision.watermark import WatermarkDetector
from workbench_worker.vision_worker import VisionSessionPool, build_vision_server


class _FakePixaiSession:
    def __init__(self, *, run_gate: threading.Event | None = None, entered: threading.Event | None = None) -> None:
        self.calls = 0
        self._run_gate = run_gate
        self._entered = entered

    def get_inputs(self) -> list[TensorMeta]:
        return [TensorMeta("input", (1, 3, 1008, 1008), "float")]

    def get_outputs(self) -> list[TensorMeta]:
        return [TensorMeta("prediction", (1, 30_877), "float")]

    def get_providers(self) -> list[str]:
        return ["CPUExecutionProvider"]

    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]:
        _ = output_names
        if self._entered is not None:
            self._entered.set()
        if self._run_gate is not None:
            self._run_gate.wait(2.0)
        self.calls += 1
        assert input_feed["input"].shape == (1, 3, 1008, 1008)
        scores = np.zeros((1, 30_877), dtype=np.float32)
        scores[0, 0] = 0.91
        scores[0, 1] = 0.25
        scores[0, 2] = 0.08
        scores[0, 30_876] = 0.18
        return [scores]


class _FakeU2NetSession:
    def get_inputs(self) -> list[TensorMeta]:
        return [TensorMeta("input.1", (1, 3, 320, 320), "float")]

    def get_outputs(self) -> list[TensorMeta]:
        return [TensorMeta("1959", (1, 1, 320, 320), "float")]

    def get_providers(self) -> list[str]:
        return ["CPUExecutionProvider"]

    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]:
        _ = output_names
        assert input_feed["input.1"].shape == (1, 3, 320, 320)
        mask = np.zeros((1, 1, 320, 320), dtype=np.float32)
        mask[:, :, 60:260, 60:260] = 0.95
        return [mask]


class _FakeWatermarkSession:
    def get_inputs(self) -> list[TensorMeta]:
        return [TensorMeta("images", (1, 3, 640, 640), "float")]

    def get_outputs(self) -> list[TensorMeta]:
        return [TensorMeta("output0", (1, 5, 1), "float")]

    def get_providers(self) -> list[str]:
        return ["CPUExecutionProvider"]

    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]:
        _ = output_names
        batch = input_feed["images"].shape[0]
        out = np.zeros((batch, 5, 1), dtype=np.float32)
        out[0, :, 0] = np.array([320.0, 320.0, 128.0, 64.0, 0.82], dtype=np.float32)
        return [out]


class VisionWorkerTests(unittest.TestCase):
    def test_select_providers_includes_directml_by_default(self) -> None:
        with self.subTest("test_select_providers_includes_directml_by_default"):
            fake_ort = mock.Mock()
            fake_ort.get_available_providers.return_value = ["DmlExecutionProvider", "CPUExecutionProvider"]
            with mock.patch.object(ort_mod, "_runtime", return_value=fake_ort):
                self.assertEqual(
                    ort_mod.select_providers(prefer_gpu=True), ["DmlExecutionProvider", "CPUExecutionProvider"]
                )
                self.assertEqual(
                    ort_mod.select_providers(prefer_gpu=True, allow_directml=False), ["CPUExecutionProvider"]
                )
                self.assertEqual(ort_mod.select_providers(prefer_gpu=False), ["CPUExecutionProvider"])
        with self.subTest("test_create_session_falls_back_to_cpu_when_gpu_init_fails"):
            fake_session = _FakePixaiSession()
            fake_ort = mock.Mock()
            fake_ort.get_available_providers.return_value = ["DmlExecutionProvider", "CPUExecutionProvider"]
            fake_ort.InferenceSession.side_effect = [RuntimeError("D3D12 init failed"), fake_session]
            with mock.patch.object(ort_mod, "_runtime", return_value=fake_ort):
                session, providers = ort_mod.create_session(Path("dummy.onnx"), prefer_gpu=True, allow_directml=True)
            self.assertEqual((providers, fake_ort.InferenceSession.call_count), (["CPUExecutionProvider"], 2))
            self.assertEqual(
                fake_ort.InferenceSession.call_args_list[0].args[2], ["DmlExecutionProvider", "CPUExecutionProvider"]
            )
            self.assertEqual(fake_ort.InferenceSession.call_args_list[1].args[2], ["CPUExecutionProvider"])
            _ = session

    def test_vision_worker_rpc_dispatch_and_warm_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            img_path = root / "sample.png"
            Image.new("RGB", (320, 240), (220, 120, 80)).save(img_path, format="PNG")
            model_path = root / "dummy.onnx"
            model_path.write_bytes(b"onnx")
            config_path = root / "pixai_config.json"
            tags = [f"tag_{i}" for i in range(30_877)]
            tags[0] = "1girl"
            tags[1] = "low_conf_general"
            tags[2] = "sub_raw_general"
            tags[30_876] = "rating:general"
            config_path.write_text(
                json.dumps(
                    {
                        "tags": tags,
                        "tags_split": [["general", 30_876], ["rating", 1]],
                        "category_best_threshold": {"general": 0.3, "rating": 0.3},
                    }
                ),
                encoding="utf-8",
            )
            mask_out = root / "masks" / "sample_mask.png"
            pixai_loads = 0
            fake_pixai_session = _FakePixaiSession()

            def make_tagger(
                mp: Path, cp: Path, input_side: int | None, num_classes: int | None, prefer_gpu: bool, allow_dml: bool
            ) -> PixaiOnnxTagger:
                nonlocal pixai_loads
                pixai_loads += 1
                return PixaiOnnxTagger(
                    mp,
                    cp,
                    input_side=input_side,
                    num_classes=num_classes,
                    prefer_gpu=prefer_gpu,
                    allow_directml=allow_dml,
                    session=fake_pixai_session,
                )

            pool = VisionSessionPool(
                tagger_factory=make_tagger,
                u2net_factory=lambda mp: U2NetExtractor(mp, session=_FakeU2NetSession()),
                watermark_factory=lambda mp, pg, ad: WatermarkDetector(
                    mp, prefer_gpu=pg, allow_directml=ad, session=_FakeWatermarkSession()
                ),
            )
            in_r, in_w = os.pipe()
            out_r, out_w = os.pipe()
            s_in = os.fdopen(in_r, "rb", buffering=0)
            c_in = os.fdopen(in_w, "wb", buffering=0)
            c_out = os.fdopen(out_r, "rb", buffering=0)
            s_out = os.fdopen(out_w, "wb", buffering=0)
            server = build_vision_server(pool=pool, stdin=s_in, stdout=s_out)
            thread = threading.Thread(target=lambda: server.serve_forever(protect_stdio=False), daemon=True)
            thread.start()

            def call(req_id: int, method: str, params: dict[str, object]) -> dict[str, object]:
                c_in.write(
                    (json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\n").encode(
                        "utf-8"
                    )
                )
                c_in.flush()
                return cast("dict[str, object]", json.loads(c_out.readline().decode("utf-8")))

            try:
                tag_params: dict[str, object] = {
                    "imagePath": str(img_path),
                    "modelPath": str(model_path),
                    "configPath": str(config_path),
                    "rawThreshold": 0.10,
                    "generalThreshold": 0.35,
                    "inputSide": 1008,
                    "numClasses": 30_877,
                }
                r1 = call(1, "vision.tag", tag_params)
                r2 = call(2, "vision.tag", {**tag_params, "rawThreshold": 0.30, "generalThreshold": 0.20})
                self.assertEqual(pixai_loads, 1)
                self.assertEqual(fake_pixai_session.calls, 2)
                cats = cast("dict[str, dict[str, float]]", cast("dict[str, object]", r1["result"])["categories"])
                self.assertIn("1girl", cats["general"])
                self.assertIn("low_conf_general", cats["general"])
                self.assertNotIn("sub_raw_general", cats["general"])
                self.assertIn("rating:general", cats["rating"])
                cats2 = cast("dict[str, dict[str, float]]", cast("dict[str, object]", r2["result"])["categories"])
                self.assertIn("low_conf_general", cats2["general"])
                self.assertNotIn("rating:general", cats2.get("rating", {}))
                self.assertEqual(cast("dict[str, object]", r2["result"])["providersUsed"], ["CPUExecutionProvider"])
                rm = call(
                    3,
                    "vision.subject_mask",
                    {
                        "imagePath": str(img_path),
                        "modelPath": str(model_path),
                        "outputMaskPath": str(mask_out),
                        "inputSide": 320,
                    },
                )
                self.assertTrue(mask_out.is_file())
                self.assertEqual(cast("dict[str, object]", rm["result"])["width"], 320)
                ro = call(
                    4,
                    "vision.oklab",
                    {"imagePath": str(img_path), "maskPath": str(mask_out), "threshold": 0.5, "colorCount": 3},
                )
                oklab_res = cast("dict[str, object]", ro["result"])
                self.assertTrue(oklab_res["isSubject"])
                self.assertGreater(len(cast("list[object]", oklab_res["swatches"])), 0)
                rw = call(
                    5,
                    "vision.detect_watermarks",
                    {
                        "imagePath": str(img_path),
                        "modelPath": str(model_path),
                        "confidenceMin": 0.25,
                        "maxRegions": 32,
                        "fullSide": 960,
                        "cropSide": 640,
                    },
                )
                boxes = cast("list[dict[str, float]]", cast("dict[str, object]", rw["result"])["boxes"])
                self.assertEqual(len(boxes), 1)
                self.assertGreaterEqual(boxes[0]["confidence"], 0.8)
                ru = call(6, "vision.unload", {"modelKind": "all"})
                unloaded = cast("list[str]", cast("dict[str, object]", ru["result"])["unloaded"])
                self.assertEqual(sorted(unloaded), ["pixai", "u2net", "watermark"])
            finally:
                c_in.close()
                thread.join(timeout=5.0)
                c_out.close()
                s_in.close()
                s_out.close()

    def test_oklab_honors_unclamped_color_count_and_threshold_bounds(self) -> None:
        palette_rgb = [
            (230, 25, 75),
            (60, 180, 75),
            (255, 225, 25),
            (0, 130, 200),
            (245, 130, 48),
            (145, 30, 180),
            (70, 240, 240),
            (240, 50, 230),
            (210, 245, 60),
            (250, 190, 212),
            (0, 128, 128),
            (170, 110, 40),
        ]
        arr = np.zeros((120, 120, 3), dtype=np.uint8)
        for idx, col in enumerate(palette_rgb):
            arr[idx * 10 : (idx + 1) * 10, :, :] = col
        img = Image.fromarray(arr, mode="RGB")

        one_res = analyze_image(img, threshold=0.5, color_count=1)
        self.assertEqual(len(one_res.palette), 1)

        twelve_res = analyze_image(img, threshold=0.5, color_count=12)
        self.assertGreater(len(twelve_res.palette), 8)
        self.assertLessEqual(len(twelve_res.palette), 12)

        mask_grid = np.full((120, 120), 0.02, dtype=np.float32)  # < old 0.05 floor
        mask_grid[:20, :] = 0.97  # > old 0.95 ceiling
        mask = SubjectMask(120, 120, mask_grid)

        low_t = analyze_image(img, mask=mask, threshold=0.01, color_count=10)
        self.assertTrue(low_t.is_subject)
        self.assertGreaterEqual(len(low_t.palette), 8)

        with self.assertRaises(ValueError):
            analyze_image(img, mask=mask, threshold=0.98, color_count=10)

    def test_session_pool_isolates_per_model_locks_and_waits_for_active_inference_on_unload(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            img_path = root / "sample.png"
            Image.new("RGB", (64, 64), (120, 130, 140)).save(img_path, format="PNG")
            model_path = root / "m.onnx"
            model_path.write_bytes(b"onnx")
            cfg_path = root / "cfg.json"
            tags = [f"t_{i}" for i in range(30_877)]
            cfg_path.write_text(
                json.dumps(
                    {
                        "tags": tags,
                        "tags_split": [["general", 30_877]],
                        "category_best_threshold": {"general": 0.3},
                    }
                ),
                encoding="utf-8",
            )
            mask_out = root / "mask.png"

            pixai_load_started = threading.Event()
            release_pixai_load = threading.Event()
            pixai_run_entered = threading.Event()
            release_pixai_run = threading.Event()
            fake_pixai = _FakePixaiSession(run_gate=release_pixai_run, entered=pixai_run_entered)

            def slow_tagger(
                mp: Path, cp: Path, side: int | None, classes: int | None, pg: bool, ad: bool
            ) -> PixaiOnnxTagger:
                pixai_load_started.set()
                release_pixai_load.wait(2.0)
                return PixaiOnnxTagger(
                    mp, cp, input_side=side, num_classes=classes, prefer_gpu=pg, allow_directml=ad, session=fake_pixai
                )

            pool = VisionSessionPool(
                tagger_factory=slow_tagger,
                u2net_factory=lambda mp: U2NetExtractor(mp, session=_FakeU2NetSession()),
                watermark_factory=lambda mp, pg, ad: WatermarkDetector(
                    mp, prefer_gpu=pg, allow_directml=ad, session=_FakeWatermarkSession()
                ),
            )
            tag_done = threading.Event()

            def run_tag() -> None:
                with (
                    pool.use_tagger(
                        model_path,
                        cfg_path,
                        input_side=1008,
                        num_classes=30_877,
                        prefer_gpu=False,
                        allow_directml=False,
                    ) as tagger,
                    Image.open(img_path) as im,
                ):
                    tagger.tag(im, raw_threshold=0.10, general_threshold=0.35)
                tag_done.set()

            t_tag = threading.Thread(target=run_tag, daemon=True)
            t_tag.start()
            self.assertTrue(pixai_load_started.wait(2.0))
            with pool.use_u2net(model_path) as extractor, Image.open(img_path) as im:
                mask = extractor.extract(im)
                mask.write_png_atomic(mask_out)
            self.assertEqual(mask.width, 320)
            release_pixai_load.set()
            self.assertTrue(pixai_run_entered.wait(2.0))

            unload_finished = threading.Event()
            unloaded_models: list[str] = []

            def run_unload() -> None:
                unloaded_models.extend(pool.unload("pixai"))
                unload_finished.set()

            t_unload = threading.Thread(target=run_unload, daemon=True)
            t_unload.start()
            self.assertFalse(unload_finished.wait(0.1))
            release_pixai_run.set()
            self.assertTrue(tag_done.wait(2.0))
            self.assertTrue(unload_finished.wait(2.0))
            self.assertEqual(unloaded_models, ["pixai"])
            t_tag.join(timeout=2.0)
            t_unload.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()

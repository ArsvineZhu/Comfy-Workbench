"""Offline tests for vision_worker (PixAI, U2Net, YOLO11 watermark, Oklab, unload, DirectML guard)."""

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
from workbench_worker.vision.ort import TensorMeta
from workbench_worker.vision.pixai import PixaiOnnxTagger
from workbench_worker.vision.u2net import U2NetExtractor
from workbench_worker.vision.watermark import WatermarkDetector
from workbench_worker.vision_worker import VisionSessionPool, build_vision_server


class _FakePixaiSession:
    def __init__(self) -> None:
        self.calls = 0

    def get_inputs(self) -> list[TensorMeta]:
        return [TensorMeta("input", (1, 3, 1008, 1008), "float")]

    def get_outputs(self) -> list[TensorMeta]:
        return [TensorMeta("prediction", (1, 30_877), "float")]

    def get_providers(self) -> list[str]:
        return ["CPUExecutionProvider"]

    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]:
        _ = output_names
        self.calls += 1
        assert input_feed["input"].shape == (1, 3, 1008, 1008)
        scores = np.zeros((1, 30_877), dtype=np.float32)
        scores[0, 0] = 0.91
        scores[0, 1] = 0.25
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
        fake_ort = mock.Mock()
        fake_ort.get_available_providers.return_value = ["DmlExecutionProvider", "CPUExecutionProvider"]
        with mock.patch.object(ort_mod, "_runtime", return_value=fake_ort):
            self.assertEqual(
                ort_mod.select_providers(prefer_gpu=True), ["DmlExecutionProvider", "CPUExecutionProvider"]
            )
            self.assertEqual(ort_mod.select_providers(prefer_gpu=True, allow_directml=False), ["CPUExecutionProvider"])
            self.assertEqual(ort_mod.select_providers(prefer_gpu=False), ["CPUExecutionProvider"])

    def test_create_session_falls_back_to_cpu_when_gpu_init_fails(self) -> None:
        fake_session = _FakePixaiSession()
        fake_ort = mock.Mock()
        fake_ort.get_available_providers.return_value = ["DmlExecutionProvider", "CPUExecutionProvider"]
        fake_ort.InferenceSession.side_effect = [RuntimeError("D3D12 init failed"), fake_session]
        with mock.patch.object(ort_mod, "_runtime", return_value=fake_ort):
            session, providers = ort_mod.create_session(Path("dummy.onnx"), prefer_gpu=True, allow_directml=True)
        self.assertEqual(providers, ["CPUExecutionProvider"])
        self.assertEqual(fake_ort.InferenceSession.call_count, 2)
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
                mp: Path,
                cp: Path,
                input_side: int | None,
                num_classes: int | None,
                prefer_gpu: bool,
                allow_dml: bool,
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
            s_in, c_in = os.fdopen(in_r, "rb", buffering=0), os.fdopen(in_w, "wb", buffering=0)
            c_out, s_out = os.fdopen(out_r, "rb", buffering=0), os.fdopen(out_w, "wb", buffering=0)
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
                r2 = call(2, "vision.tag", tag_params)
                self.assertEqual(pixai_loads, 1)
                self.assertEqual(fake_pixai_session.calls, 2)
                cats = cast("dict[str, dict[str, float]]", cast("dict[str, object]", r1["result"])["categories"])
                self.assertIn("1girl", cats["general"])
                self.assertNotIn("low_conf_general", cats["general"])
                self.assertIn("rating:general", cats["rating"])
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
                    {
                        "imagePath": str(img_path),
                        "maskPath": str(mask_out),
                        "threshold": 0.5,
                        "colorCount": 3,
                    },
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


if __name__ == "__main__":
    unittest.main()

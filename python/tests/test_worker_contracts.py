from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import IO, cast
from unittest import mock

from PIL import Image

from workbench_worker.colab import remote_io, runner
from workbench_worker.colab_worker import build_colab_server
from workbench_worker.cv_worker import build_cv_server
from workbench_worker.rpc import INVALID_PARAMS, JsonRpcServer
from workbench_worker.vision_worker import build_vision_server

ServerBuilder = Callable[[IO[bytes], IO[bytes]], JsonRpcServer]


def _vision_builder(stdin: IO[bytes], stdout: IO[bytes]) -> JsonRpcServer:
    return build_vision_server(stdin=stdin, stdout=stdout)


def _cv_builder(stdin: IO[bytes], stdout: IO[bytes]) -> JsonRpcServer:
    return build_cv_server(stdin=stdin, stdout=stdout)


def _colab_builder(stdin: IO[bytes], stdout: IO[bytes]) -> JsonRpcServer:
    return build_colab_server(stdin=stdin, stdout=stdout)


def _run_rpc_call(
    builder: ServerBuilder, method: str, params: Mapping[str, object]
) -> tuple[list[dict[str, object]], dict[str, object]]:
    in_r, in_w = os.pipe()
    out_r, out_w = os.pipe()
    s_in = os.fdopen(in_r, "rb", buffering=0)
    c_in = os.fdopen(in_w, "wb", buffering=0)
    c_out = os.fdopen(out_r, "rb", buffering=0)
    s_out = os.fdopen(out_w, "wb", buffering=0)
    server = builder(s_in, s_out)
    thread = threading.Thread(target=lambda: server.serve_forever(protect_stdio=False), daemon=True)
    thread.start()
    notifications: list[dict[str, object]] = []
    response: dict[str, object] | None = None
    try:
        frame = {"jsonrpc": "2.0", "id": 7, "method": method, "params": dict(params), "traceId": "contract-trace-7"}
        c_in.write((json.dumps(frame) + "\n").encode("utf-8"))
        c_in.flush()
        while True:
            raw = c_out.readline()
            if not raw:
                break
            msg = cast("dict[str, object]", json.loads(raw.decode("utf-8")))
            if "method" in msg:
                notifications.append(msg)
            else:
                response = msg
                break
    finally:
        c_in.close()
        thread.join(timeout=5.0)
        c_out.close()
        s_in.close()
        s_out.close()
    assert response is not None, f"Missing RPC response for {method}"
    return notifications, response


class WorkerContractTests(unittest.TestCase):
    def _assert_invalid_params(self, resp: dict[str, object], expected_field: str) -> None:
        self.assertIn("error", resp, f"Expected INVALID_PARAMS error for '{expected_field}', got {resp}")
        err = cast("dict[str, object]", resp["error"])
        self.assertEqual(err["code"], INVALID_PARAMS)
        data = cast("dict[str, object]", err["data"])
        self.assertEqual(data["errorCode"], "INVALID_INPUT")
        self.assertIn(expected_field, str(err["message"]))

    def test_vision_worker_rejects_omitted_numeric_thresholds_with_32602(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            img = root / "img.png"
            Image.new("RGB", (64, 64), (100, 120, 140)).save(img, format="PNG")
            model = root / "m.onnx"
            model.write_bytes(b"onnx")
            cfg = root / "cfg.json"
            cfg.write_text("{}", encoding="utf-8")
            _, r_no_raw = _run_rpc_call(
                _vision_builder,
                "vision.tag",
                {"imagePath": str(img), "modelPath": str(model), "configPath": str(cfg), "generalThreshold": 0.35},
            )
            self._assert_invalid_params(r_no_raw, "rawThreshold")
            _, r_no_gen = _run_rpc_call(
                _vision_builder,
                "vision.tag",
                {"imagePath": str(img), "modelPath": str(model), "configPath": str(cfg), "rawThreshold": 0.10},
            )
            self._assert_invalid_params(r_no_gen, "generalThreshold")
            _, r_no_conf = _run_rpc_call(
                _vision_builder,
                "vision.detect_watermarks",
                {"imagePath": str(img), "modelPath": str(model), "maxRegions": 32},
            )
            self._assert_invalid_params(r_no_conf, "confidenceMin")
            _, r_no_max = _run_rpc_call(
                _vision_builder,
                "vision.detect_watermarks",
                {"imagePath": str(img), "modelPath": str(model), "confidenceMin": 0.25},
            )
            self._assert_invalid_params(r_no_max, "maxRegions")
            _, r_no_oklab_t = _run_rpc_call(_vision_builder, "vision.oklab", {"imagePath": str(img), "colorCount": 5})
            self._assert_invalid_params(r_no_oklab_t, "threshold")
            _, r_no_oklab_c = _run_rpc_call(_vision_builder, "vision.oklab", {"imagePath": str(img), "threshold": 0.5})
            self._assert_invalid_params(r_no_oklab_c, "colorCount")

    def test_cv_worker_rejects_omitted_thresholds_with_32602(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            img = Path(tmp) / "img.png"
            Image.new("RGB", (64, 64), (80, 120, 200)).save(img, format="PNG")
            cases: tuple[tuple[str, dict[str, object]], ...] = (
                ("maxColors", {"imagePath": str(img), "familyThreshold": 22.0, "jnd": 2.3}),
                ("familyThreshold", {"imagePath": str(img), "maxColors": 3, "jnd": 2.3}),
                ("jnd", {"imagePath": str(img), "maxColors": 3, "familyThreshold": 22.0}),
            )
            for missing_key, payload in cases:
                with self.subTest(missing=missing_key):
                    _, resp = _run_rpc_call(_cv_builder, "cv.extract_character_colors", payload)
                    self._assert_invalid_params(resp, missing_key)

    def test_colab_worker_rejects_omitted_timeouts_chunk_sizes_and_thresholds_with_32602(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "data.tar.gz"
            archive.write_bytes(b"payload")
            img = root / "sample.png"
            Image.new("RGB", (32, 32), (10, 20, 30)).save(img, format="PNG")
            _, r_list = _run_rpc_call(_colab_builder, "colab.sessions.list", {})
            self._assert_invalid_params(r_list, "queryTimeout")
            _, r_create_assign = _run_rpc_call(
                _colab_builder, "colab.sessions.create", {"session": "s1", "queryTimeout": 20.0}
            )
            self._assert_invalid_params(r_create_assign, "assignTimeout")
            _, r_create_query = _run_rpc_call(
                _colab_builder, "colab.sessions.create", {"session": "s1", "assignTimeout": 180.0}
            )
            self._assert_invalid_params(r_create_query, "queryTimeout")
            _, r_upload = _run_rpc_call(
                _colab_builder,
                "colab.upload_chunked",
                {
                    "session": "s1",
                    "localPath": str(archive),
                    "remoteTmpPath": "/content/data.tar.gz",
                    "partPrefix": "ds",
                },
            )
            self._assert_invalid_params(r_upload, "uploadPartBytes")
            base_batch: dict[str, object] = {
                "items": [{"id": "a", "imagePath": str(img)}],
                "modelSpecs": {"pixai_onnx": ["p/m.onnx", "https://example.test/m.onnx", None]},
            }
            _, r_vb_raw = _run_rpc_call(
                _colab_builder, "colab.vision_batch", {**base_batch, "generalThreshold": 0.35, "queryTimeout": 20.0}
            )
            self._assert_invalid_params(r_vb_raw, "rawThreshold")
            _, r_vb_gen = _run_rpc_call(
                _colab_builder, "colab.vision_batch", {**base_batch, "rawThreshold": 0.10, "queryTimeout": 20.0}
            )
            self._assert_invalid_params(r_vb_gen, "generalThreshold")
            _, r_lora_vram = _run_rpc_call(
                _colab_builder,
                "colab.lora.train_start",
                {
                    "session": "s1",
                    "projectName": "demo",
                    "baseModel": "base.safetensors",
                    "archivePath": "/content/ds.tar.gz",
                    "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                    "loraRoot": "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects",
                    "queryTimeout": 60.0,
                },
            )
            self._assert_invalid_params(r_lora_vram, "minFreeVramMib")
            _, r_lora_tail = _run_rpc_call(
                _colab_builder,
                "colab.lora.train_sync",
                {
                    "session": "s1",
                    "projectName": "demo",
                    "loraRoot": "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects",
                    "queryTimeout": 60.0,
                },
            )
            self._assert_invalid_params(r_lora_tail, "tailLines")

    def test_colab_channels_separate_console_output_progress_and_structured_logs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "dataset.tar.gz"
            archive.write_bytes(b"0123456789")

            def fake_exec(_name: str, _script: str, *, on_output: object = None, **_kwargs: object) -> tuple[int, str]:
                if callable(on_output):
                    on_output("step 10/100 loss=0.11")
                return 0, "step 10/100 loss=0.11\n"

            with mock.patch.object(runner, "exec_script", side_effect=fake_exec):
                exec_notifs, exec_resp = _run_rpc_call(
                    _colab_builder, "colab.exec", {"session": "s1", "script": "print('hi')", "stream": True}
                )
            self.assertEqual(cast("dict[str, object]", exec_resp["result"])["exitCode"], 0)
            self.assertEqual([n["method"] for n in exec_notifs], ["$/output"])
            self.assertEqual(exec_notifs[0]["params"], {"id": 7, "stream": "stdout", "line": "step 10/100 loss=0.11"})
            with mock.patch.object(remote_io.runner, "upload_file"):
                up_notifs, up_resp = _run_rpc_call(
                    _colab_builder,
                    "colab.upload_chunked",
                    {
                        "session": "s1",
                        "localPath": str(archive),
                        "remoteTmpPath": "/content/ds.tar.gz",
                        "partPrefix": "ds",
                        "uploadPartBytes": 5,
                        "existingParts": ["ds.part0000"],
                    },
                )
            self.assertEqual(
                up_resp["result"],
                {"partPaths": ["/content/ds.part0000", "/content/ds.part0001"], "usedSshFallback": False},
            )
            prog_frames = [n for n in up_notifs if n["method"] == "$/progress"]
            log_frames = [n for n in up_notifs if n["method"] == "$/log"]
            out_frames = [n for n in up_notifs if n["method"] == "$/output"]
            self.assertEqual(len(prog_frames), 2)
            self.assertEqual(cast("dict[str, object]", prog_frames[0]["params"])["phase"], "upload_chunk")
            self.assertEqual(cast("dict[str, object]", prog_frames[0]["params"])["id"], 7)
            self.assertEqual(len(log_frames), 1)
            log_params = cast("dict[str, object]", log_frames[0]["params"])
            self.assertEqual(log_params["id"], 7)
            self.assertEqual(log_params["traceId"], "contract-trace-7")
            self.assertEqual(log_params["name"], "colab.upload_chunked")
            self.assertIsInstance(log_params["fields"], dict)
            self.assertEqual(out_frames, [])


if __name__ == "__main__":
    unittest.main()

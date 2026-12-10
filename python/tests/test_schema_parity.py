"""Contract parity tests validating Python worker RPC shapes against Rust-exported JSON Schemas."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import cast

from workbench_worker.colab_worker import build_colab_server
from workbench_worker.cv_worker import build_cv_server
from workbench_worker.rpc import WorkerRpcError
from workbench_worker.vision_worker import build_vision_server

_SCHEMAS_DIR = Path(__file__).resolve().parent.parent / "workbench_worker" / "schemas"


def _load_defs(filename: str) -> dict[str, dict[str, object]]:
    raw = cast(dict[str, object], json.loads((_SCHEMAS_DIR / filename).read_text(encoding="utf-8")))
    defs = raw.get("$defs")
    assert isinstance(defs, dict), f"{filename} missing $defs"
    return {
        str(name): cast(dict[str, object], spec)
        for name, spec in cast(dict[object, object], defs).items()
        if isinstance(spec, dict)
    }


def _assert_matches_schema_object(
    tc: unittest.TestCase,
    payload: dict[str, object],
    schema_def: dict[str, object],
    label: str,
) -> None:
    props = cast(dict[str, object], schema_def.get("properties") or {})
    required = [str(x) for x in cast(list[object], schema_def.get("required") or [])]
    for req_key in required:
        tc.assertIn(req_key, payload, f"{label} missing required schema key '{req_key}'")
    unknown = set(payload.keys()) - set(props.keys())
    tc.assertEqual(unknown, set(), f"{label} emitted keys not declared in schema: {sorted(unknown)}")


class SchemaParityTests(unittest.TestCase):
    def test_exported_schemas_exist_and_cover_worker_methods(self) -> None:
        vision_defs = _load_defs("vision_rpc.schema.json")
        cv_defs = _load_defs("cv_rpc.schema.json")
        colab_defs = _load_defs("colab_rpc.schema.json")
        envelope_defs = _load_defs("rpc_envelope.schema.json")

        for name in (
            "VisionTagParams",
            "VisionTagResult",
            "VisionSubjectMaskParams",
            "VisionSubjectMaskResult",
            "VisionDetectWatermarksParams",
            "VisionDetectWatermarksResult",
            "VisionOklabParams",
            "VisionOklabResult",
            "VisionUnloadParams",
            "VisionUnloadResult",
        ):
            self.assertIn(name, vision_defs)

        self.assertIn("CvExtractCharacterColorsParams", cv_defs)
        self.assertIn("CvExtractCharacterColorsResult", cv_defs)

        for name in (
            "ColabAuthStatusResult",
            "ColabAuthStartResult",
            "ColabAuthCompleteParams",
            "ColabOkResult",
            "ColabSessionsListResult",
            "ColabSessionCreateParams",
            "ColabSessionCreateResult",
            "ColabSessionStopParams",
            "ColabSessionStopResult",
            "ColabUsageResult",
            "ColabDriveParams",
            "ColabDriveResult",
            "ColabExecParams",
            "ColabExecResult",
            "ColabUploadChunkedParams",
            "ColabUploadChunkedResult",
            "ColabKernelListParams",
            "ColabKernelListResult",
            "ColabKernelDeleteParams",
            "ColabKernelDeleteResult",
            "ColabKernelStartBgParams",
            "ColabKernelStartBgResult",
            "ColabVisionBatchParams",
            "ColabVisionBatchResult",
            "ColabClearSshParams",
            "ColabClearSshResult",
        ):
            self.assertIn(name, colab_defs)

        # Verify error payload emitted by WorkerRpcError matches RpcError / RpcErrorData schema.
        err_payload = WorkerRpcError("GPU busy", error_code="GPU_UNAVAILABLE", details={"gpu": "L4"}).to_payload()
        _assert_matches_schema_object(self, err_payload, envelope_defs["RpcError"], "WorkerRpcError")
        err_data = cast(dict[str, object], err_payload["data"])
        _assert_matches_schema_object(self, err_data, envelope_defs["RpcErrorData"], "WorkerRpcError.data")

    def test_worker_servers_register_expected_rpc_methods(self) -> None:
        vision_srv = build_vision_server()
        cv_srv = build_cv_server()
        colab_srv = build_colab_server()

        self.assertEqual(
            set(vision_srv.registered_methods()),
            {"vision.tag", "vision.subject_mask", "vision.detect_watermarks", "vision.oklab", "vision.unload"},
        )
        self.assertEqual(set(cv_srv.registered_methods()), {"cv.extract_character_colors"})
        self.assertEqual(
            set(colab_srv.registered_methods()),
            {
                "colab.auth.status",
                "colab.auth.start",
                "colab.auth.complete",
                "colab.auth.logout",
                "colab.sessions.list",
                "colab.sessions.create",
                "colab.sessions.stop",
                "colab.sessions.usage",
                "colab.drive.check",
                "colab.drive.mount",
                "colab.exec",
                "colab.upload_chunked",
                "colab.kernel.list",
                "colab.kernel.delete",
                "colab.kernel.start_bg",
                "colab.vision_batch",
                "colab.clear_ssh_sessions",
            },
        )


if __name__ == "__main__":
    unittest.main()

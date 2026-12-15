from __future__ import annotations

import io
import json
import re
import unittest
from pathlib import Path
from typing import cast

from workbench_worker.colab_worker import build_colab_server
from workbench_worker.cv_worker import build_cv_server
from workbench_worker.rpc import JsonDict, JsonRpcServer, RequestContext, WorkerRpcError
from workbench_worker.vision_worker import build_vision_server

_SCHEMAS_DIR = Path(__file__).resolve().parent.parent / "workbench_worker" / "schemas"


def _load_schema(filename: str) -> dict[str, object]:
    return cast("dict[str, object]", json.loads((_SCHEMAS_DIR / filename).read_text(encoding="utf-8")))


def _load_defs(filename: str) -> dict[str, dict[str, object]]:
    raw = _load_schema(filename)
    defs = raw.get("$defs")
    assert isinstance(defs, dict), f"{filename} missing $defs"
    return {
        str(name): cast("dict[str, object]", spec)
        for name, spec in cast("dict[object, object]", defs).items()
        if isinstance(spec, dict)
    }


def _assert_matches_schema_object(
    tc: unittest.TestCase, payload: dict[str, object], schema_def: dict[str, object], label: str
) -> None:
    props = cast("dict[str, object]", schema_def.get("properties") or {})
    required = [str(x) for x in cast("list[object]", schema_def.get("required") or [])]
    for req_key in required:
        tc.assertIn(req_key, payload, f"{label} missing required schema key '{req_key}'")
    if schema_def.get("additionalProperties") is False:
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
            "ColabEmptyParams",
            "ColabAuthStatusResult",
            "ColabAuthStartResult",
            "ColabAuthCompleteParams",
            "ColabOkResult",
            "ColabSessionsListParams",
            "ColabSessionsListResult",
            "ColabSessionCreateParams",
            "ColabSessionCreateResult",
            "ColabSessionStopParams",
            "ColabSessionStopResult",
            "ColabUsageParams",
            "ColabUsageResult",
            "ColabDriveParams",
            "ColabDriveResult",
            "ColabExecParams",
            "ColabExecResult",
            "ColabModelSpecDto",
            "ColabStageModelsParams",
            "ColabStageModelsResult",
            "ColabSyncShareUrlParams",
            "ColabLoraReadinessParams",
            "ColabLoraReadinessResult",
            "ColabLoraFetchModelsParams",
            "ColabLoraTrainStartParams",
            "ColabLoraTrainStartResult",
            "ColabLoraTrainSyncParams",
            "ColabLoraTrainSyncResult",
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
        err_payload = WorkerRpcError("GPU busy", error_code="GPU_UNAVAILABLE", details={"gpu": "L4"}).to_payload()
        _assert_matches_schema_object(self, err_payload, envelope_defs["RpcError"], "WorkerRpcError")
        err_data = cast("dict[str, object]", err_payload["data"])
        _assert_matches_schema_object(self, err_data, envelope_defs["RpcErrorData"], "WorkerRpcError.data")

    def test_worker_method_bijection_between_servers_and_schemas(self) -> None:
        pairs: tuple[tuple[str, JsonRpcServer], ...] = (
            ("vision_rpc.schema.json", build_vision_server()),
            ("cv_rpc.schema.json", build_cv_server()),
            ("colab_rpc.schema.json", build_colab_server()),
        )
        for schema_file, server in pairs:
            with self.subTest(schema=schema_file):
                raw = _load_schema(schema_file)
                defs = _load_defs(schema_file)
                x_methods = raw.get("x-methods")
                self.assertIsInstance(x_methods, dict, f"{schema_file} missing x-methods map")
                method_map = cast("dict[str, dict[str, object]]", x_methods)
                server_methods = set(server.registered_methods())
                schema_methods = set(method_map.keys())
                self.assertEqual(
                    server_methods,
                    schema_methods,
                    f"Method bijection mismatch for {schema_file}: "
                    f"missing_in_schema={sorted(server_methods - schema_methods)}, "
                    f"extra_in_schema={sorted(schema_methods - server_methods)}",
                )
                for method_name, binding in method_map.items():
                    for slot in ("params", "result"):
                        slot_val = binding.get(slot)
                        ref = (
                            str(cast("dict[str, object]", slot_val).get("$ref") or "")
                            if isinstance(slot_val, dict)
                            else str(slot_val or "")
                        )
                        self.assertTrue(
                            ref.startswith("#/$defs/"),
                            f"{schema_file} {method_name}.{slot} missing #/$defs/ reference: {ref!r}",
                        )
                        def_name = ref.removeprefix("#/$defs/")
                        self.assertIn(def_name, defs, f"{schema_file} {method_name}.{slot} unresolved $ref {def_name}")
                        self.assertEqual(defs[def_name].get("type"), "object")

    def test_four_channel_notifications_match_envelope_schema(self) -> None:
        envelope_defs = _load_defs("rpc_envelope.schema.json")
        for def_name in (
            "RpcRequest",
            "LogParams",
            "OutputParams",
            "ProgressParams",
            "PromptRequestParams",
            "PromptReplyParams",
            "CancelParams",
        ):
            self.assertIn(def_name, envelope_defs)
        req_payload: dict[str, object] = json.loads(
            '{"jsonrpc":"2.0","id":42,"method":"demo.echo","params":{"hello":"world"},"traceId":"trace-py-42"}'
        )
        _assert_matches_schema_object(self, req_payload, envelope_defs["RpcRequest"], "RpcRequest")
        out = io.BytesIO()
        stdin = io.BytesIO((json.dumps(req_payload) + "\n").encode("utf-8"))
        srv = JsonRpcServer(stdin=stdin, stdout=out)

        def _handler(params: JsonDict, ctx: RequestContext) -> JsonDict:
            ctx.log("info", "demo.start", {"step": 1})
            ctx.output("building runtime...", stream="stdout")
            ctx.progress("stage-1", 1, 2, "halfway", unit="steps")
            return {"traceId": ctx.trace_id, "echo": params.get("hello")}

        srv.register("demo.echo", _handler)
        srv.serve_forever(protect_stdio=False)
        frames = [cast("dict[str, object]", json.loads(line)) for line in out.getvalue().decode("utf-8").splitlines()]
        log_frame = next(f for f in frames if f.get("method") == "$/log")
        out_frame = next(f for f in frames if f.get("method") == "$/output")
        prog_frame = next(f for f in frames if f.get("method") == "$/progress")
        res_frame = next(f for f in frames if "result" in f)
        log_params = cast("dict[str, object]", log_frame["params"])
        out_params = cast("dict[str, object]", out_frame["params"])
        prog_params = cast("dict[str, object]", prog_frame["params"])
        _assert_matches_schema_object(self, log_params, envelope_defs["LogParams"], "LogParams")
        _assert_matches_schema_object(self, out_params, envelope_defs["OutputParams"], "OutputParams")
        _assert_matches_schema_object(self, prog_params, envelope_defs["ProgressParams"], "ProgressParams")
        self.assertEqual(
            (log_params.get("id"), log_params.get("traceId"), log_params.get("name")),
            (42, "trace-py-42", "demo.start"),
        )
        self.assertEqual(log_params.get("fields"), {"step": 1})
        self.assertEqual(out_params, {"id": 42, "stream": "stdout", "line": "building runtime..."})
        self.assertEqual((prog_params.get("id"), prog_params.get("phase")), (42, "stage-1"))
        self.assertEqual(cast("dict[str, object]", res_frame["result"]).get("traceId"), "trace-py-42")

    def test_go_colab_client_rpcs_are_registered_in_python_worker(self) -> None:
        colab_client_go = Path(__file__).resolve().parents[2] / "internal" / "adapter" / "colab" / "client.go"
        src = colab_client_go.read_text(encoding="utf-8")
        go_methods = set(re.findall(r'c\.call(?:Silent)?\([^,]+,\s*"(colab\.[a-z0-9_.]+)"', src))
        self.assertTrue(go_methods, "expected colab.* RPC calls in internal/adapter/colab/client.go")
        registered = set(build_colab_server().registered_methods())
        self.assertEqual(sorted(go_methods - registered), [], "Go colab client calls RPCs missing from Python worker")


if __name__ == "__main__":
    unittest.main()

"""End-to-end tests for AX live relay, access modes, redaction endpoints, and image access control."""

from __future__ import annotations

import asyncio
import json
import unittest
from collections.abc import Callable
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import override
from unittest.mock import patch
from uuid import uuid4

from aiohttp import ClientWebSocketResponse, WSMsgType, web
from aiohttp.test_utils import TestClient, TestServer

from prompt_ide._types import JsonObject
from prompt_ide.ax.hub import AxBridgeHub, AxRpcError
from prompt_ide.ax.redaction import REDACTED_IMAGE_TOKEN, REDACTED_TOKEN
from prompt_ide.ax.routes import register_ax_routes
from prompt_ide.library import repository as library_repo
from prompt_ide.storage import AtomicJsonStore
from tests.helpers import FakeAppServer, as_dict, as_list, sample_freeze, wait_until


class AxBridgeTest(unittest.IsolatedAsyncioTestCase):
    directory: TemporaryDirectory[str]
    root: Path
    output_dir: Path
    fake_server: FakeAppServer
    hub: AxBridgeHub
    client: TestClient[web.Request, web.Application]

    @override
    async def asyncSetUp(self) -> None:
        self.directory = TemporaryDirectory()
        self.root = Path(self.directory.name) / "prompt-ide"
        self.output_dir = Path(self.directory.name) / "output"
        self.output_dir.mkdir(parents=True)
        _ = (self.output_dir / "sample.png").write_bytes(b"\x89PNG\r\n\x1a\nFAKEPNG")
        _ = (self.output_dir / "secret.txt").write_text("not an image", encoding="utf-8")
        _ = (Path(self.directory.name) / "outside.png").write_bytes(b"OUTSIDE")

        self.root_patch = patch("prompt_ide.storage.data_root", return_value=self.root)
        _ = self.root_patch.start()
        self.folder_patch = patch("prompt_ide.ax.routes._folder_directory", return_value=self.output_dir)
        _ = self.folder_patch.start()

        self.fake_server = FakeAppServer()
        self.hub = register_ax_routes(self.fake_server, lambda: self.root)
        self.fake_server.app.add_routes(self.fake_server.routes)
        self.client = TestClient(TestServer(self.fake_server.app))
        await self.client.start_server()

    @override
    async def asyncTearDown(self) -> None:
        await self.client.close()
        self.folder_patch.stop()
        self.root_patch.stop()
        self.directory.cleanup()

    async def _wait_status(self, predicate: Callable[[JsonObject], bool]) -> JsonObject:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 2.0
        while True:
            resp = await self.client.get("/prompt-ide/ax/status")
            data = as_dict(as_dict(await resp.json())["data"])
            if predicate(data):
                return data
            if loop.time() >= deadline:
                raise AssertionError(f"Timed out waiting for AX status, last={data!r}")
            await asyncio.sleep(0.005)

    async def _answer_next_rpc(
        self,
        ws: ClientWebSocketResponse,
        expected_method: str,
        response_data: object,
    ) -> JsonObject:
        msg = await asyncio.wait_for(ws.receive(), timeout=2.0)
        self.assertEqual(msg.type, WSMsgType.TEXT)
        payload = as_dict(json.loads(msg.data))
        self.assertEqual(payload["type"], "rpc")
        self.assertEqual(payload["method"], expected_method)
        await ws.send_json({"type": "rpc-result", "requestId": payload["requestId"], "ok": True, "data": response_data})
        return payload

    async def test_off_mode_blocks_ax_and_status_lists_all_endpoints(self) -> None:
        resp = await self.client.get("/prompt-ide/ax/status")
        self.assertEqual(resp.status, 200)
        data = as_dict(as_dict(await resp.json())["data"])
        self.assertEqual(data["accessMode"], "off")
        self.assertFalse(data["imageAccess"])
        endpoints = as_dict(data["endpoints"])
        self.assertIn("selectGroup", endpoints)
        self.assertIn("importYaml", endpoints)

        for path in ("/prompt-ide/ax/works", "/prompt-ide/ax/runs", "/prompt-ide/ax/state", "/prompt-ide/ax/image?filename=sample.png"):
            blocked = await self.client.get(path)
            self.assertEqual(blocked.status, 403)
            self.assertEqual(as_dict(as_dict(await blocked.json())["error"])["code"], "AX_DISABLED")

    async def test_corrupt_policy_file_logs_warning_and_recovers(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        _ = (self.root / "ax-policy.json").write_text("{corrupt", encoding="utf-8")
        with self.assertLogs("prompt_ide.ax.policy", level="WARNING") as captured:
            resp = await self.client.get("/prompt-ide/ax/status")
        self.assertEqual(resp.status, 200)
        self.assertTrue(any("Ignoring unreadable AX policy" in line for line in captured.output))
        data = as_dict(as_dict(await resp.json())["data"])
        self.assertEqual(as_dict(data["redaction"])["patternCount"], 0)

    async def test_restricted_redaction_for_works_runs_and_images(self) -> None:
        work_id = str(uuid4())
        freeze = sample_freeze(work_id, redacted_item=True, trigger_raw="si_endfield")
        _ = await library_repo.save("work", work_id, {"freeze": freeze}, None, True)

        run_id = str(uuid4())
        run_record: JsonObject = {
            "submissionId": run_id,
            "createdAt": "2026-12-01T12:01:00+00:00",
            "workflowId": "wf-1",
            "state": "succeeded",
            "promptId": str(uuid4()),
            "outputs": [{"nodeExecutionId": "75", "filename": "sample.png", "subfolder": "", "type": "output"}],
            "documents": [{"nodeExecutionId": "97", "freeze": freeze}],
            "submittedPrompt": {
                "97": {"class_type": "PromptIDE", "inputs": {"positive": freeze["positive"], "negative": freeze["negative"]}},
                "8": {"class_type": "LoadImage", "inputs": {"image": "private_pose.png"}},
                "9": {"class_type": "LoadImageOutput", "inputs": {"image": "ref_secret.webp"}},
            },
            "workflow": {
                "id": "wf-1",
                "nodes": [
                    {"id": 97, "type": "PromptIDE", "widgets_values": [freeze["positive"], freeze["negative"]]},
                    {"id": 8, "type": "LoadImage", "widgets_values": ["private_pose.png"], "properties": {"image": "prop_private.png"}},
                    {"id": 9, "type": "LoadImageOutput", "widgets_values": ["ref_secret.webp", 1.0]},
                ],
                "extra": {"prompt_ide": {"run": {"submissionId": run_id}}},
            },
        }
        _ = await AtomicJsonStore("runs").put(run_id, run_record, expected_revision=None, create=True)

        async with self.client.ws_connect("/prompt-ide/ax/ws") as ws:
            welcome = as_dict(await ws.receive_json())
            self.assertEqual(welcome["type"], "welcome")
            await ws.send_json({"type": "hello", "sessionId": "tab-1", "accessMode": "restricted"})
            await ws.send_json({
                "type": "set-policy",
                "sessionId": "tab-1",
                "accessMode": "restricted",
                "patterns": ["secret_neg"],
                "redactModelTriggers": True,
            })
            status_data = await self._wait_status(
                lambda d: d.get("accessMode") == "restricted" and as_dict(d["redaction"]).get("patternCount") == 1
            )
            self.assertFalse(status_data["imageAccess"])
            self.assertNotIn("patterns", as_dict(status_data["redaction"]))
            policy_file = json.loads((self.root / "ax-policy.json").read_text(encoding="utf-8"))
            self.assertEqual(policy_file, {"autoRedactPatterns": ["secret_neg"], "redactModelTriggers": True})

            img_denied = await self.client.get("/prompt-ide/ax/image?filename=sample.png")
            self.assertEqual(img_denied.status, 403)
            self.assertEqual(as_dict(as_dict(await img_denied.json())["error"])["code"], "IMAGE_ACCESS_DENIED")

            work_data = as_dict(as_dict(await (await self.client.get(f"/prompt-ide/ax/works/{work_id}")).json())["data"])
            work_freeze = as_dict(work_data["freeze"])
            self.assertNotIn("si_endfield", str(work_freeze["positive"]))
            self.assertNotIn("secret_neg", str(work_freeze["negative"]))

            runs_json = as_dict(await (await self.client.get("/prompt-ide/ax/runs")).json())
            self.assertEqual(
                as_list(as_dict(as_list(as_dict(runs_json["data"])["items"])[0])["outputs"])[0],
                {"nodeExecutionId": "75", "redacted": True, "kind": "image"},
            )

            detail = as_dict(as_dict(await (await self.client.get(f"/prompt-ide/ax/runs/{run_id}")).json())["data"])
            detail_dump = json.dumps(detail, ensure_ascii=False)
            self.assertNotIn("si_endfield", detail_dump)
            self.assertNotIn("secret_neg", detail_dump)
            self.assertNotIn("prop_private.png", detail_dump)

    async def test_rpc_relay_endpoints_and_select_group_error_status(self) -> None:
        async with self.client.ws_connect("/prompt-ide/ax/ws") as ws:
            _ = await ws.receive_json()
            await ws.send_json({"type": "hello", "sessionId": "tab-rpc", "accessMode": "restricted"})
            _ = await self._wait_status(lambda d: d.get("connectedSessions") == 1)

            redact_attempt = await self.client.post(
                "/prompt-ide/ax/command",
                json={"command": {"type": "set-redacted", "target": {"kind": "block", "instanceId": "b1"}, "redacted": False}},
            )
            self.assertEqual(redact_attempt.status, 403)

            for path, rpc_method, body in (
                ("/prompt-ide/ax/command", "dispatch", {"command": {"type": "move-group", "target": {"instanceId": "b", "groupId": "g2"}, "afterGroupId": None}}),
                ("/prompt-ide/ax/undo", "undo", None),
                ("/prompt-ide/ax/redo", "redo", None),
                ("/prompt-ide/ax/save", "save", None),
                ("/prompt-ide/ax/import-yaml", "importYaml", {"yaml": "title: Demo\ngroups: []\n", "mode": "new"}),
            ):
                task = asyncio.create_task(self.client.post(path, json=body) if body is not None else self.client.post(path))
                _ = await self._answer_next_rpc(ws, rpc_method, {"ok": True})
                resp = await task
                self.assertEqual(resp.status, 200)

            yaml_task = asyncio.create_task(self.client.get("/prompt-ide/ax/yaml"))
            _ = await self._answer_next_rpc(ws, "exportYaml", {"yaml": "title: Demo\n"})
            yaml_resp = await yaml_task
            self.assertEqual(yaml_resp.status, 200)

            fail_group_task = asyncio.create_task(
                self.client.post("/prompt-ide/ax/select-group", json={"groupId": "missing", "polarity": "positive"})
            )
            _ = await self._answer_next_rpc(ws, "selectGroup", {"ok": False})
            fail_group_resp = await fail_group_task
            self.assertEqual(fail_group_resp.status, 404)
            self.assertEqual(as_dict(as_dict(await fail_group_resp.json())["error"])["code"], "TARGET_MISSING")

    async def test_full_access_cache_clear_and_disconnect_downgrade(self) -> None:
        async with self.client.ws_connect("/prompt-ide/ax/ws") as ws:
            _ = await ws.receive_json()
            await ws.send_json({"type": "hello", "sessionId": "tab-fa", "accessMode": "full-access"})
            _ = await self._wait_status(lambda d: d.get("imageAccess") is True)

            img_ok = await self.client.get("/prompt-ide/ax/image?type=output&filename=sample.png")
            self.assertEqual(img_ok.status, 200)
            self.assertEqual(await img_ok.read(), b"\x89PNG\r\n\x1a\nFAKEPNG")
            self.assertEqual((await self.client.get("/prompt-ide/ax/image?type=output&filename=../outside.png")).status, 400)
            self.assertEqual((await self.client.get("/prompt-ide/ax/image?type=output&filename=secret.txt")).status, 400)

            await ws.send_json({"type": "state-update", "sessionId": "tab-fa", "state": {"positive": "raw_secret"}})
            await wait_until(lambda: self.hub.cached_state("tab-fa") is not None)

            await ws.send_json({"type": "set-policy", "sessionId": "tab-fa", "accessMode": "restricted"})
            await wait_until(lambda: self.hub.cached_state("tab-fa") is None)
            with patch.object(self.hub, "rpc", side_effect=AxRpcError("RPC_TIMEOUT", "timeout", 504)):
                self.assertEqual((await self.client.get("/prompt-ide/ax/state")).status, 504)

            await ws.send_json({"type": "set-policy", "sessionId": "tab-fa", "accessMode": "full-access"})
            _ = await self._wait_status(lambda d: d.get("accessMode") == "full-access")

        after = await self._wait_status(lambda d: d.get("accessMode") == "restricted")
        self.assertFalse(after["imageAccess"])
        self.assertEqual((await self.client.get("/prompt-ide/ax/image?filename=sample.png")).status, 403)

    async def test_restricted_redacts_command_save_and_import_yaml_replies_and_full_access_preserves(self) -> None:
        freeze = sample_freeze(str(uuid4()), redacted_item=True, trigger_raw="si_endfield")
        async with self.client.ws_connect("/prompt-ide/ax/ws") as ws:
            _ = await ws.receive_json()
            await ws.send_json({"type": "hello", "sessionId": "tab-redact-rpc", "accessMode": "restricted"})
            await ws.send_json({
                "type": "set-policy",
                "sessionId": "tab-redact-rpc",
                "accessMode": "restricted",
                "patterns": ["secret_neg"],
                "redactModelTriggers": False,
            })
            _ = await self._wait_status(lambda d: as_dict(d["redaction"]).get("patternCount") == 1)

            cmd_task = asyncio.create_task(self.client.post(
                "/prompt-ide/ax/command",
                json={"command": {"type": "move-group", "target": {"instanceId": "b1", "groupId": "g1"}, "afterGroupId": None}},
            ))
            _ = await self._answer_next_rpc(ws, "dispatch", {"ok": True, "change": {"changed": True, "document": freeze["document"]}})
            cmd_body = await (await cmd_task).text()
            self.assertNotIn("si_endfield", cmd_body)
            self.assertNotIn("secret_neg", cmd_body)
            self.assertNotIn("private_ref.png", cmd_body)
            self.assertIn(REDACTED_TOKEN, cmd_body)
            self.assertIn(REDACTED_IMAGE_TOKEN, cmd_body)

            save_task = asyncio.create_task(self.client.post("/prompt-ide/ax/save"))
            _ = await self._answer_next_rpc(ws, "save", {"ok": True, "data": {"revision": "rev-1", "updatedAt": "2026-12-01T12:00:00Z", "freeze": freeze}})
            save_body = await (await save_task).text()
            self.assertNotIn("si_endfield", save_body)
            self.assertNotIn("secret_neg", save_body)
            self.assertNotIn("private_ref.png", save_body)

            mismatch_task = asyncio.create_task(self.client.post("/prompt-ide/ax/save"))
            _ = await self._answer_next_rpc(
                ws,
                "save",
                {
                    "ok": False,
                    "error": {
                        "code": "REVISION_MISMATCH",
                        "message": "conflict",
                        "retryable": False,
                        "details": {"current": {"revision": "rev-2", "freeze": freeze}},
                    },
                },
            )
            mismatch_resp = await mismatch_task
            self.assertEqual(mismatch_resp.status, 409)
            mismatch_body = await mismatch_resp.text()
            self.assertNotIn("si_endfield", mismatch_body)
            self.assertNotIn("secret_neg", mismatch_body)
            self.assertNotIn("private_ref.png", mismatch_body)

            import_task = asyncio.create_task(self.client.post("/prompt-ide/ax/import-yaml", json={"yaml": "title: x\n", "mode": "replace"}))
            _ = await self._answer_next_rpc(ws, "importYaml", {"ok": True, "change": {"changed": True, "document": freeze["document"]}})
            import_body = await (await import_task).text()
            self.assertNotIn("si_endfield", import_body)
            self.assertNotIn("secret_neg", import_body)
            self.assertNotIn("private_ref.png", import_body)

            await ws.send_json({"type": "set-policy", "sessionId": "tab-redact-rpc", "accessMode": "full-access"})
            _ = await self._wait_status(lambda d: d.get("accessMode") == "full-access")
            full_task = asyncio.create_task(
                self.client.post(
                    "/prompt-ide/ax/command",
                    json={"command": {"type": "move-group", "target": {"instanceId": "b1", "groupId": "g1"}, "afterGroupId": None}},
                )
            )
            _ = await self._answer_next_rpc(ws, "dispatch", {"ok": True, "change": {"changed": True, "document": freeze["document"]}})
            full_body = await (await full_task).text()
            self.assertIn("si_endfield", full_body)
            self.assertIn("private_ref.png", full_body)

    async def test_tag_library_nsfw_always_redacted_even_in_full_access(self) -> None:
        origin = self.root / "integrations" / "semantic" / "data" / "origin_database"
        origin.mkdir(parents=True, exist_ok=True)
        _ = (origin / "tags_enhanced.csv").write_text(
            "name,cn_name,wiki,post_count,category,nsfw\n"
            "nude,裸体,wiki,700000,0,1\n"
            "pussy,阴部,wiki,500000,0,1\n"
            "glasses,眼镜,wiki,500000,0,0\n",
            encoding="gb18030",
        )

        work_id = str(uuid4())
        freeze = sample_freeze(work_id, redacted_item=True, trigger_raw="si_endfield")
        doc = as_dict(freeze["document"])
        first_group = as_dict(as_list(as_dict(as_dict(as_list(doc["blocks"])[0])["content"])["groups"])[0])
        pos_items = as_list(as_dict(as_list(as_dict(as_dict(first_group["lanes"])["positive"])["runs"])[0])["items"])
        pos_items.extend([
            {"id": str(uuid4()), "before": None, "raw": "pussylips", "enabled": True, "locked": False, "interpretation": {"kind": "opaque"}, "origin": {"kind": "manual"}, "categories": []},
            {"id": str(uuid4()), "before": None, "raw": "glasses", "enabled": True, "locked": False, "interpretation": {"kind": "tag", "canonical": "glasses"}, "origin": {"kind": "manual"}, "categories": []},
        ])
        as_dict(as_list(as_dict(as_dict(first_group["lanes"])["negative"])["runs"])[0])["raw"] = "nude, worst quality"
        _ = await library_repo.save("work", work_id, {"freeze": freeze}, None, True)

        async with self.client.ws_connect("/prompt-ide/ax/ws") as ws:
            welcome = as_dict(await ws.receive_json())
            catalog = as_dict(welcome["nsfwCatalog"])
            self.assertTrue(catalog["loaded"])
            self.assertGreaterEqual(int(str(catalog["tagCount"])), 2)
            self.assertIn("substring", catalog)
            self.assertIn("boundary", catalog)

            await ws.send_json({"type": "hello", "sessionId": "tab-nsfw-fa", "accessMode": "full-access"})
            status_data = await self._wait_status(lambda d: d.get("accessMode") == "full-access")
            redaction = as_dict(status_data["redaction"])
            self.assertTrue(redaction["alwaysRedactNsfw"])
            self.assertTrue(as_dict(redaction["nsfwCatalog"])["loaded"])
            self.assertNotIn("substring", redaction)
            self.assertNotIn("boundary", redaction)

            work_body = await (await self.client.get(f"/prompt-ide/ax/works/{work_id}")).text()
            self.assertIn("si_endfield", work_body)
            self.assertIn("private_ref.png", work_body)
            self.assertIn("glasses", work_body)
            self.assertNotIn("pussylips", work_body)
            self.assertNotIn("nude", work_body)
            self.assertIn(REDACTED_TOKEN, work_body)

            cmd_task = asyncio.create_task(self.client.post(
                "/prompt-ide/ax/command",
                json={"command": {"type": "move-group", "target": {"instanceId": "b1", "groupId": "g1"}, "afterGroupId": None}},
            ))
            _ = await self._answer_next_rpc(ws, "dispatch", {"ok": True, "change": {"changed": True, "document": freeze["document"]}})
            cmd_body = await (await cmd_task).text()
            self.assertIn("si_endfield", cmd_body)
            self.assertIn("glasses", cmd_body)
            self.assertNotIn("pussylips", cmd_body)
            self.assertNotIn("nude", cmd_body)

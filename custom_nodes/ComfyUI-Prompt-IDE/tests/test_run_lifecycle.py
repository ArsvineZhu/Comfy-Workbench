from __future__ import annotations

import unittest
from collections.abc import Mapping
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import override
from unittest.mock import patch
from uuid import uuid4

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from prompt_ide._types import JsonObject, PromptNodeMap, QueueTuple, is_json_dict, is_object_list
from prompt_ide.history.hooks import on_prompt
from prompt_ide.history.reconcile import RunReconciler
from prompt_ide.history.repository import prepare_run, read_run, record_submission
from prompt_ide.history.routes import register_history_routes
from prompt_ide.storage import StorageError
from tests.helpers import as_dict, as_list, as_str


class _FakeQueue:
    def __init__(self, history: Mapping[str, Mapping[str, object]]) -> None:
        self._history = history

    def get_current_queue_volatile(self) -> tuple[list[QueueTuple], list[QueueTuple]]:
        return [], []

    def get_history(self) -> Mapping[str, Mapping[str, object]]:
        return self._history


class _FakeHistoryServer:
    def __init__(self, queue: _FakeQueue) -> None:
        self.app = web.Application()
        self.routes = web.RouteTableDef()
        self.prompt_queue = queue


class HistoryLifecycleTest(unittest.IsolatedAsyncioTestCase):
    directory: TemporaryDirectory[str]
    submission_id: str
    created_at: str
    association: JsonObject
    workflow: JsonObject
    prompt: PromptNodeMap
    prepared: JsonObject

    @override
    def setUp(self) -> None:
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = patch("prompt_ide.storage.data_root", return_value=Path(self.directory.name))
        _ = root.start()
        self.addCleanup(root.stop)
        self.submission_id = str(uuid4())
        self.created_at = "2026-11-28T14:35:00+00:00"
        self.association = {
            "submissionId": self.submission_id,
            "createdAt": self.created_at,
            "documents": [],
        }
        self.workflow = {"id": str(uuid4()), "nodes": [], "extra": {"prompt_ide": {"run": self.association}}}
        self.prompt = {"1": {"class_type": "SaveImage", "inputs": {"filename_prefix": "native"}}}
        self.prepared = {
            "createdAt": self.created_at,
            "workflowId": self.workflow["id"],
            "documents": [],
            "workflow": self.workflow,
            "submittedPrompt": self.prompt,
        }

    async def test_disconnect_then_completed_cached_output(self) -> None:
        _ = await prepare_run(self.submission_id, self.prepared)
        _ = await record_submission(
            self.submission_id,
            {"kind": "unknown", "error": {"code": "NETWORK", "message": "Connection lost"}},
        )
        job = str(uuid4())
        prompt_tuple: QueueTuple = (1, job, self.prompt, {"extra_pnginfo": {"prompt_ide": self.association}}, ["1"])
        history: dict[str, JsonObject] = {
            job: {
                "prompt": prompt_tuple,
                "outputs": {"1": {"images": [{"filename": "first.png", "subfolder": "week", "type": "output"}]}},
                "status": {"status_str": "success", "messages": [["execution_cached", {"nodes": ["1"]}]]},
            }
        }
        queue = _FakeQueue(history)
        _ = await RunReconciler(_FakeHistoryServer(queue)).reconcile()
        success = await read_run(self.submission_id)
        self.assertEqual(success["state"], "succeeded")
        self.assertEqual(success["actualPrompt"], self.prompt)
        outputs = success["outputs"]
        if not is_object_list(outputs) or not is_json_dict(outputs[0]):
            self.fail("Expected reconciled image output list")
        self.assertEqual(outputs[0]["filename"], "first.png")
        self.assertTrue(outputs[0]["cached"])
        late = await record_submission(self.submission_id, {"kind": "accepted", "promptId": job})
        self.assertEqual(late["revision"], success["revision"])

    async def test_repeated_prepare_preserves_one_run(self) -> None:
        first, created = await prepare_run(self.submission_id, self.prepared)
        self.assertTrue(created)
        second, created = await prepare_run(self.submission_id, self.prepared)
        self.assertFalse(created)
        self.assertEqual(first["revision"], second["revision"])
        with self.assertRaises(StorageError) as conflict:
            empty_prompt: JsonObject = {}
            _ = await prepare_run(self.submission_id, self.prepared | {"submittedPrompt": empty_prompt})
        self.assertEqual(conflict.exception.code, "RUN_ID_CONFLICT")

    async def test_prepare_run_accepts_scrubbed_workflow_without_inline_documents(self) -> None:
        workflow_no_docs: JsonObject = {
            "id": self.workflow["id"],
            "nodes": [],
            "extra": {"prompt_ide": {"run": {"submissionId": self.submission_id, "createdAt": self.created_at}}},
        }
        record, created = await prepare_run(self.submission_id, self.prepared | {"workflow": workflow_no_docs})
        self.assertTrue(created)
        self.assertEqual(record["documents"], [])
        saved_wf = record["workflow"]
        if not is_json_dict(saved_wf):
            self.fail("Expected dict workflow in prepared run")
        extra = saved_wf.get("extra")
        ext = extra.get("prompt_ide") if is_json_dict(extra) else None
        run_meta = ext.get("run") if is_json_dict(ext) else None
        if not is_json_dict(run_meta):
            self.fail("Expected prompt_ide.run metadata")
        self.assertNotIn("documents", run_meta)

    def test_on_prompt_scrubs_extra_pnginfo_and_retains_execution_inputs(self) -> None:
        workflow_payload: JsonObject = {
            "id": str(uuid4()),
            "nodes": [
                {
                    "id": 10,
                    "type": "PromptIDE",
                    "widgets_values": ["secret pos", "secret neg", '{"freezeId":"x"}'],
                    "widgets_values_named": {"positive": "secret pos", "negative": "secret neg"},
                }
            ],
            "definitions": {
                "subgraphs": [
                    {
                        "id": "sg-1",
                        "nodes": [
                            {
                                "id": 20,
                                "type": "PromptIDE",
                                "widgets_values": ["nested pos", "nested neg"],
                            }
                        ],
                    }
                ]
            },
            "extra": {
                "prompt_ide": {
                    "run": {
                        "submissionId": self.submission_id,
                        "createdAt": self.created_at,
                        "documents": [{"nodeExecutionId": "10"}],
                    }
                }
            },
        }
        request: JsonObject = {
            "prompt": {
                "10": {"class_type": "PromptIDE", "inputs": {"positive": "secret pos", "negative": "secret neg"}}
            },
            "extra_data": {"extra_pnginfo": {"workflow": workflow_payload}},
        }

        _ = on_prompt(request)

        extra_data = request["extra_data"]
        if not is_json_dict(extra_data):
            self.fail("Expected dict extra_data")
        png = extra_data["extra_pnginfo"]
        if not is_json_dict(png):
            self.fail("Expected dict extra_pnginfo")
        self.assertEqual(png.get("prompt_ide"), {"submissionId": self.submission_id, "createdAt": self.created_at})

        wf = png["workflow"]
        if not is_json_dict(wf):
            self.fail("Expected dict workflow")
        extra = wf["extra"]
        ext = extra.get("prompt_ide") if is_json_dict(extra) else None
        run_meta = ext.get("run") if is_json_dict(ext) else None
        if not is_json_dict(run_meta):
            self.fail("Expected prompt_ide.run")
        self.assertNotIn("documents", run_meta)

        nodes = wf["nodes"]
        if not is_object_list(nodes) or not is_json_dict(nodes[0]):
            self.fail("Expected root PromptIDE node")
        self.assertEqual(nodes[0]["widgets_values"], ["", ""])
        self.assertEqual(nodes[0]["widgets_values_named"], {"positive": "", "negative": ""})

        defs = wf["definitions"]
        sgs = defs.get("subgraphs") if is_json_dict(defs) else None
        sg_nodes = sgs[0].get("nodes") if is_object_list(sgs) and is_json_dict(sgs[0]) else None
        if not is_object_list(sg_nodes) or not is_json_dict(sg_nodes[0]):
            self.fail("Expected nested PromptIDE node")
        self.assertEqual(sg_nodes[0]["widgets_values"], ["", ""])

        exec_prompt = request["prompt"]
        if not is_json_dict(exec_prompt) or not is_json_dict(exec_prompt["10"]):
            self.fail("Expected PromptIDE execution node")
        self.assertEqual(exec_prompt["10"]["inputs"], {"positive": "secret pos", "negative": "secret neg"})

    async def test_history_routes_prepare_submit_paginate_and_detail(self) -> None:
        server = _FakeHistoryServer(_FakeQueue({}))
        register_history_routes(server)
        server.app.add_routes(server.routes)
        client = TestClient(TestServer(server.app))
        await client.start_server()
        self.addAsyncCleanup(client.close)

        put_resp = await client.put(f"/prompt-ide/runs/{self.submission_id}", json=self.prepared)
        self.assertEqual(put_resp.status, 201)
        repeat_resp = await client.put(f"/prompt-ide/runs/{self.submission_id}", json=self.prepared)
        self.assertEqual(repeat_resp.status, 200)
        conflict_resp = await client.put(
            f"/prompt-ide/runs/{self.submission_id}",
            json={**self.prepared, "submittedPrompt": {}},
        )
        self.assertEqual(conflict_resp.status, 409)

        job_id = str(uuid4())
        sub_resp = await client.post(
            f"/prompt-ide/runs/{self.submission_id}/submission",
            json={"kind": "accepted", "promptId": job_id},
        )
        self.assertEqual(sub_resp.status, 200)

        second_id = str(uuid4())
        second_created = "2026-11-28T14:36:00+00:00"
        second_wf: JsonObject = {
            "id": str(uuid4()),
            "nodes": [],
            "extra": {"prompt_ide": {"run": {"submissionId": second_id, "createdAt": second_created}}},
        }
        _ = await client.put(
            f"/prompt-ide/runs/{second_id}",
            json={**self.prepared, "createdAt": second_created, "workflowId": second_wf["id"], "workflow": second_wf},
        )

        page1 = as_dict(as_dict(await (await client.get("/prompt-ide/runs?limit=1")).json())["data"])
        page1_items = as_list(page1["items"])
        self.assertEqual(len(page1_items), 1)
        self.assertEqual(as_str(as_dict(page1_items[0])["submissionId"]), second_id)
        cursor = as_str(page1["nextCursor"])

        page2 = as_dict(as_dict(await (await client.get(f"/prompt-ide/runs?limit=1&cursor={cursor}")).json())["data"])
        page2_items = as_list(page2["items"])
        self.assertEqual(len(page2_items), 1)
        self.assertEqual(as_str(as_dict(page2_items[0])["submissionId"]), self.submission_id)
        self.assertIsNone(page2["nextCursor"])

        bad_cursor = await client.get("/prompt-ide/runs?cursor=not-valid-base64!")
        self.assertEqual(bad_cursor.status, 400)
        bad_limit = await client.get("/prompt-ide/runs?limit=0")
        self.assertEqual(bad_limit.status, 400)

        detail = await client.get(f"/prompt-ide/runs/{self.submission_id}")
        self.assertEqual(detail.status, 200)
        self.assertEqual(as_str(as_dict(as_dict(await detail.json())["data"])["submissionId"]), self.submission_id)

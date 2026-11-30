from __future__ import annotations

import unittest
from collections.abc import Mapping
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import override
from unittest.mock import patch
from uuid import uuid4

from aiohttp import web

from prompt_ide._types import JsonObject, PromptNodeMap, QueueTuple, is_json_dict, is_object_list
from prompt_ide.history.reconcile import RunReconciler
from prompt_ide.history.repository import prepare_run, read_run, record_submission
from prompt_ide.storage import StorageError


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

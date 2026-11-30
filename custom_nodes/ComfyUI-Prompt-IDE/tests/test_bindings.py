"""Externalized workflow-node binding endpoint tests against real temporary JSON files."""

from __future__ import annotations

import tempfile
from pathlib import Path
from typing import override
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from uuid import uuid4

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from prompt_ide._types import JsonObject, is_json_dict
from prompt_ide.library.bindings import binding_uuid
from prompt_ide.library.routes import register_library_routes


class _LibraryServer:
    def __init__(self, routes: web.RouteTableDef) -> None:
        self.routes = routes


def _as_dict(value: object) -> JsonObject:
    if not is_json_dict(value):
        raise AssertionError(f"Expected JSON object, got {value!r}")
    return value


def _freeze(document_id: str, freeze_id: str) -> JsonObject:
    return {
        "freezeId": freeze_id,
        "createdAt": "2026-11-30T00:00:00+00:00",
        "document": {
            "kind": "prompt-ide.document",
            "id": document_id,
            "title": "Binding Test",
            "blockSeparator": {"positive": "\n", "negative": "\n"},
            "blocks": [],
            "references": [],
        },
        "positive": "",
        "negative": "",
        "sourceMap": {"positive": [], "negative": []},
    }


class BindingsTest(IsolatedAsyncioTestCase):
    scratch: tempfile.TemporaryDirectory[str]
    root: Path
    client: TestClient[web.Request, web.Application]

    @override
    async def asyncSetUp(self) -> None:
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        override_patch = patch("prompt_ide.storage.data_root", return_value=self.root)
        _ = override_patch.start()
        self.addCleanup(override_patch.stop)
        routes = web.RouteTableDef()
        register_library_routes(_LibraryServer(routes))
        app = web.Application()
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    def test_binding_uuid_is_deterministic_and_distinct(self) -> None:
        first = binding_uuid("wf-a", "97")
        second = binding_uuid("wf-a", "97")
        other_node = binding_uuid("wf-a", "98")
        other_wf = binding_uuid("wf-b", "97")
        self.assertEqual(first, second)
        self.assertNotEqual(first, other_node)
        self.assertNotEqual(first, other_wf)

    async def test_binding_crud_and_validation(self) -> None:
        workflow_id = str(uuid4())
        node_locator_id = "97"
        query = {"workflowId": workflow_id, "nodeLocatorId": node_locator_id}

        missing = await self.client.get("/prompt-ide/bindings", params=query)
        self.assertEqual(missing.status, 404)

        work_id = str(uuid4())
        work_rev = str(uuid4())
        freeze = _freeze(work_id, str(uuid4()))
        saved_resp = await self.client.put(
            "/prompt-ide/bindings",
            json={
                "workflowId": workflow_id,
                "nodeLocatorId": node_locator_id,
                "freeze": freeze,
                "savedWorkId": work_id,
                "savedRevision": work_rev,
            },
        )
        self.assertEqual(saved_resp.status, 200)
        saved_payload = _as_dict(await saved_resp.json())
        saved_data = _as_dict(saved_payload["data"])
        self.assertEqual(saved_data["workflowId"], workflow_id)
        self.assertEqual(saved_data["nodeLocatorId"], node_locator_id)
        self.assertEqual(saved_data["freeze"], freeze)
        self.assertEqual(saved_data["savedWorkId"], work_id)
        self.assertEqual(saved_data["savedRevision"], work_rev)

        fetched_resp = await self.client.get("/prompt-ide/bindings", params=query)
        self.assertEqual(fetched_resp.status, 200)
        fetched_data = _as_dict(_as_dict(await fetched_resp.json())["data"])
        self.assertEqual(fetched_data["freeze"], freeze)
        self.assertEqual(fetched_resp.headers["ETag"], saved_resp.headers["ETag"])

        bad_resp = await self.client.put(
            "/prompt-ide/bindings",
            json={
                "workflowId": workflow_id,
                "nodeLocatorId": node_locator_id,
                "freeze": {"invalid": True},
            },
        )
        self.assertEqual(bad_resp.status, 422)

        deleted_resp = await self.client.delete("/prompt-ide/bindings", params=query)
        self.assertEqual(deleted_resp.status, 200)
        deleted_data = _as_dict(_as_dict(await deleted_resp.json())["data"])
        self.assertIs(deleted_data["deleted"], True)

        after_delete = await self.client.get("/prompt-ide/bindings", params=query)
        self.assertEqual(after_delete.status, 404)

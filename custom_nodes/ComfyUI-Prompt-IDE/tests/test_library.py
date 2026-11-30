"""Library and conditional request behavior against real temporary JSON files."""

from __future__ import annotations

import tempfile
from pathlib import Path
from typing import override
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from uuid import uuid4

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from prompt_ide._types import JsonObject, is_json_dict, is_object_list
from prompt_ide.library.routes import register_library_routes
from prompt_ide.storage import AtomicJsonStore, StorageError


class _LibraryServer:
    def __init__(self, routes: web.RouteTableDef) -> None:
        self.routes = routes


def _as_dict(value: object) -> JsonObject:
    if not is_json_dict(value):
        raise AssertionError(f"Expected JSON object, got {value!r}")
    return value


def _as_list(value: object) -> list[object]:
    if not is_object_list(value):
        raise AssertionError(f"Expected JSON array, got {value!r}")
    return value


def _as_str(value: object) -> str:
    if not isinstance(value, str):
        raise AssertionError(f"Expected str, got {value!r}")
    return value


class LibraryTest(IsolatedAsyncioTestCase):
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

    @staticmethod
    def example(object_id: str) -> JsonObject:
        asset_body: JsonObject = {
            "kind": "prompt-ide.asset",
            "id": object_id,
            "title": "角色",
            "description": "x\r\ny\rc\n",
            "tags": [],
            "references": [],
            "content": {"groupSeparator": {"positive": "\n", "negative": "\n"}, "groups": []},
        }
        return {"asset": asset_body}

    async def test_conditional_save_and_trash(self) -> None:
        object_id = str(uuid4())
        path = f"/prompt-ide/assets/{object_id}"
        asset = self.example(object_id)
        missing = await self.client.put(path, json=asset)
        self.assertEqual(missing.status, 428)
        created = await self.client.put(path, json=asset, headers={"If-None-Match": "*"})
        self.assertEqual(created.status, 201)
        first = created.headers["ETag"]
        created_payload: object = await created.json()
        self.assertEqual(_as_dict(_as_dict(created_payload)["data"])["asset"], asset["asset"])

        changed = self.example(object_id)
        _as_dict(changed["asset"])["title"] = "新角色"
        updated = await self.client.put(path, json=changed, headers={"If-Match": first})
        self.assertEqual(updated.status, 200)
        second = updated.headers["ETag"]
        stale = await self.client.put(path, json=asset, headers={"If-Match": first})
        self.assertEqual(stale.status, 412)
        latest = await self.client.get(path)
        latest_payload: object = await latest.json()
        self.assertEqual(_as_dict(_as_dict(latest_payload)["data"])["asset"], changed["asset"])

        removed = await self.client.delete(path, headers={"If-Match": second})
        removed_payload: object = await removed.json()
        token = _as_str(_as_dict(_as_dict(removed_payload)["data"])["undoToken"])
        self.assertEqual((await self.client.get(path)).status, 404)
        restored = await self.client.post(f"/prompt-ide/trash/{token}/restore", json={})
        restored_payload: object = await restored.json()
        self.assertEqual(_as_dict(_as_dict(restored_payload)["data"])["id"], object_id)
        final = await self.client.get(path)
        self.assertEqual(final.headers["ETag"], second)

    async def test_atomic_failure_and_damaged_listing(self) -> None:
        object_id = str(uuid4())
        store = AtomicJsonStore("assets")
        first = await store.put(object_id, self.example(object_id), expected_revision=None, create=True)
        with patch("prompt_ide.storage.os.replace", side_effect=PermissionError("forced failure")), self.assertRaises(
            StorageError
        ):
            _ = await store.put(object_id, {"asset": {}}, expected_revision=_as_str(first["revision"]))
        self.assertEqual(await store.read(object_id), first)

        bad_id = str(uuid4())
        _ = (self.root / "assets" / f"{bad_id}.json").write_text("{broken", encoding="utf-8")
        invalid_id = str(uuid4())
        _ = await store.put(invalid_id, {"asset": {"document": "invalid"}}, expected_revision=None, create=True)
        response = await self.client.get("/prompt-ide/assets")
        listing_payload: object = await response.json()
        listing = _as_dict(_as_dict(listing_payload)["data"])
        items = _as_list(listing["items"])
        unreadable = _as_list(listing["unreadable"])
        self.assertEqual(_as_dict(items[0])["id"], object_id)
        self.assertEqual({_as_str(_as_dict(entry)["id"]) for entry in unreadable}, {bad_id, invalid_id})

    async def test_bundle_collision_copy_or_skip(self) -> None:
        object_id = str(uuid4())
        path = f"/prompt-ide/assets/{object_id}"
        asset = self.example(object_id)
        _ = await self.client.put(path, json=asset, headers={"If-None-Match": "*"})
        bundle_result = await self.client.post("/prompt-ide/library/export", json={"assetIds": [object_id], "workIds": []})
        bundle_payload: object = await bundle_result.json()
        bundle = _as_dict(bundle_payload)["data"]

        skipped = await self.client.post("/prompt-ide/library/import", json={"bundle": bundle, "collisions": "skip"})
        skipped_payload: object = await skipped.json()
        self.assertEqual(
            _as_dict(_as_dict(skipped_payload)["data"])["skipped"],
            [{"kind": "asset", "id": object_id}],
        )
        copied = await self.client.post("/prompt-ide/library/import", json={"bundle": bundle, "collisions": "copy"})
        copied_payload: object = await copied.json()
        copied_id = _as_str(_as_dict(_as_list(_as_dict(_as_dict(copied_payload)["data"])["imported"])[0])["id"])
        self.assertNotEqual(copied_id, object_id)
        copied_response = await self.client.get(f"/prompt-ide/assets/{copied_id}")
        copied_get_payload: object = await copied_response.json()
        self.assertEqual(
            _as_dict(_as_dict(_as_dict(copied_get_payload)["data"])["asset"])["description"],
            _as_dict(asset["asset"])["description"],
        )

"""Batch recovery contracts exercised against synthetic ComfyUI HTTP endpoints."""

from __future__ import annotations

import hashlib
import json
import time
from collections import Counter
from pathlib import Path
from typing import Any
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from _studio_test_helpers import FakeComfyServer, StudioTestCase, sample_png_bytes
from comfy_studio.api.server import StudioServer


class _Comfy:
    def __init__(self) -> None:
        self.link = True
        self.accept = True
        self.complete = False
        self.unavailable = {"second.png"}
        self.posts: list[str] = []
        self.successes: Counter[str] = Counter()
        self.images = {
            "first.png": sample_png_bytes(color=(20, 30, 50)),
            "second.png": sample_png_bytes(color=(65, 90, 14)),
        }

    def handler(self) -> type[FakeComfyServer]:
        state = self

        class Endpoint(FakeComfyServer):
            def do_POST(self) -> None:
                if self.path != "/prompt":
                    super().do_POST()
                    return
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                state.posts.append(str(body["prompt_id"]))
                self.close_connection = True

            def do_GET(self) -> None:
                url = urlsplit(self.path)
                if url.path.startswith("/api/jobs/"):
                    if not state.link:
                        self.send_error(503)
                        return
                    if not state.accept or url.path.rsplit("/", 1)[-1] not in state.posts:
                        self.send_error(404)
                        return
                    self._reply_json(
                        {
                            "status": "completed" if state.complete else "in_progress",
                            "outputs": {
                                "77": {"images": [{"filename": name, "type": "output"} for name in state.images]}
                            },
                        }
                    )
                    return
                if url.path == "/view":
                    name = parse_qs(url.query)["filename"][0]
                    if name not in state.images:
                        self.send_error(404)
                        return
                    if name in state.unavailable:
                        self.send_error(503)
                        return
                    data = state.images[name]
                    state.successes[name] += 1
                    self.send_response(200)
                    self.send_header("Content-Type", "image/png")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                super().do_GET()

        return Endpoint


class BatchTests(StudioTestCase):
    def create_batch(self, url: str, scenes: int = 1) -> dict[str, Any]:
        cid = str(uuid4())
        ids = [str(uuid4()) for _ in range(scenes)]
        workflow = "CunnyLite-EX-V1.json"
        collection: dict[str, Any] = {
            "kind": "prompt-ide.collection",
            "schemaVersion": 2,
            "id": cid,
            "title": "Batch fixture",
            "workflowName": workflow,
            "basePresetId": None,
            "modelBinding": {},
            "shared": {"triggers": [], "style": [], "character": [], "wardrobe": [], "negative": []},
            "activeSceneId": ids[0],
            "defaultSceneSections": ["Scene"],
            "scenes": [
                {
                    "id": sid,
                    "title": f"Scene {i + 1}",
                    "note": "",
                    "sections": [],
                    "override": {"wardrobeMode": "inherit", "wardrobeTokens": [], "suppressedTokenIds": []},
                    "negative": [],
                    "updatedAt": "2026-12-06T00:00:00Z",
                }
                for i, sid in enumerate(ids)
            ],
            "lintEnabled": True,
        }
        self.call("/api/studio/collections", {"collection": collection})
        return {
            "collectionId": cid,
            "instanceUrl": url,
            "requestId": str(uuid4()),
            "scenes": [
                {"sceneId": sid, "workflowName": workflow, "body": {"positive": "sunlight", "randomSeed": True}}
                for sid in ids
            ],
        }

    def wait_for(self, batch_id: str, status: str, *, archived: int | None = None) -> dict[str, Any]:
        until = time.monotonic() + 9
        while True:
            batch = self.call(f"/api/studio/batches/{batch_id}")
            head: dict[str, Any] = batch["items"][0]
            if head["status"] == status and (archived is None or head["archivedOutputs"] == archived):
                return head
            if time.monotonic() > until:
                self.fail(f"Expected {status}/{archived}. Batch was {batch}")
            time.sleep(0.05)

    def test_colab_alias_reconnect_and_restart_resumes_only_missing_output(self) -> None:
        comfy = _Comfy()
        first_url, second_url = (self.start_http_server(comfy.handler()) for _ in range(2))
        replacement = _Comfy()
        replacement.unavailable.clear()
        replacement_url = self.start_http_server(replacement.handler())
        instances = [{"kind": "colab", "id": "fixture-l4", "name": "fixture-l4", "url": first_url, "online": True}]
        with (
            patch("comfy_studio.api.runtime_bridge.instances", return_value=instances),
            patch("comfy_studio.services.studio_batches._POLL_SECONDS", 0.12),
        ):
            body = self.create_batch(first_url)
            created = self.call("/api/studio/batches", body)
            bid = str(created["id"])
            self.assertEqual(self.call("/api/studio/batches", body)["id"], bid)
            comfy.link = False
            self.wait_for(bid, "reconnecting")
            self.assertEqual(len(comfy.posts), 1)
            self.assertEqual(created["items"][0]["promptId"], comfy.posts[0])
            instances[0]["url"] = second_url
            self.server.context.comfy_bridge.invalidate_cache()
            comfy.link = True
            self.call(f"/api/studio/batches/{bid}/resume", {})
            self.wait_for(bid, "running")

            comfy.complete = True
            self.wait_for(bid, "reconnecting", archived=1)
            self.assertEqual(comfy.successes, {"first.png": 1})
            self.assertEqual(self.call_raw(f"/api/history/runs/{comfy.posts[0]}", method="DELETE")[0], 409)
            self.server.shutdown()
            self.server.server_close()
            instances[0]["url"] = replacement_url
            self.server = StudioServer(data_dir=Path(self.tmp.name), token=self.STUDIO_TOKEN)
            self.url = self.use_http_server(self.server)

            self.wait_for(bid, "needs_review", archived=1)
            self.assertEqual(replacement.successes, {})
            comfy.unavailable.clear()
            instances[0]["url"] = second_url
            self.server.context.comfy_bridge.invalidate_cache()
            self.call(f"/api/studio/batches/{bid}/resume", {})
            self.wait_for(bid, "completed", archived=2)
            self.assertEqual(len(comfy.posts), 1)
            self.assertEqual(comfy.successes, {"first.png": 1, "second.png": 1})
            result = self.call(f"/api/history/runs/{comfy.posts[0]}")
            self.assertEqual(result["state"], "succeeded")
            self.assertEqual(
                [out["localSha256"] for out in result["outputs"]],
                [hashlib.sha256(data).hexdigest() for data in comfy.images.values()],
            )

    def test_ambiguous_submission_never_reposts_and_pending_scene_can_be_cancelled(self) -> None:
        comfy = _Comfy()
        comfy.accept = False
        url = self.start_http_server(comfy.handler())
        with (
            patch(
                "comfy_studio.api.runtime_bridge.instances",
                return_value=[{"kind": "local", "name": "Mock Comfy", "url": url, "online": True}],
            ),
            patch("comfy_studio.services.studio_batches._POLL_SECONDS", 0.12),
            patch("comfy_studio.services.studio_batches._MISSING_SECONDS", 0.35),
        ):
            body = self.create_batch(url, scenes=2)
            created = self.call("/api/studio/batches", body)
            bid = str(created["id"])
            self.wait_for(bid, "needs_review")
            self.assertEqual(self.call(f"/api/studio/batches/{bid}")["items"][1]["status"], "queued")
            self.assertEqual(len(comfy.posts), 1)
            stopped = self.call(f"/api/studio/batches/{bid}/cancel", {})
            self.assertEqual(stopped["items"][1]["status"], "cancelled")
            self.wait_for(bid, "needs_review")
            self.call(f"/api/studio/batches/{bid}/resume", {})
            self.wait_for(bid, "needs_review")
            self.assertEqual(comfy.posts, [created["items"][0]["promptId"]])

    def test_missing_first_downloads_do_not_block_remaining_outputs(self) -> None:
        comfy = _Comfy()
        comfy.images = {f"image-{i}.png": sample_png_bytes(color=(i, 70, 120)) for i in range(6)}
        comfy.unavailable = {f"image-{i}.png" for i in range(4)}
        comfy.complete = True
        url = self.start_http_server(comfy.handler())
        with (
            patch(
                "comfy_studio.api.runtime_bridge.instances",
                return_value=[{"kind": "local", "name": "Mock Comfy", "url": url, "online": True}],
            ),
            patch("comfy_studio.services.studio_batches._POLL_SECONDS", 0.12),
        ):
            batch = self.call("/api/studio/batches", self.create_batch(url))
            bid = str(batch["id"])
            state = self.wait_for(bid, "reconnecting", archived=2)
            self.assertEqual(state["expectedOutputs"], 6)
            self.assertFalse(state["canCancel"])
            self.assertEqual(comfy.successes, {"image-4.png": 1, "image-5.png": 1})
            comfy.unavailable.clear()
            self.call(f"/api/studio/batches/{bid}/resume", {})
            self.wait_for(bid, "completed", archived=6)
            self.assertEqual(comfy.successes, {name: 1 for name in comfy.images})

    def test_cancellation_before_arm_prevents_upstream_submission(self) -> None:
        comfy = _Comfy()
        url = self.start_http_server(comfy.handler())
        body = self.create_batch(url)
        bid = str(body["requestId"])
        ctx = self.server.context
        record = ctx.record_studio_run

        def cancel_before_arm(run: dict[str, Any]) -> None:
            record(run)
            if run["state"] == "running":
                _ = ctx.batches.cancel(bid)

        with (
            patch(
                "comfy_studio.api.runtime_bridge.instances",
                return_value=[{"kind": "local", "name": "Mock Comfy", "url": url, "online": True}],
            ),
            patch.object(ctx, "record_studio_run", side_effect=cancel_before_arm),
        ):
            self.call("/api/studio/batches", body)
            self.wait_for(bid, "cancelled")
            self.assertEqual(comfy.posts, [])

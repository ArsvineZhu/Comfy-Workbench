from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path
from typing import override
from unittest.mock import patch

from aiohttp import web

from prompt_ide._types import is_json_dict, is_object_list
from prompt_ide.integrations.routes import adapt_candidates, adapt_query
from prompt_ide.integrations.semantic_install import MODEL_REVISION, REVISION, ChildArg, python_path
from prompt_ide.integrations.semantic_manager import IntegrationError, SemanticManager


class SemanticLifecycleTests(unittest.IsolatedAsyncioTestCase):
    folder: tempfile.TemporaryDirectory[str]
    path: Path
    manager: SemanticManager

    @override
    async def asyncSetUp(self) -> None:
        self.folder = tempfile.TemporaryDirectory()
        self.path = Path(self.folder.name)
        self.manager = SemanticManager(self.path, idle_seconds=0.05)
        self.addCleanup(self.folder.cleanup)
        self.addAsyncCleanup(self.manager.close)

    def mark_installed(self) -> None:
        marker = {"revision": REVISION, "model": MODEL_REVISION}
        _ = (self.path / "installed.json").write_text(json.dumps(marker), encoding="utf-8")
        executable = python_path(self.path)
        executable.parent.mkdir(parents=True)
        executable.touch()

    async def test_install_is_explicit_and_concurrent_requests_share_task(self) -> None:
        entered = asyncio.Event()
        complete = asyncio.Event()

        async def install(
            root: Path,
            phase: object,
            _run: object,
        ) -> None:
            self.assertTrue(root.samefile(self.path))
            if callable(phase):
                phase("dependencies")
            entered.set()
            _ = await complete.wait()
            self.mark_installed()

        self.assertEqual(self.manager.status()["state"], "not_installed")
        with self.assertRaises(IntegrationError) as missing:
            _ = await self.manager.start()
        self.assertEqual(missing.exception.error["code"], "PROVIDER_NOT_INSTALLED")
        with patch("prompt_ide.integrations.semantic_manager.run_install", install):
            self.assertEqual((await self.manager.install())["state"], "loading")
            _ = await asyncio.wait_for(entered.wait(), timeout=5)
            first_task = self.manager.install_task
            if first_task is None:
                self.fail("Expected active install task")
            self.assertEqual((await self.manager.install())["phase"], "dependencies")
            self.assertIs(first_task, self.manager.install_task)
            complete.set()
            await first_task
            self.assertEqual(self.manager.status()["state"], "idle")

    async def test_owned_child_diagnostic_survives_warmup_exit(self) -> None:
        async def spawn(
            _args: Sequence[ChildArg],
            _environment: dict[str, str],
        ) -> asyncio.subprocess.Process:
            return await asyncio.create_subprocess_exec(
                sys.executable,
                "-c",
                'print(\'PROMPT_IDE {"code":"DATASET_INCOMPLETE","error":"Missing cache"}\')',
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )

        self.mark_installed()
        with patch.object(self.manager, "_spawn", spawn):
            self.assertEqual((await self.manager.start())["phase"], "warming")
            start_task = self.manager.start_task
            if start_task is None:
                self.fail("Expected start task")
            await start_task
            status_error = self.manager.status().get("error")
            if not is_json_dict(status_error):
                self.fail("Expected semantic error status object")
            self.assertEqual(status_error["code"], "DATASET_INCOMPLETE")
            self.assertIsNone(self.manager.process)

    async def test_idle_reaps_owned_child_only_after_active_query_finishes(self) -> None:
        requested = asyncio.Event()
        release = asyncio.Event()

        async def health(_request: web.Request) -> web.Response:
            return web.json_response({"loaded": True})

        async def search(_request: web.Request) -> web.Response:
            requested.set()
            _ = await release.wait()
            return web.json_response({"results": []})

        async def spawn(
            _args: Sequence[ChildArg],
            _environment: dict[str, str],
        ) -> asyncio.subprocess.Process:
            return await asyncio.create_subprocess_exec(
                sys.executable,
                "-u",
                "-c",
                'import time; print(\'PROMPT_IDE {"listening":true}\'); time.sleep(10)',
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )

        app = web.Application()
        _ = app.router.add_get("/health", health)
        _ = app.router.add_post("/search", search)
        runner = web.AppRunner(app)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        _ = await self.manager.set_port(int(runner.addresses[0][1]))
        self.mark_installed()
        with patch.object(self.manager, "_spawn", spawn):
            _ = await self.manager.start()
            start_task = self.manager.start_task
            if start_task is None:
                self.fail("Expected start task")
            await asyncio.wait_for(start_task, 5)
        child = self.manager.process
        if child is None:
            self.fail("Expected active child process")
        self.assertEqual(self.manager.status()["state"], "ready")
        query = asyncio.create_task(self.manager.query("/search", {"query": "long_hair"}))
        try:
            _ = await asyncio.wait_for(requested.wait(), 2)
            await asyncio.sleep(self.manager.idle_seconds * 2)
            self.assertIsNone(child.returncode)
        finally:
            release.set()
        self.assertEqual(await query, {"results": []})
        _ = await asyncio.wait_for(child.wait(), 2)
        self.assertEqual(self.manager.status()["state"], "idle")

    def test_related_business_error_and_less_detailed_candidates(self) -> None:
        with self.assertRaises(IntegrationError) as no_valid:
            _ = adapt_candidates(
                {"error": "invalid tags", "invalid_tags": ["missing"]},
                related=True,
                upstream_revision=REVISION,
            )
        self.assertEqual(no_valid.exception.error["code"], "NO_VALID_SEED_TAGS")
        response = {
            "results": [{"tag": "long_hair", "cn_name": "长发", "category": "General", "sources": ["1girl"]}],
            "corrections": {"longhair": "long_hair"},
        }
        page = adapt_candidates(response, related=True, upstream_revision=REVISION)
        self.assertEqual(page["corrections"], {"longhair": "long_hair"})
        items = page.get("items")
        if not is_object_list(items) or not is_json_dict(items[0]):
            self.fail("Expected adapted candidate list")
        self.assertNotIn("count", items[0])
        self.assertNotIn("score", items[0])
        self.assertEqual(
            adapt_query({"tags": ["1girl"], "includeSensitive": False}, related=True),
            {
                "limit": 40,
                "show_nsfw": False,
                "tags": ["1girl"],
                "target_categories": ["General", "Character", "Copyright"],
            },
        )

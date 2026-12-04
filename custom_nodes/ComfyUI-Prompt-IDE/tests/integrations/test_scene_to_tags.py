from __future__ import annotations

import json
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import cast, override
from unittest.mock import patch

from aiohttp import ClientSession, ClientTimeout, web
from aiohttp.test_utils import TestClient, TestServer

from prompt_ide._types import JsonObject, is_json_dict, is_object_list
from prompt_ide.integrations.danbooru_lexicon import DanbooruLexicon, LexiconEntry
from prompt_ide.integrations.llm_settings import (
    LlmSettings,
    decompose_scene_with_llm,
    load_llm_settings,
    save_llm_settings,
    serialize_llm_settings,
    test_llm_connection,
)
from prompt_ide.integrations.routes import PREFIX, register_integration_routes
from prompt_ide.integrations.scene_to_tags import decompose_scene_offline, resolve_scene_to_tags
from prompt_ide.integrations.semantic_manager import IntegrationError, SemanticManager


class _FakeRouteServer:
    def __init__(self) -> None:
        self._app = web.Application()
        self._routes = web.RouteTableDef()

    @property
    def app(self) -> web.Application:
        return self._app

    @property
    def routes(self) -> web.RouteTableDef:
        return self._routes


class _FakeSemanticManager:
    def __init__(self, root: Path, *, ready: bool = True, search_fn: Callable[[JsonObject], JsonObject] | None = None) -> None:
        self.root = root
        self._ready = ready
        self._search_fn = search_fn
        self.queries: list[JsonObject] = []

    def status(self) -> JsonObject:
        return {"id": "semantic", "state": "ready" if self._ready else "idle", "capabilities": ["search", "related"]}

    async def query(self, _route: str, payload: JsonObject) -> JsonObject:
        self.queries.append(payload)
        if self._search_fn is None:
            return {"results": []}
        return self._search_fn(payload)


def _sample_lexicon() -> DanbooruLexicon:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        json_path = root / "tags.json"
        json_payload = {
            "format": "compact-v1",
            "categories": ["General", "Artist", "Copyright", "Character", "Meta", "Unknown"],
            "rows": [
                ["1girl", 0, 8314081, ["女孩", "少女"], "一个女孩", ""],
                ["long_hair", 0, 6134076, ["长发"], "长发", ""],
                ["barefoot", 0, 497079, ["光脚", "赤脚"], "赤足", ""],
                ["looking_away", 0, 120000, ["看向别处"], "看向别处", ""],
                ["white_background", 0, 2309146, ["纯白背景", "白背景"], "白色背景", ""],
                ["simple_background", 0, 2817605, ["简单背景"], "简单背景", ""],
                ["from_below", 0, 180000, ["仰拍"], "仰视", ""],
                ["backlighting", 0, 210000, ["逆光"], "逆光", ""],
                ["blurry", 0, 308595, ["模糊"], "模糊", ""],
                ["black_skirt", 0, 462037, ["黑裙"], "黑裙", ""],
                ["kimono", 0, 339576, ["和服"], "和服", ""],
            ],
        }
        _ = json_path.write_text(json.dumps(json_payload, ensure_ascii=False), encoding="utf-8")
        csv_path = root / "tags_enhanced.csv"
        _ = csv_path.write_bytes(
            "name,cn_name,wiki,post_count,category,nsfw\n"
            "white_hair,\"白发,白毛\",white,1030022,0,0\n"
            "explicit_item,\"敏感词\",nsfw,5000,0,1\n".encode("gb18030")
        )
        lex = DanbooruLexicon()
        lex.load_compact_json(json_path)
        lex.load_enhanced_csv(csv_path)
        return lex


class SceneToTagsTests(unittest.IsolatedAsyncioTestCase):
    folder: tempfile.TemporaryDirectory[str]
    root: Path

    @override
    async def asyncSetUp(self) -> None:
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)
        self.addCleanup(self.folder.cleanup)

    def test_llm_settings_masking_key_retention_and_validation(self) -> None:
        with self.assertRaises(IntegrationError):
            _ = save_llm_settings(self.root, {"baseUrl": "ftp://example.com"})

        saved = save_llm_settings(
            self.root,
            {"enabled": True, "baseUrl": "https://api.example.com/v1/", "model": "gpt-4o-mini", "apiKey": "sk-test1234567890", "timeoutSeconds": 200},
        )
        self.assertEqual(saved.base_url, "https://api.example.com/v1")
        self.assertEqual(saved.timeout_seconds, 120.0)
        view = serialize_llm_settings(saved)
        self.assertEqual(view["hasApiKey"], True)
        self.assertEqual(view["apiKeyPreview"], "sk-...7890")
        self.assertNotIn("apiKey", view)

        updated = save_llm_settings(self.root, {"model": "gpt-4.1-mini", "apiKey": ""})
        self.assertEqual(updated.api_key, "sk-test1234567890")
        self.assertEqual(load_llm_settings(self.root).model, "gpt-4.1-mini")

        cleared = save_llm_settings(self.root, {"clearApiKey": True})
        self.assertEqual(cleared.api_key, "")
        self.assertFalse(serialize_llm_settings(cleared)["hasApiKey"])

    def test_offline_decomposer_rewrites_negations_and_preserves_kimono(self) -> None:
        lex = _sample_lexicon()
        slots = decompose_scene_offline("少女白发穿和服，没穿鞋，不看镜头，纯白背景，不要模糊", lexicon=lex)
        self.assertIn("barefoot", slots["wardrobe"])
        self.assertIn("looking away", slots["pose_expression"])
        self.assertIn("white background", slots["scene_lighting"])
        self.assertIn("和服", slots["wardrobe"])
        self.assertIn("白发", slots["appearance"])
        self.assertIn("模糊", slots["negative"])

    async def test_llm_test_connection_and_decompose_with_400_retry(self) -> None:
        seen_payloads: list[JsonObject] = []

        async def handle_chat(request: web.Request) -> web.Response:
            body = cast(JsonObject, await request.json())
            seen_payloads.append(body)
            if "response_format" in body:
                return web.json_response({"error": "unsupported response_format"}, status=400)
            if body.get("max_tokens") == 8:
                return web.json_response({"choices": [{"message": {"content": "OK"}}]})
            payload = json.dumps(
                {
                    "subject": ["1girl"],
                    "appearance": ["white hair"],
                    "wardrobe": ["barefoot", "black skirt"],
                    "pose_expression": ["looking away"],
                    "composition": ["from below"],
                    "scene_lighting": ["backlighting"],
                    "negative": ["blurry"],
                }
            )
            return web.json_response({"choices": [{"message": {"content": f"```json\n{payload}\n```"}}]})

        app = web.Application()
        _ = app.router.add_post("/v1/chat/completions", handle_chat)
        async with TestServer(app) as server:
            cfg = LlmSettings(enabled=True, base_url=str(server.make_url("/v1")), model="local-llm", api_key="secret-key")

            def factory(timeout_s: float, _trust_env: bool) -> ClientSession:
                return ClientSession(timeout=ClientTimeout(total=timeout_s), trust_env=False)

            ping = await test_llm_connection(cfg, session_factory=factory)
            self.assertTrue(ping["ok"])
            slots = await decompose_scene_with_llm(cfg, "white hair girl barefoot", include_sensitive=True, session_factory=factory)
            self.assertEqual(slots["wardrobe"], ["barefoot", "black skirt"])
            self.assertEqual(slots["composition"], ["from below"])
            self.assertEqual(len(seen_payloads), 3)

    async def test_reranking_frequency_prior_cutoff_dedup_and_llm_fallback(self) -> None:
        lex = _sample_lexicon()
        lex.register_entry(LexiconEntry("rare_skirt", "General", 10, "稀有裙", "", False), [])

        def search_fn(payload: JsonObject) -> JsonObject:
            q = str(payload.get("query", ""))
            if q == "霓虹灯":
                return {
                    "results": [
                        {"tag": "rare_skirt", "cn_name": "稀有裙", "category": "General", "final_score": 0.65, "count": 10},
                        {"tag": "black_skirt", "cn_name": "黑裙", "category": "General", "final_score": 0.60, "count": 462037},
                        {"tag": "low_noise", "cn_name": "噪声", "category": "General", "final_score": 0.25, "count": 9999999},
                    ]
                }
            return {"results": []}

        fake_sem = _FakeSemanticManager(self.root, ready=True, search_fn=search_fn)
        cfg = LlmSettings(enabled=True, base_url="http://127.0.0.1:9999/v1", model="broken")

        async def broken_llm(*_args: object, **_kwargs: object) -> dict[str, list[str]]:
            raise IntegrationError("PROVIDER_UNAVAILABLE", "连接超时", 502)

        with patch("prompt_ide.integrations.scene_to_tags.decompose_scene_with_llm", broken_llm):
            result = await resolve_scene_to_tags(
                "少女没穿鞋，霓虹灯，穿黑裙，不要模糊",
                include_sensitive=False,
                use_llm=True,
                llm_cfg=cfg,
                semantic=cast(SemanticManager, cast(object, fake_sem)),
                lexicon=lex,
            )

        self.assertEqual(result["engine"], "offline+semantic")
        self.assertIsInstance(result.get("fallbackReason"), str)
        groups = result.get("groups")
        if not is_object_list(groups):
            self.fail("Expected groups list")
        all_canonicals: list[str] = []
        for group in groups:
            if not is_json_dict(group):
                continue
            raw_items = group.get("items")
            if not is_object_list(raw_items):
                continue
            for item in raw_items:
                if not is_json_dict(item):
                    continue
                canonical = item.get("canonical")
                if isinstance(canonical, str):
                    all_canonicals.append(canonical)
        self.assertEqual(len(all_canonicals), len(set(all_canonicals)))
        self.assertIn("black_skirt", all_canonicals)
        self.assertIn("barefoot", all_canonicals)
        self.assertNotIn("low_noise", all_canonicals)

    async def test_http_routes_end_to_end(self) -> None:
        server = _FakeRouteServer()
        register_integration_routes(server, lambda: self.root)
        server.app.add_routes(server.routes)
        async with TestClient(TestServer(server.app)) as client:
            resp_get = await client.get(f"{PREFIX}/llm/settings")
            self.assertEqual(resp_get.status, 200)
            body_get = cast(JsonObject, await resp_get.json())
            self.assertTrue(body_get["ok"])

            resp_post = await client.post(
                f"{PREFIX}/llm/settings",
                json={"enabled": False, "baseUrl": "https://api.openai.com/v1", "model": "gpt-4o-mini", "apiKey": "sk-abc123456"},
            )
            self.assertEqual(resp_post.status, 200)
            body_post = cast(JsonObject, await resp_post.json())
            data_post = cast(JsonObject, body_post["data"])
            self.assertEqual(data_post["apiKeyPreview"], "sk-...3456")

            with patch("prompt_ide.integrations.routes.load_lexicon", return_value=_sample_lexicon()):
                resp_scene = await client.post(
                    f"{PREFIX}/scene-to-tags",
                    json={"description": "1girl, 白发，没穿鞋，逆光，不要模糊", "includeSensitive": False, "useLlm": False},
                )
            self.assertEqual(resp_scene.status, 200)
            scene_body = cast(JsonObject, await resp_scene.json())
            self.assertTrue(scene_body["ok"])
            scene_data = cast(JsonObject, scene_body["data"])
            self.assertEqual(scene_data["engine"], "offline")
            neg_list = scene_data.get("negative")
            self.assertTrue(is_object_list(neg_list) and len(neg_list) == 1)

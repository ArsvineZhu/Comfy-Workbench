"""Same-origin endpoints for keyword overlays, semantic search, and custom tags."""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path

from aiohttp import web

from .._types import AppRouteServerProtocol, JsonObject, is_json_dict, is_object_list
from ..http import error_response, ok_response, read_json_object
from ..storage import StorageError
from .custom_tags import load_custom_tags
from .danbooru_lexicon import load_lexicon
from .llm_settings import (
    load_llm_settings,
    merge_llm_settings,
    save_llm_settings,
    serialize_llm_settings,
    test_llm_connection,
)
from .scene_to_tags import resolve_scene_to_tags
from .semantic_install import REVISION
from .semantic_manager import IntegrationError, SemanticManager
from .tag_taxonomy import QUERY_CATEGORIES

PREFIX = "/prompt-ide/integrations"
LOGGER = logging.getLogger(__name__)
MAX_INTEGRATION_BODY = 2 * 1024 * 1024


def invalid(message: str) -> IntegrationError:
    return IntegrationError("INVALID_REQUEST", message, 400, retryable=False)


async def json_request(request: web.Request) -> JsonObject:
    try:
        return await read_json_object(request, limit=MAX_INTEGRATION_BODY, require_json_content_type=True)
    except StorageError as error:
        if error.code == "PAYLOAD_TOO_LARGE":
            raise IntegrationError("PAYLOAD_TOO_LARGE", error.message, 413, retryable=False) from error
        raise invalid(error.message) from error


def adapt_query(body: Mapping[str, object], *, related: bool) -> JsonObject:
    limit = body.get("limit", 40)
    if type(limit) is not int or not 1 <= limit <= (200 if related else 500):
        raise invalid("候选条数无效。")
    sensitive = body.get("includeSensitive", True)
    if type(sensitive) is not bool:
        raise invalid("敏感标签设置无效。")
    categories_raw = body.get("categories", list(QUERY_CATEGORIES[:3]))
    if (
        not is_object_list(categories_raw)
        or not categories_raw
        or any(not isinstance(category, str) or category not in QUERY_CATEGORIES for category in categories_raw)
    ):
        raise invalid("至少选择一个可用类别。")
    categories = [category for category in categories_raw if isinstance(category, str)]
    output: JsonObject = {"limit": limit, "show_nsfw": sensitive, "target_categories": categories}
    if related:
        tags_raw = body.get("tags")
        if (
            not is_object_list(tags_raw)
            or not 1 <= len(tags_raw) <= 128
            or any(not isinstance(tag, str) or not tag.strip() or len(tag) > 256 for tag in tags_raw)
        ):
            raise invalid("请选择 1 至 128 个标签。")
        output["tags"] = [tag for tag in tags_raw if isinstance(tag, str)]
    else:
        query = body.get("query")
        if not isinstance(query, str) or not query.strip() or len(query) > 2000:
            raise invalid("请输入有效的语义检索描述。")
        output["query"] = query
    return output


def adapt_candidates(
    data: object,
    *,
    related: bool,
    upstream_revision: str,
    query: str | None = None,
) -> JsonObject:
    def malformed() -> IntegrationError:
        return IntegrationError(
            "UPSTREAM_INVALID_RESPONSE",
            "语义服务返回了无法读取的候选。",
            502,
            details={"upstreamRevision": upstream_revision},
        )

    if not is_json_dict(data):
        raise malformed()
    if data.get("error"):
        invalid_tags = data.get("invalid_tags")
        if related and is_object_list(invalid_tags):
            raise IntegrationError(
                "NO_VALID_SEED_TAGS",
                "这些词还没有可用的关联结果。",
                422,
                retryable=False,
                details={"invalidTags": invalid_tags},
            )
        raise IntegrationError("UPSTREAM_REJECTED", "语义服务拒绝了查询。", 502)
    results_raw = data.get("results")
    if not is_object_list(results_raw):
        raise malformed()

    provider = "danbooru-related" if related else "danbooru-semantic"
    items: dict[str, JsonObject] = {}
    for record in results_raw:
        if not is_json_dict(record):
            raise malformed()
        canonical = record.get("tag")
        if not isinstance(canonical, str) or not canonical:
            raise malformed()
        category = record.get("category")
        source_meta: JsonObject = {"provider": provider, "upstreamRevision": upstream_revision}
        if query is not None:
            source_meta["query"] = query
        candidate: JsonObject = {
            "id": f"{provider}:{canonical}",
            "canonical": canonical,
            "displayText": canonical,
            "category": category if isinstance(category, str) and category in QUERY_CATEGORIES else "Unknown",
            "source": source_meta,
        }
        for source_key, dest_key in (("cn_name", "translation"), ("alias_from", "aliasFrom"), ("wiki", "wiki")):
            val = record.get(source_key)
            if isinstance(val, str) and val:
                candidate[dest_key] = val
        if not related:
            final_score = record.get("final_score")
            if isinstance(final_score, int | float) and not isinstance(final_score, bool):
                candidate["score"] = final_score
            count = record.get("count")
            if type(count) is int:
                candidate["count"] = count
        items.setdefault(canonical, candidate)

    page: JsonObject = {"items": list(items.values()), "moreAvailable": False}
    keywords_raw = data.get("keywords")
    if is_object_list(keywords_raw) and all(isinstance(keyword, str) for keyword in keywords_raw):
        page["keywords"] = [keyword for keyword in keywords_raw if isinstance(keyword, str)]
    corrections_raw = data.get("corrections")
    if is_json_dict(corrections_raw):
        page["corrections"] = {key: value for key, value in corrections_raw.items() if isinstance(value, str)}
    return page


type IntegrationEndpoint = Callable[[web.Request], Awaitable[tuple[JsonObject, int]]]


def register_integration_routes(server: AppRouteServerProtocol, data_root: Callable[[], Path]) -> None:
    manager: SemanticManager | None = None
    web_dir = Path(__file__).resolve().parents[2] / "web" / "assets"

    def semantic() -> SemanticManager:
        nonlocal manager
        if manager is None:
            manager = SemanticManager(data_root() / "integrations" / "semantic")
        return manager

    async def cleanup(_app: object) -> None:
        if manager is not None:
            await manager.close()

    async def status(_request: web.Request) -> tuple[JsonObject, int]:
        dictionary = any(web_dir.glob("tags-*.json")) if web_dir.is_dir() else False
        return {
            "providers": [
                {"id": "keyword", "state": "ready" if dictionary else "not_installed", "capabilities": ["search"]},
                semantic().status(),
            ],
        }, 200

    async def install(request: web.Request) -> tuple[JsonObject, int]:
        _ = await json_request(request)
        return await semantic().install(), 202

    async def start(request: web.Request) -> tuple[JsonObject, int]:
        _ = await json_request(request)
        data = await semantic().start()
        return data, 202 if data["state"] == "loading" else 200

    async def stop(request: web.Request) -> tuple[JsonObject, int]:
        _ = await json_request(request)
        return await semantic().stop(), 200

    async def settings(_request: web.Request) -> tuple[JsonObject, int]:
        return {"port": semantic().port}, 200

    async def set_settings(request: web.Request) -> tuple[JsonObject, int]:
        body = await json_request(request)
        port = body.get("port")
        if type(port) is not int or not 1024 <= port <= 65535:
            raise invalid("端口须介于 1024 到 65535。")
        return await semantic().set_port(port), 200

    async def search(request: web.Request) -> tuple[JsonObject, int]:
        return await discover(request, related=False)

    async def related(request: web.Request) -> tuple[JsonObject, int]:
        return await discover(request, related=True)

    async def custom_tags(_request: web.Request) -> tuple[JsonObject, int]:
        return load_custom_tags(data_root() / "tags"), 200

    async def get_llm_config(_request: web.Request) -> tuple[JsonObject, int]:
        return serialize_llm_settings(load_llm_settings(data_root())), 200

    async def set_llm_config(request: web.Request) -> tuple[JsonObject, int]:
        body = await json_request(request)
        return serialize_llm_settings(save_llm_settings(data_root(), body)), 200

    async def test_llm_config(request: web.Request) -> tuple[JsonObject, int]:
        body = await json_request(request)
        cfg = merge_llm_settings(load_llm_settings(data_root()), body)
        return await test_llm_connection(cfg), 200

    async def scene_to_tags(request: web.Request) -> tuple[JsonObject, int]:
        body = await json_request(request)
        description = body.get("description")
        if not isinstance(description, str) or not description.strip() or len(description) > 4000:
            raise invalid("请输入 1 至 4000 字的场景描述。")
        sensitive = body.get("includeSensitive", True)
        if type(sensitive) is not bool:
            raise invalid("敏感标签设置无效。")
        use_llm = body.get("useLlm", True)
        if type(use_llm) is not bool:
            raise invalid("LLM 拆解开关无效。")
        sem = semantic()
        result = await resolve_scene_to_tags(
            description,
            include_sensitive=sensitive,
            use_llm=use_llm,
            llm_cfg=load_llm_settings(data_root()),
            semantic=sem,
            lexicon=load_lexicon(semantic_root=sem.root),
        )
        return result, 200

    async def discover(request: web.Request, *, related: bool) -> tuple[JsonObject, int]:
        body = await json_request(request)
        payload = adapt_query(body, related=related)
        query_val = payload.get("query")
        query_str = query_val if isinstance(query_val, str) else None
        result = await semantic().query("/related" if related else "/search", payload)
        return adapt_candidates(result, related=related, upstream_revision=REVISION, query=query_str), 200

    def result_handler(handler: IntegrationEndpoint) -> Callable[[web.Request], Awaitable[web.Response]]:
        async def respond(request: web.Request) -> web.Response:
            try:
                data, http_status = await handler(request)
                return ok_response(data, status=http_status)
            except IntegrationError as error:
                LOGGER.info("Prompt IDE integration %s failed with %s", handler.__name__, error.error["code"])
                return web.json_response({"ok": False, "error": error.error}, status=error.status)
            except (OSError, json.JSONDecodeError):
                LOGGER.warning("Prompt IDE integration %s could not read local data", handler.__name__)
                return error_response(
                    "PROVIDER_UNAVAILABLE",
                    "暂时无法访问集成数据。",
                    status=503,
                    retryable=True,
                )

        return respond

    server.app.on_cleanup.append(cleanup)
    endpoints: tuple[tuple[str, str, IntegrationEndpoint], ...] = (
        ("GET", "/status", status),
        ("POST", "/semantic/install", install),
        ("POST", "/semantic/start", start),
        ("POST", "/semantic/stop", stop),
        ("GET", "/semantic/settings", settings),
        ("POST", "/semantic/settings", set_settings),
        ("POST", "/search", search),
        ("POST", "/related", related),
        ("GET", "/tags/custom", custom_tags),
        ("GET", "/llm/settings", get_llm_config),
        ("POST", "/llm/settings", set_llm_config),
        ("POST", "/llm/test", test_llm_config),
        ("POST", "/scene-to-tags", scene_to_tags),
    )
    for method, path, handler in endpoints:
        server.routes.route(method, PREFIX + path)(result_handler(handler))

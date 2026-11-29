import json
import logging

from aiohttp import web

from .semantic_manager import IntegrationError, SemanticManager

PREFIX = "/prompt-ide/integrations"
LOGGER = logging.getLogger(__name__)
CATEGORIES = ("General", "Character", "Copyright", "Artist", "Meta")


def invalid(message):
    return IntegrationError("INVALID_REQUEST", message, 400, retryable=False)


async def json_request(request):
    if request.content_type != "application/json":
        raise invalid("请求需要 JSON 对象。")
    try:
        body = await request.json()
    except (ValueError, UnicodeError) as error:
        raise invalid("无法读取请求。") from error
    if not isinstance(body, dict):
        raise invalid("请求需要 JSON 对象。")
    return body


def adapt_query(body, *, related):
    limit = body.get("limit", 40)
    if type(limit) is not int or not 1 <= limit <= (200 if related else 500):
        raise invalid("候选条数无效。")
    sensitive = body.get("includeSensitive", True)
    if type(sensitive) is not bool:
        raise invalid("敏感标签设置无效。")
    categories = body.get("categories", list(CATEGORIES[:3]))
    if (not isinstance(categories, list) or not categories
            or any(category not in CATEGORIES for category in categories)):
        raise invalid("至少选择一个可用类别。")
    output = {"limit": limit, "show_nsfw": sensitive, "target_categories": categories}
    if related:
        tags = body.get("tags")
        if (not isinstance(tags, list) or not 1 <= len(tags) <= 128
                or any(not isinstance(tag, str) or not tag.strip() or len(tag) > 256 for tag in tags)):
            raise invalid("请选择 1 至 128 个标签。")
        output["tags"] = tags
    else:
        query = body.get("query")
        if not isinstance(query, str) or not query.strip() or len(query) > 2000:
            raise invalid("请输入有效的语义检索描述。")
        output["query"] = query
    return output


def adapt_candidates(data, *, related, upstream_revision, query=None):
    def malformed():
        return IntegrationError("UPSTREAM_INVALID_RESPONSE", "语义服务返回了无法读取的候选。", 502,
                                details={"upstreamRevision": upstream_revision})

    if not isinstance(data, dict):
        raise malformed()
    if data.get("error"):
        if related and isinstance(data.get("invalid_tags"), list):
            raise IntegrationError("NO_VALID_SEED_TAGS", "这些词还没有可用的关联结果。", 422,
                                   retryable=False, details={"invalidTags": data["invalid_tags"]})
        raise IntegrationError("UPSTREAM_REJECTED", "语义服务拒绝了查询。", 502)
    if not isinstance(data.get("results"), list):
        raise malformed()
    provider = "danbooru-related" if related else "danbooru-semantic"
    items = {}
    for record in data["results"]:
        if not isinstance(record, dict) or not isinstance(record.get("tag"), str) or not record["tag"]:
            raise malformed()
        canonical = record["tag"]
        category = record.get("category")
        candidate = {
            "id": f"{provider}:{canonical}", "canonical": canonical, "displayText": canonical,
            "category": category if category in CATEGORIES else "Unknown",
            "source": {"provider": provider, "upstreamRevision": upstream_revision},
        }
        if query is not None:
            candidate["source"]["query"] = query
        for source, dest in (("cn_name", "translation"), ("alias_from", "aliasFrom"), ("wiki", "wiki")):
            if isinstance(record.get(source), str) and record[source]:
                candidate[dest] = record[source]
        if not related:
            if type(record.get("final_score")) in (float, int):
                candidate["score"] = record["final_score"]
            if type(record.get("count")) is int:
                candidate["count"] = record["count"]
        items.setdefault(canonical, candidate)
    page = {"items": list(items.values()), "moreAvailable": False}
    if isinstance(data.get("keywords"), list) and all(isinstance(keyword, str) for keyword in data["keywords"]):
        page["keywords"] = data["keywords"]
    if isinstance(data.get("corrections"), dict):
        page["corrections"] = {key: value for key, value in data["corrections"].items() if isinstance(value, str)}
    return page


def register_integration_routes(server, data_root):
    from .semantic_install import REVISION, SERVICE

    manager = None
    web_dir = SERVICE.parents[1] / "web" / "assets"

    def semantic():
        nonlocal manager
        if manager is None:
            manager = SemanticManager(data_root() / "integrations" / "semantic")
        return manager

    async def cleanup(_):
        if manager is not None:
            await manager.close()

    async def status(_):
        dictionary = any(web_dir.glob("tags-*.json")) if web_dir.is_dir() else False
        return {
            "providers": [
                {"id": "keyword", "state": "ready" if dictionary else "not_installed",
                 "capabilities": ["search"]},
                semantic().status(),
            ],
        }, 200

    async def install(request):
        await json_request(request)
        return await semantic().install(), 202

    async def start(request):
        await json_request(request)
        data = await semantic().start()
        return data, 202 if data["state"] == "loading" else 200

    async def stop(request):
        await json_request(request)
        return await semantic().stop(), 200

    async def settings(_):
        return {"port": semantic().port}, 200

    async def set_settings(request):
        body = await json_request(request)
        port = body.get("port")
        if type(port) is not int or not 1024 <= port <= 65535:
            raise invalid("端口须介于 1024 到 65535。")
        return await semantic().set_port(port), 200

    async def search(request):
        return await discover(request, related=False)

    async def related(request):
        return await discover(request, related=True)

    async def discover(request, *, related):
        body = await json_request(request)
        payload = adapt_query(body, related=related)
        result = await semantic().query("/related" if related else "/search", payload)
        return adapt_candidates(result, related=related, upstream_revision=REVISION,
                                query=payload.get("query")), 200

    def result_handler(handler):
        async def respond(request):
            try:
                data, status = await handler(request)
                return web.json_response({"ok": True, "data": data}, status=status)
            except IntegrationError as error:
                LOGGER.info("Prompt IDE integration %s failed with %s", handler.__name__, error.error["code"])
                return web.json_response({"ok": False, "error": error.error}, status=error.status)
            except (OSError, json.JSONDecodeError):
                LOGGER.warning("Prompt IDE integration %s could not read local data", handler.__name__)
                return web.json_response({
                    "ok": False, "error": {"code": "PROVIDER_UNAVAILABLE", "message": "暂时无法访问集成数据。",
                                            "retryable": True},
                }, status=503)
        return respond

    server.app.on_cleanup.append(cleanup)
    for method, path, handler in (
        ("GET", "/status", status),
        ("POST", "/semantic/install", install), ("POST", "/semantic/start", start),
        ("POST", "/semantic/stop", stop), ("GET", "/semantic/settings", settings),
        ("POST", "/semantic/settings", set_settings),
        ("POST", "/search", search), ("POST", "/related", related),
    ):
        server.routes.route(method, PREFIX + path)(result_handler(handler))

"""Same-origin Prompt IDE library endpoints."""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable
from functools import wraps

from aiohttp import web

from .._types import JsonObject, RouteServerProtocol, is_json_dict
from ..storage import StorageError
from . import bindings, repository

_STATUS: dict[str, int] = {
    "INVALID_ID": 400, "INVALID_JSON": 400, "INVALID_CURSOR": 400, "INVALID_QUERY": 400,
    "INVALID_DOCUMENT": 422, "INVALID_ASSET": 422, "NOT_FOUND": 404,
    "REVISION_MISMATCH": 412, "PRECONDITION_REQUIRED": 428,
    "RESTORE_TARGET_EXISTS": 409, "PAYLOAD_TOO_LARGE": 413, "STORAGE_FAILED": 500,
}

type RouteHandler = Callable[[web.Request], Awaitable[web.Response]]


def result(data: object, *, status: int = 200, revision: str | None = None) -> web.Response:
    headers = {"ETag": f'"{revision}"'} if revision else None
    return web.json_response({"ok": True, "data": data}, status=status, headers=headers)


def failure(error: StorageError) -> web.Response:
    body: JsonObject = {"code": error.code, "message": error.message, "retryable": error.retryable}
    if error.details:
        body["details"] = error.details
    return web.json_response({"ok": False, "error": body}, status=_STATUS.get(error.code, 500))


def endpoint(callback: RouteHandler) -> RouteHandler:
    @wraps(callback)
    async def handle(request: web.Request) -> web.Response:
        try:
            return await callback(request)
        except StorageError as error:
            return failure(error)
        except (OSError, ValueError, TypeError) as error:
            logging.exception("Prompt IDE library request failed")
            return failure(StorageError("STORAGE_FAILED", "无法完成库操作。", {"reason": str(error)}, True))

    return handle


async def body(request: web.Request, limit: int = 8 * 1024 * 1024) -> JsonObject:
    if request.content_length is not None and request.content_length > limit:
        raise StorageError("PAYLOAD_TOO_LARGE", "请求超出大小限制。", {"limit": limit})
    buffer = bytearray()
    async for chunk in request.content.iter_chunked(64 * 1024):
        if len(buffer) + len(chunk) > limit:
            raise StorageError("PAYLOAD_TOO_LARGE", "请求超出大小限制。", {"limit": limit})
        buffer.extend(chunk)
    try:
        value: object = json.loads(buffer.decode("utf-8"))
        if not is_json_dict(value):
            raise ValueError("JSON object required")
        return value
    except (ValueError, RecursionError) as error:
        raise StorageError("INVALID_JSON", "请求需要一个有效的 UTF-8 JSON 对象。") from error


def conditions(request: web.Request, *, allow_create: bool) -> tuple[str | None, bool]:
    update = request.headers.get("If-Match")
    create = request.headers.get("If-None-Match")
    if allow_create and create == "*" and update is None:
        return None, True
    if update is not None and create is None and len(update) > 2 and update[0] == '"' and update[-1] == '"' and '"' not in update[1:-1]:
        return update[1:-1], False
    raise StorageError("PRECONDITION_REQUIRED", "请使用当前记录的 ETag，或明确新建记录。")


def _revision(record: JsonObject) -> str | None:
    revision = record.get("revision")
    return revision if isinstance(revision, str) else None


def _register_collection_routes(server: RouteServerProtocol, collection: str, item_kind: repository.RecordKind) -> None:
    path = f"/prompt-ide/{collection}"

    @endpoint
    async def list_items(request: web.Request) -> web.Response:
        return result(await repository.list_records(item_kind, request.query))

    @endpoint
    async def get_item(request: web.Request) -> web.Response:
        record = await repository.read(item_kind, request.match_info["id"])
        return result(record, revision=_revision(record))

    @endpoint
    async def put_item(request: web.Request) -> web.Response:
        revision, create = conditions(request, allow_create=True)
        record = await repository.save(item_kind, request.match_info["id"], await body(request), revision, create)
        return result(record, status=201 if create else 200, revision=_revision(record))

    @endpoint
    async def delete_item(request: web.Request) -> web.Response:
        revision, _ = conditions(request, allow_create=False)
        if revision is None:
            raise StorageError("PRECONDITION_REQUIRED", "请使用当前记录的 ETag，或明确新建记录。")
        return result(await repository.stores[item_kind].trash(request.match_info["id"], revision))

    server.routes.get(path)(list_items)
    server.routes.get(path + "/{id}")(get_item)
    server.routes.put(path + "/{id}")(put_item)
    server.routes.delete(path + "/{id}")(delete_item)


def register_library_routes(server: RouteServerProtocol) -> None:
    _register_collection_routes(server, "assets", "asset")
    _register_collection_routes(server, "works", "work")

    @endpoint
    async def restore_item(request: web.Request) -> web.Response:
        return result(await repository.restore(request.match_info["undoToken"]))

    @endpoint
    async def export_items(request: web.Request) -> web.Response:
        return result(await repository.export_bundle(await body(request, 32 * 1024 * 1024)))

    @endpoint
    async def import_items(request: web.Request) -> web.Response:
        return result(await repository.import_bundle(await body(request, 32 * 1024 * 1024)))

    @endpoint
    async def get_binding(request: web.Request) -> web.Response:
        record = await bindings.read_binding(
            request.query.get("workflowId", ""),
            request.query.get("nodeLocatorId", ""),
        )
        return result(record, revision=_revision(record))

    @endpoint
    async def put_binding(request: web.Request) -> web.Response:
        record = await bindings.save_binding(await body(request, 16 * 1024 * 1024))
        return result(record, revision=_revision(record))

    @endpoint
    async def remove_binding(request: web.Request) -> web.Response:
        return result(
            await bindings.delete_binding(
                request.query.get("workflowId", ""),
                request.query.get("nodeLocatorId", ""),
            )
        )

    server.routes.post("/prompt-ide/trash/{undoToken}/restore")(restore_item)
    server.routes.post("/prompt-ide/library/export")(export_items)
    server.routes.post("/prompt-ide/library/import")(import_items)
    server.routes.get("/prompt-ide/bindings")(get_binding)
    server.routes.put("/prompt-ide/bindings")(put_binding)
    server.routes.delete("/prompt-ide/bindings")(remove_binding)

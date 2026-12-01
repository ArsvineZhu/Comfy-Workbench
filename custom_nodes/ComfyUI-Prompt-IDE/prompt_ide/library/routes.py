"""Same-origin Prompt IDE library endpoints."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from functools import wraps

from aiohttp import web

from .._types import JsonObject, RouteServerProtocol
from ..http import ok_response, read_json_object, storage_error_response
from ..storage import StorageError
from . import bindings, repository

type RouteHandler = Callable[[web.Request], Awaitable[web.Response]]


def _endpoint(callback: RouteHandler) -> RouteHandler:
    @wraps(callback)
    async def handle(request: web.Request) -> web.Response:
        try:
            return await callback(request)
        except StorageError as error:
            return storage_error_response(error)
        except (OSError, ValueError, TypeError) as error:
            logging.exception("Prompt IDE library request failed")
            return storage_error_response(
                StorageError("STORAGE_FAILED", "无法完成库操作。", {"reason": str(error)}, True)
            )

    return handle


def _conditions(request: web.Request, *, allow_create: bool) -> tuple[str | None, bool]:
    update = request.headers.get("If-Match")
    create = request.headers.get("If-None-Match")
    if allow_create and create == "*" and update is None:
        return None, True
    if (
        update is not None
        and create is None
        and len(update) > 2
        and update[0] == '"'
        and update[-1] == '"'
        and '"' not in update[1:-1]
    ):
        return update[1:-1], False
    raise StorageError("PRECONDITION_REQUIRED", "请使用当前记录的 ETag，或明确新建记录。")


def _revision(record: JsonObject) -> str | None:
    revision = record.get("revision")
    return revision if isinstance(revision, str) else None


def _register_collection_routes(server: RouteServerProtocol, collection: str, item_kind: repository.RecordKind) -> None:
    path = f"/prompt-ide/{collection}"

    @_endpoint
    async def list_items(request: web.Request) -> web.Response:
        return ok_response(await repository.list_records(item_kind, request.query))

    @_endpoint
    async def get_item(request: web.Request) -> web.Response:
        record = await repository.read(item_kind, request.match_info["id"])
        return ok_response(record, revision=_revision(record))

    @_endpoint
    async def put_item(request: web.Request) -> web.Response:
        revision, create = _conditions(request, allow_create=True)
        payload = await read_json_object(request)
        record = await repository.save(item_kind, request.match_info["id"], payload, revision, create)
        return ok_response(record, status=201 if create else 200, revision=_revision(record))

    @_endpoint
    async def delete_item(request: web.Request) -> web.Response:
        revision, _ = _conditions(request, allow_create=False)
        if revision is None:
            raise StorageError("PRECONDITION_REQUIRED", "请使用当前记录的 ETag，或明确新建记录。")
        return ok_response(await repository.trash(item_kind, request.match_info["id"], revision))

    server.routes.get(path)(list_items)
    server.routes.get(path + "/{id}")(get_item)
    server.routes.put(path + "/{id}")(put_item)
    server.routes.delete(path + "/{id}")(delete_item)


def register_library_routes(server: RouteServerProtocol) -> None:
    _register_collection_routes(server, "assets", "asset")
    _register_collection_routes(server, "works", "work")

    @_endpoint
    async def restore_item(request: web.Request) -> web.Response:
        return ok_response(await repository.restore(request.match_info["undoToken"]))

    @_endpoint
    async def export_items(request: web.Request) -> web.Response:
        return ok_response(await repository.export_bundle(await read_json_object(request, limit=32 * 1024 * 1024)))

    @_endpoint
    async def import_items(request: web.Request) -> web.Response:
        return ok_response(await repository.import_bundle(await read_json_object(request, limit=32 * 1024 * 1024)))

    @_endpoint
    async def get_binding(request: web.Request) -> web.Response:
        record = await bindings.read_binding(
            request.query.get("workflowId", ""),
            request.query.get("nodeLocatorId", ""),
        )
        return ok_response(record, revision=_revision(record))

    @_endpoint
    async def put_binding(request: web.Request) -> web.Response:
        record = await bindings.save_binding(await read_json_object(request, limit=16 * 1024 * 1024))
        return ok_response(record, revision=_revision(record))

    @_endpoint
    async def remove_binding(request: web.Request) -> web.Response:
        return ok_response(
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

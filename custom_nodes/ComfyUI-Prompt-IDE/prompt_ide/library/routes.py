"""Same-origin Prompt IDE library endpoints."""

from functools import wraps
import json
import logging

from aiohttp import web

from ..storage import StorageError
from . import repository


_STATUS = {
    "INVALID_ID": 400, "INVALID_JSON": 400, "INVALID_CURSOR": 400, "INVALID_QUERY": 400,
    "INVALID_DOCUMENT": 422, "INVALID_ASSET": 422, "NOT_FOUND": 404,
    "REVISION_MISMATCH": 412, "PRECONDITION_REQUIRED": 428,
    "RESTORE_TARGET_EXISTS": 409, "PAYLOAD_TOO_LARGE": 413, "STORAGE_FAILED": 500,
}


def result(data, *, status: int = 200, revision: str | None = None) -> web.Response:
    headers = {"ETag": f'"{revision}"'} if revision else None
    return web.json_response({"ok": True, "data": data}, status=status, headers=headers)


def failure(error: StorageError) -> web.Response:
    body = {"code": error.code, "message": error.message, "retryable": error.retryable}
    if error.details:
        body["details"] = error.details
    return web.json_response({"ok": False, "error": body}, status=_STATUS.get(error.code, 500))


def endpoint(callback):
    @wraps(callback)
    async def handle(request: web.Request):
        try:
            return await callback(request)
        except StorageError as error:
            return failure(error)
        except (OSError, ValueError, TypeError) as error:
            logging.exception("Prompt IDE library request failed")
            return failure(StorageError("STORAGE_FAILED", "无法完成库操作。", {"reason": str(error)}, True))
    return handle


async def body(request: web.Request, limit: int = 8 * 1024 * 1024) -> dict:
    if request.content_length is not None and request.content_length > limit:
        raise StorageError("PAYLOAD_TOO_LARGE", "请求超出大小限制。", {"limit": limit})
    buffer = bytearray()
    async for chunk in request.content.iter_chunked(64 * 1024):
        if len(buffer) + len(chunk) > limit:
            raise StorageError("PAYLOAD_TOO_LARGE", "请求超出大小限制。", {"limit": limit})
        buffer.extend(chunk)
    try:
        value = json.loads(buffer.decode("utf-8"))
        if not isinstance(value, dict):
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


def register_library_routes(server) -> None:
    for collection, kind in (("assets", "asset"), ("works", "work")):
        path = f"/prompt-ide/{collection}"

        @endpoint
        async def list_items(request, item_kind=kind):
            return result(await repository.list_records(item_kind, request.query))

        @endpoint
        async def get_item(request, item_kind=kind):
            record = await repository.read(item_kind, request.match_info["id"])
            return result(record, revision=record["revision"])

        @endpoint
        async def put_item(request, item_kind=kind):
            revision, create = conditions(request, allow_create=True)
            record = await repository.save(item_kind, request.match_info["id"], await body(request), revision, create)
            return result(record, status=201 if create else 200, revision=record["revision"])

        @endpoint
        async def delete_item(request, item_kind=kind):
            revision, _ = conditions(request, allow_create=False)
            return result(await repository.stores[item_kind].trash(request.match_info["id"], revision))

        server.routes.get(path)(list_items)
        server.routes.get(path + "/{id}")(get_item)
        server.routes.put(path + "/{id}")(put_item)
        server.routes.delete(path + "/{id}")(delete_item)

    @server.routes.post("/prompt-ide/trash/{undoToken}/restore")
    @endpoint
    async def restore_item(request):
        return result(await repository.restore(request.match_info["undoToken"]))

    @server.routes.post("/prompt-ide/library/export")
    @endpoint
    async def export_items(request):
        return result(await repository.export_bundle(await body(request, 32 * 1024 * 1024)))

    @server.routes.post("/prompt-ide/library/import")
    @endpoint
    async def import_items(request):
        return result(await repository.import_bundle(await body(request, 32 * 1024 * 1024)))

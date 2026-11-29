from __future__ import annotations

import base64
import binascii
import json
from collections.abc import Awaitable, Callable, Mapping
from functools import wraps

from aiohttp import web

from .._types import HistoryServerProtocol, JsonObject, is_json_dict, is_object_list
from ..library.routes import failure, result
from ..storage import StorageError
from ..workflow_modes import WorkflowModeError
from .reconcile import RunReconciler
from .repository import prepare_run, record_submission, scan_runs, summary

PREFIX = "/prompt-ide/runs"
MAX_RUN_BODY = 32 * 1024 * 1024

type RouteHandler = Callable[[web.Request], Awaitable[web.Response]]


def error_result(code: str, message: str, status: int, details: JsonObject | None = None) -> web.Response:
    error: JsonObject = {"code": code, "message": message, "retryable": False}
    if details is not None:
        error["details"] = details
    return web.json_response({"ok": False, "error": error}, status=status)


async def json_body(request: web.Request) -> JsonObject:
    if request.content_length is not None and request.content_length > MAX_RUN_BODY:
        raise web.HTTPRequestEntityTooLarge(max_size=MAX_RUN_BODY, actual_size=request.content_length)
    raw = bytearray()
    async for piece in request.content.iter_chunked(64 * 1024):
        raw.extend(piece)
        if len(raw) > MAX_RUN_BODY:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_RUN_BODY, actual_size=len(raw))
    parsed: object = json.loads(raw)
    if not is_json_dict(parsed):
        raise ValueError("JSON object required")
    return parsed


def endpoint(handler: RouteHandler) -> RouteHandler:
    @wraps(handler)
    async def guarded(request: web.Request) -> web.Response:
        try:
            return await handler(request)
        except (ValueError, UnicodeError, binascii.Error) as error:
            if isinstance(error, WorkflowModeError):
                return error_result(error.code, str(error), 422, {"field": error.field})
            return error_result("INVALID_JSON", "运行请求或分页参数无效。", 400)
        except web.HTTPRequestEntityTooLarge:
            return error_result("PAYLOAD_TOO_LARGE", "运行记录超过 32 MiB。", 413)
        except StorageError as error:
            if error.code == "RUN_ID_CONFLICT":
                return error_result(error.code, error.message, 409)
            if error.code == "INVALID_RUN":
                return error_result(error.code, error.message, 422)
            return failure(error)

    return guarded


def run_key(run: Mapping[str, object]) -> tuple[str, str]:
    created_at = run.get("createdAt")
    submission_id = run.get("submissionId")
    if not isinstance(created_at, str) or not isinstance(submission_id, str):
        raise StorageError("INVALID_RUN", "运行记录缺少排序字段。")
    return created_at, submission_id


def encode_cursor(run: Mapping[str, object]) -> str:
    return base64.urlsafe_b64encode(json.dumps(run_key(run)).encode()).decode()


def decode_cursor(value: str) -> tuple[str, str]:
    cursor: object = json.loads(base64.urlsafe_b64decode(value))
    if not is_object_list(cursor) or len(cursor) != 2:
        raise ValueError("Invalid cursor")
    first = cursor[0]
    second = cursor[1]
    if not isinstance(first, str) or not isinstance(second, str):
        raise ValueError("Invalid cursor")
    return first, second


def register_history_routes(server: HistoryServerProtocol) -> None:
    reconciler = RunReconciler(server)
    server.app.on_cleanup.append(reconciler.close)

    @endpoint
    async def prepare(request: web.Request) -> web.Response:
        run, created = await prepare_run(request.match_info["submission_id"], await json_body(request))
        reconciler.ensure()
        return result(run, status=201 if created else 200)

    @endpoint
    async def submission(request: web.Request) -> web.Response:
        body = await json_body(request)
        run = await record_submission(request.match_info["submission_id"], body)
        if body.get("kind") == "accepted":
            reconciler.accepted(run)
        reconciler.ensure()
        return result(run)

    @endpoint
    async def list_runs(request: web.Request) -> web.Response:
        reconciler.ensure()
        await reconciler.reconcile()
        scan = await scan_runs()
        runs = sorted(scan["objects"], key=run_key, reverse=True)
        cursor = request.query.get("cursor")
        if cursor:
            key = decode_cursor(cursor)
            runs = [run for run in runs if run_key(run) < key]
        limit = min(100, max(1, int(request.query.get("limit", "50"))))
        page = runs[:limit]
        return result({
            "items": [summary(run) for run in page],
            "nextCursor": encode_cursor(page[-1]) if len(runs) > limit and page else None,
            "unreadable": scan["unreadable"],
        })

    @endpoint
    async def reconcile(_request: web.Request) -> web.Response:
        reconciler.ensure()
        return result(await reconciler.summaries())

    @endpoint
    async def detail(request: web.Request) -> web.Response:
        runs = await reconciler.reconcile([request.match_info["submission_id"]])
        return result(runs[0])

    server.routes.put(PREFIX + "/{submission_id}")(prepare)
    server.routes.post(PREFIX + "/{submission_id}/submission")(submission)
    server.routes.get(PREFIX)(list_runs)
    server.routes.post(PREFIX + "/reconcile")(reconcile)
    server.routes.get(PREFIX + "/{submission_id}")(detail)

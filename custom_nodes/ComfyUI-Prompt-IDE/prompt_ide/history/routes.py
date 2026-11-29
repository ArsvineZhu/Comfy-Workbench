import base64
import binascii
import json

from aiohttp import web

from ..library.routes import result, failure
from ..storage import StorageError
from ..workflow_modes import WorkflowModeError
from .reconcile import RunReconciler
from .repository import prepare_run, record_submission, scan_runs, summary

PREFIX = "/prompt-ide/runs"
MAX_RUN_BODY = 32 * 1024 * 1024


def error_result(code, message, status, details=None):
    error = {"code": code, "message": message, "retryable": False}
    if details is not None:
        error["details"] = details
    return web.json_response({"ok": False, "error": error}, status=status)


async def json_body(request):
    if request.content_length is not None and request.content_length > MAX_RUN_BODY:
        raise web.HTTPRequestEntityTooLarge(max_size=MAX_RUN_BODY, actual_size=request.content_length)
    raw = bytearray()
    async for piece in request.content.iter_chunked(64 * 1024):
        raw.extend(piece)
        if len(raw) > MAX_RUN_BODY:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_RUN_BODY, actual_size=len(raw))
    return json.loads(raw)


def endpoint(handler):
    async def guarded(request):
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


def run_key(run):
    return run["createdAt"], run["submissionId"]


def encode_cursor(run):
    return base64.urlsafe_b64encode(json.dumps(run_key(run)).encode()).decode()


def decode_cursor(value):
    cursor = json.loads(base64.urlsafe_b64decode(value))
    if not isinstance(cursor, list) or len(cursor) != 2 or not all(isinstance(x, str) for x in cursor):
        raise ValueError("Invalid cursor")
    return tuple(cursor)


def register_history_routes(server):
    reconciler = RunReconciler(server)
    server.app.on_cleanup.append(reconciler.close)

    @server.routes.put(PREFIX + "/{submission_id}")
    @endpoint
    async def prepare(request):
        run, created = await prepare_run(request.match_info["submission_id"], await json_body(request))
        reconciler.ensure()
        return result(run, status=201 if created else 200)

    @server.routes.post(PREFIX + "/{submission_id}/submission")
    @endpoint
    async def submission(request):
        body = await json_body(request)
        run = await record_submission(request.match_info["submission_id"], body)
        if body.get("kind") == "accepted":
            reconciler.accepted(run)
        reconciler.ensure()
        return result(run)

    @server.routes.get(PREFIX)
    @endpoint
    async def list_runs(request):
        reconciler.ensure()
        await reconciler.reconcile()
        scan = await scan_runs()
        runs = sorted(scan["objects"], key=run_key, reverse=True)
        cursor = request.query.get("cursor")
        if cursor:
            key = decode_cursor(cursor)
            runs = [run for run in runs if run_key(run) < key]
        limit = min(100, max(1, int(request.query.get("limit", 50))))
        page = runs[:limit]
        return result({
            "items": [summary(run) for run in page],
            "nextCursor": encode_cursor(page[-1]) if len(runs) > limit else None,
            "unreadable": scan["unreadable"],
        })

    @server.routes.post(PREFIX + "/reconcile")
    @endpoint
    async def reconcile(_request):
        reconciler.ensure()
        return result(await reconciler.summaries())

    @server.routes.get(PREFIX + "/{submission_id}")
    @endpoint
    async def detail(request):
        runs = await reconciler.reconcile([request.match_info["submission_id"]])
        return result(runs[0])

"""HTTP routes for Prompt IDE run preparation, submission tracking, and reconciliation."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from functools import wraps

from aiohttp import web

from .._types import HistoryServerProtocol
from ..http import error_response, ok_response, read_json_object, storage_error_response
from ..storage import StorageError
from ..workflow_modes import WorkflowModeError
from .reconcile import RunReconciler
from .repository import paginate_runs, prepare_run, record_submission, scan_runs

PREFIX = "/prompt-ide/runs"
MAX_RUN_BODY = 32 * 1024 * 1024

type RouteHandler = Callable[[web.Request], Awaitable[web.Response]]


def _endpoint(handler: RouteHandler) -> RouteHandler:
    @wraps(handler)
    async def guarded(request: web.Request) -> web.Response:
        try:
            return await handler(request)
        except WorkflowModeError as error:
            return error_response(error.code, str(error), status=422, details={"field": error.field})
        except StorageError as error:
            return storage_error_response(error)

    return guarded


def register_history_routes(server: HistoryServerProtocol) -> None:
    reconciler = RunReconciler(server)
    server.app.on_cleanup.append(reconciler.close)

    @_endpoint
    async def prepare(request: web.Request) -> web.Response:
        payload = await read_json_object(request, limit=MAX_RUN_BODY, too_large_message="运行记录超过 32 MiB。")
        run, created = await prepare_run(request.match_info["submission_id"], payload)
        reconciler.ensure()
        return ok_response(run, status=201 if created else 200)

    @_endpoint
    async def submission(request: web.Request) -> web.Response:
        body = await read_json_object(request, limit=MAX_RUN_BODY, too_large_message="运行记录超过 32 MiB。")
        run = await record_submission(request.match_info["submission_id"], body)
        if body.get("kind") == "accepted":
            reconciler.accepted(run)
        reconciler.ensure()
        return ok_response(run)

    @_endpoint
    async def list_runs(request: web.Request) -> web.Response:
        reconciler.ensure()
        _ = await reconciler.reconcile()
        return ok_response(paginate_runs(await scan_runs(), request.query))

    @_endpoint
    async def reconcile(_request: web.Request) -> web.Response:
        reconciler.ensure()
        return ok_response(await reconciler.summaries())

    @_endpoint
    async def detail(request: web.Request) -> web.Response:
        runs = await reconciler.reconcile([request.match_info["submission_id"]])
        return ok_response(runs[0])

    server.routes.put(PREFIX + "/{submission_id}")(prepare)
    server.routes.post(PREFIX + "/{submission_id}/submission")(submission)
    server.routes.get(PREFIX)(list_runs)
    server.routes.post(PREFIX + "/reconcile")(reconcile)
    server.routes.get(PREFIX + "/{submission_id}")(detail)

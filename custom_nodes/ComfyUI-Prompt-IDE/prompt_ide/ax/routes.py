"""HTTP and WebSocket endpoints for external AX agent collaboration."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from functools import wraps
from pathlib import Path

from aiohttp import web

from .._types import AppRouteServerProtocol, JsonObject, is_json_dict
from ..history.repository import paginate_runs, read_run, scan_runs, summary
from ..http import error_response, ok_response, read_json_object, storage_error_response
from ..library import repository as library_repo
from ..storage import StorageError
from .hub import AxBridgeHub, AxRpcError
from .policy import AxPolicyStore
from .redaction import IMAGE_SUFFIXES, RedactionMatcher, redact_rpc_payload, redact_work_record
from .run_redaction import redact_run_detail, redact_run_summary
from .ws import make_ax_ws_handler

PREFIX = "/prompt-ide/ax"

type RouteHandler = Callable[[web.Request], Awaitable[web.StreamResponse]]


def _folder_directory(folder_type: str) -> Path:
    import folder_paths

    if folder_type == "output":
        return Path(folder_paths.get_output_directory())
    if folder_type == "input":
        return Path(folder_paths.get_input_directory())
    if folder_type == "temp":
        return Path(folder_paths.get_temp_directory())
    raise ValueError(f"Unsupported folder type: {folder_type}")


def _command_status(code: str) -> int:
    if code == "REDACTED_TARGET":
        return 403
    if code in {"TARGET_MISSING", "NOT_FOUND"}:
        return 404
    if code in {"LOCKED_TARGET", "HOST_INPUT_CHANGED", "REVISION_MISMATCH"}:
        return 409
    return 422


def _resolve_safe_image(folder_type: str, subfolder: str, filename: str) -> Path:
    if folder_type not in {"output", "input", "temp"}:
        raise AxRpcError("INVALID_IMAGE_REQUEST", "图片目录类型无效。", 400)
    if not filename or filename.strip() != filename:
        raise AxRpcError("INVALID_IMAGE_REQUEST", "缺少有效的文件名。", 400)

    rel_sub = Path(subfolder) if subfolder else Path()
    rel_file = Path(filename)
    if rel_sub.is_absolute() or rel_file.is_absolute() or ".." in rel_sub.parts or ".." in rel_file.parts:
        raise AxRpcError("INVALID_IMAGE_REQUEST", "路径包含非法越界片段。", 400)
    if len(rel_file.parts) != 1 or rel_file.suffix.lower() not in IMAGE_SUFFIXES:
        raise AxRpcError("INVALID_IMAGE_REQUEST", "不支持的图片路径或格式。", 400)

    base = _folder_directory(folder_type).resolve()
    target = (base / rel_sub / rel_file).resolve()
    if not target.is_relative_to(base):
        raise AxRpcError("INVALID_IMAGE_REQUEST", "图片路径越界。", 403)
    if not target.is_file():
        raise AxRpcError("NOT_FOUND", "找不到指定的图片文件。", 404)
    return target


def _unwrap_rpc_reply(reply: JsonObject) -> object:
    if not reply.get("ok"):
        error = reply.get("error")
        if is_json_dict(error):
            code = str(error.get("code", "RPC_FAILED"))
            message = str(error.get("message", "执行 AX 操作失败。"))
            raise AxRpcError(code, message, _command_status(code))
        raise AxRpcError("RPC_FAILED", "执行 AX 操作失败。", 500)
    return reply.get("data")


def _extract_command_response(
    data: object,
    *,
    default_code: str = "INVALID_DOCUMENT",
    default_message: str = "无法应用该修改。",
) -> web.Response:
    if is_json_dict(data) and data.get("ok") is False:
        reason = data.get("reason")
        err_obj = reason if is_json_dict(reason) else data.get("error")
        if is_json_dict(err_obj):
            code = str(err_obj.get("code", default_code))
            message = str(err_obj.get("message", default_message))
            return error_response(code, message, status=_command_status(code), details=err_obj)
        if isinstance(err_obj, str):
            return error_response("INVALID_YAML", err_obj, status=422)
        return error_response(default_code, default_message, status=_command_status(default_code))
    return ok_response(data)


def register_ax_routes(server: AppRouteServerProtocol, data_root: Callable[[], Path]) -> AxBridgeHub:
    policy = AxPolicyStore(data_root)
    hub = AxBridgeHub(policy)
    server.app.on_cleanup.append(hub.close)

    def matcher() -> RedactionMatcher:
        catalog = policy.nsfw_catalog()
        if policy.access_mode == "full-access":
            return RedactionMatcher.nsfw_only(catalog)
        return RedactionMatcher(
            policy.patterns(),
            redact_model_triggers=policy.redact_model_triggers(),
            nsfw_catalog=catalog,
        )

    def redact_reply(data: object) -> object:
        return redact_rpc_payload(data, matcher())

    def require_ax_enabled() -> None:
        if policy.access_mode == "off":
            raise AxRpcError("AX_DISABLED", "AX 协作模式未开启，请先在 Prompt IDE 界面开启 AX 模式。", 403)

    def guarded(handler: RouteHandler) -> RouteHandler:
        @wraps(handler)
        async def wrapper(request: web.Request) -> web.StreamResponse:
            try:
                return await handler(request)
            except AxRpcError as error:
                return error_response(error.code, error.message, status=error.status, details=error.details)
            except StorageError as error:
                return storage_error_response(error)
            except ValueError as error:
                return error_response("INVALID_REQUEST", str(error) or "请求参数无效。", status=400)

        return wrapper

    async def status(_request: web.Request) -> web.Response:
        data: JsonObject = {
            **policy.public_status(),
            "connectedSessions": hub.connected_count(),
            "activeSessionId": hub.active_session_id(),
            "endpoints": {
                "state": f"{PREFIX}/state",
                "yaml": f"{PREFIX}/yaml",
                "command": f"{PREFIX}/command",
                "undo": f"{PREFIX}/undo",
                "redo": f"{PREFIX}/redo",
                "save": f"{PREFIX}/save",
                "selectGroup": f"{PREFIX}/select-group",
                "importYaml": f"{PREFIX}/import-yaml",
                "works": f"{PREFIX}/works",
                "runs": f"{PREFIX}/runs",
                "image": f"{PREFIX}/image",
            },
        }
        return ok_response(data)

    @guarded
    async def state(request: web.Request) -> web.Response:
        require_ax_enabled()
        sid = request.query.get("sessionId")
        try:
            data = _unwrap_rpc_reply(await hub.rpc("getState", {}, session_id=sid))
            if data is None:
                raise AxRpcError("NO_ACTIVE_SESSION", "当前没有活跃的编辑器文档。", 503)
            if is_json_dict(data):
                active_sid = sid or hub.active_session_id()
                if active_sid:
                    hub.update_state(active_sid, data)
            return ok_response(data)
        except AxRpcError as error:
            cached = hub.cached_state(sid) if error.code == "RPC_TIMEOUT" else None
            if cached is not None:
                return ok_response(cached)
            raise

    @guarded
    async def export_yaml(request: web.Request) -> web.Response:
        require_ax_enabled()
        sid = request.query.get("sessionId")
        return ok_response(_unwrap_rpc_reply(await hub.rpc("exportYaml", {}, session_id=sid)))

    @guarded
    async def command(request: web.Request) -> web.Response:
        require_ax_enabled()
        payload = await read_json_object(request)
        cmd = payload.get("command")
        if not is_json_dict(cmd):
            raise AxRpcError("INVALID_REQUEST", "请求必须包含 command 对象。", 400)
        if cmd.get("type") == "set-redacted":
            raise AxRpcError("REDACTED_TARGET", "外部 Agent 不能修改保密标记。", 403)
        sid = request.query.get("sessionId")
        return _extract_command_response(
            redact_reply(_unwrap_rpc_reply(await hub.rpc("dispatch", {"command": cmd}, session_id=sid)))
        )

    @guarded
    async def undo(request: web.Request) -> web.Response:
        require_ax_enabled()
        sid = request.query.get("sessionId")
        return _extract_command_response(_unwrap_rpc_reply(await hub.rpc("undo", {}, session_id=sid)))

    @guarded
    async def redo(request: web.Request) -> web.Response:
        require_ax_enabled()
        sid = request.query.get("sessionId")
        return _extract_command_response(_unwrap_rpc_reply(await hub.rpc("redo", {}, session_id=sid)))

    @guarded
    async def save(request: web.Request) -> web.Response:
        require_ax_enabled()
        sid = request.query.get("sessionId")
        return _extract_command_response(redact_reply(_unwrap_rpc_reply(await hub.rpc("save", {}, session_id=sid))))

    @guarded
    async def select_group(request: web.Request) -> web.Response:
        require_ax_enabled()
        payload = await read_json_object(request)
        group_id = payload.get("groupId")
        if not isinstance(group_id, str) or not group_id.strip():
            raise AxRpcError("INVALID_REQUEST", "缺少有效的 groupId。", 400)
        params: JsonObject = {"groupId": group_id}
        polarity = payload.get("polarity")
        if polarity in {"positive", "negative"}:
            params["polarity"] = polarity
        sid = request.query.get("sessionId")
        data = _unwrap_rpc_reply(await hub.rpc("selectGroup", params, session_id=sid))
        return _extract_command_response(
            data,
            default_code="TARGET_MISSING",
            default_message="找不到指定的提示词分组。",
        )

    @guarded
    async def import_yaml(request: web.Request) -> web.Response:
        require_ax_enabled()
        payload = await read_json_object(request)
        yaml_text = payload.get("yaml")
        if not isinstance(yaml_text, str):
            raise AxRpcError("INVALID_REQUEST", "请求必须包含 yaml 字符串。", 400)
        mode = "new" if payload.get("mode") == "new" else "replace"
        sid = request.query.get("sessionId")
        data = _unwrap_rpc_reply(await hub.rpc("importYaml", {"yaml": yaml_text, "mode": mode}, session_id=sid))
        return _extract_command_response(redact_reply(data))

    @guarded
    async def list_works(request: web.Request) -> web.Response:
        require_ax_enabled()
        return ok_response(await library_repo.list_records("work", request.query))

    @guarded
    async def get_work(request: web.Request) -> web.Response:
        require_ax_enabled()
        record = await library_repo.read("work", request.match_info["id"])
        return ok_response(redact_work_record(record, matcher()))

    @guarded
    async def list_runs(request: web.Request) -> web.Response:
        require_ax_enabled()
        allow_images = policy.access_mode == "full-access"
        return ok_response(
            paginate_runs(
                await scan_runs(),
                request.query,
                transform=lambda run: redact_run_summary(summary(run), allow_images=allow_images),
            )
        )

    @guarded
    async def get_run(request: web.Request) -> web.Response:
        require_ax_enabled()
        record = await read_run(request.match_info["id"])
        allow_images = policy.access_mode == "full-access"
        return ok_response(redact_run_detail(record, matcher(), allow_images=allow_images))

    @guarded
    async def get_image(request: web.Request) -> web.StreamResponse:
        require_ax_enabled()
        if policy.access_mode != "full-access":
            raise AxRpcError(
                "IMAGE_ACCESS_DENIED",
                "图片默认禁止读取，需用户在浏览器开启完全访问模式。",
                403,
            )
        target = _resolve_safe_image(
            request.query.get("type", "output"),
            request.query.get("subfolder", ""),
            request.query.get("filename", ""),
        )
        return web.FileResponse(target)

    server.routes.get(PREFIX + "/ws")(make_ax_ws_handler(hub, policy))
    server.routes.get(PREFIX + "/status")(status)
    server.routes.get(PREFIX + "/state")(state)
    server.routes.get(PREFIX + "/yaml")(export_yaml)
    server.routes.post(PREFIX + "/command")(command)
    server.routes.post(PREFIX + "/undo")(undo)
    server.routes.post(PREFIX + "/redo")(redo)
    server.routes.post(PREFIX + "/save")(save)
    server.routes.post(PREFIX + "/select-group")(select_group)
    server.routes.post(PREFIX + "/import-yaml")(import_yaml)
    server.routes.get(PREFIX + "/works")(list_works)
    server.routes.get(PREFIX + "/works/{id}")(get_work)
    server.routes.get(PREFIX + "/runs")(list_runs)
    server.routes.get(PREFIX + "/runs/{id}")(get_run)
    server.routes.get(PREFIX + "/image")(get_image)
    return hub

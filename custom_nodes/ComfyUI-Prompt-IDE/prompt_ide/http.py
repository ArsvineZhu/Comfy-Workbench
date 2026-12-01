"""Shared aiohttp JSON envelopes, bounded request body parsing, and strict cursor codecs."""

from __future__ import annotations

import base64
import binascii
import json

from aiohttp import web

from ._types import JsonObject, is_json_dict, is_object_list
from .storage import StorageError

STORAGE_ERROR_STATUS: dict[str, int] = {
    "INVALID_ID": 400,
    "INVALID_JSON": 400,
    "INVALID_CURSOR": 400,
    "INVALID_QUERY": 400,
    "NOT_FOUND": 404,
    "RESTORE_TARGET_EXISTS": 409,
    "RUN_ID_CONFLICT": 409,
    "REVISION_MISMATCH": 412,
    "PAYLOAD_TOO_LARGE": 413,
    "INVALID_DOCUMENT": 422,
    "INVALID_ASSET": 422,
    "INVALID_RUN": 422,
    "PRECONDITION_REQUIRED": 428,
    "STORAGE_FAILED": 500,
}


def ok_response(data: object, *, status: int = 200, revision: str | None = None) -> web.Response:
    headers = {"ETag": f'"{revision}"'} if revision else None
    return web.json_response({"ok": True, "data": data}, status=status, headers=headers)


def error_response(
    code: str,
    message: str,
    *,
    status: int,
    retryable: bool = False,
    details: JsonObject | None = None,
) -> web.Response:
    error: JsonObject = {"code": code, "message": message, "retryable": retryable}
    if details:
        error["details"] = details
    return web.json_response({"ok": False, "error": error}, status=status)


def storage_error_response(error: StorageError) -> web.Response:
    return error_response(
        error.code,
        error.message,
        status=STORAGE_ERROR_STATUS.get(error.code, 500),
        retryable=error.retryable,
        details=error.details or None,
    )


async def read_json_object(
    request: web.Request,
    *,
    limit: int = 8 * 1024 * 1024,
    require_json_content_type: bool = False,
    too_large_message: str = "请求超出大小限制。",
) -> JsonObject:
    if require_json_content_type and request.content_type != "application/json":
        raise StorageError("INVALID_JSON", "请求需要 JSON 对象。")
    if request.content_length is not None and request.content_length > limit:
        raise StorageError("PAYLOAD_TOO_LARGE", too_large_message, {"limit": limit})
    buffer = bytearray()
    async for chunk in request.content.iter_chunked(64 * 1024):
        if len(buffer) + len(chunk) > limit:
            raise StorageError("PAYLOAD_TOO_LARGE", too_large_message, {"limit": limit})
        buffer.extend(chunk)
    try:
        value: object = json.loads(buffer.decode("utf-8"))
        if not is_json_dict(value):
            raise ValueError("JSON object required")
        return value
    except (ValueError, UnicodeError, RecursionError) as error:
        raise StorageError("INVALID_JSON", "请求需要一个有效的 UTF-8 JSON 对象。") from error


def encode_cursor(pair: tuple[str, str]) -> str:
    return base64.urlsafe_b64encode(json.dumps(pair, separators=(",", ":")).encode("utf-8")).decode("ascii")


def decode_cursor(encoded: str) -> tuple[str, str]:
    try:
        value: object = json.loads(base64.b64decode(encoded, altchars=b"-_", validate=True))
        if not is_object_list(value) or len(value) != 2:
            raise ValueError("Invalid cursor shape")
        first, second = value[0], value[1]
        if not isinstance(first, str) or not isinstance(second, str):
            raise ValueError("Invalid cursor elements")
        return first, second
    except (ValueError, TypeError, binascii.Error) as error:
        raise StorageError("INVALID_CURSOR", "列表位置已失效，请从第一页重新加载。") from error

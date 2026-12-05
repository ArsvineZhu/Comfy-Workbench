"""Shared JSON typing primitives and API error types for Studio."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import TypeGuard, cast

type JsonObject = dict[str, object]
type JsonScalar = str | int | float | bool | None
type JsonValue = JsonScalar | Sequence[JsonValue] | Mapping[str, JsonValue]
type PromptNodeMap = dict[str, JsonObject]
type LinkEndpoint = tuple[str, int]
type ControlValue = str | int | float | bool


class StudioApiError(ValueError):
    """Structured error mapped cleanly to HTTP responses by the Studio server."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status: int = 400,
        details: JsonObject | None = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details: JsonObject = details or {}
        self.retryable = retryable

    def to_payload(self) -> JsonObject:
        return {
            "ok": False,
            "error": self.message,
            "code": self.code,
            "message": self.message,
            "details": self.details,
            "retryable": self.retryable,
        }


def is_raw_dict(value: object) -> TypeGuard[dict[object, object]]:
    return isinstance(value, dict)


def is_json_dict(value: object) -> TypeGuard[JsonObject]:
    return is_raw_dict(value) and all(isinstance(key, str) for key in value)


def is_object_list(value: object) -> TypeGuard[list[object]]:
    return isinstance(value, list)


def is_object_tuple(value: object) -> TypeGuard[tuple[object, ...]]:
    return isinstance(value, tuple)


def is_object_sequence(value: object) -> TypeGuard[Sequence[object]]:
    return isinstance(value, list | tuple)


def format_comfy_http_error(code: int, raw_detail: str) -> tuple[str, JsonObject]:
    parsed_dict: JsonObject | None = None
    try:
        decoded: object = json.loads(raw_detail)
        if is_json_dict(decoded):
            parsed_dict = decoded
    except ValueError:
        parsed_dict = None

    node_errors_list: list[JsonObject] = []
    if parsed_dict is not None:
        raw_node_errors = parsed_dict.get("node_errors")
        if is_json_dict(raw_node_errors):
            for nid, nerr in raw_node_errors.items():
                if not is_json_dict(nerr):
                    continue
                class_type = str(nerr.get("class_type") or "")
                errors = nerr.get("errors")
                if not is_object_list(errors):
                    continue
                for err in errors:
                    if not is_json_dict(err):
                        continue
                    node_errors_list.append(
                        {
                            "nodeId": str(nid),
                            "classType": class_type,
                            "type": str(err.get("type") or ""),
                            "message": str(err.get("message") or ""),
                            "details": str(err.get("details") or ""),
                        }
                    )

    summary = ""
    if node_errors_list:
        first = node_errors_list[0]
        cls = str(first["classType"] or "Node")
        nid = str(first["nodeId"])
        msg = str(first["message"] or first["type"] or "校验失败")
        det = str(first["details"])
        head = f"{cls}({nid}): {msg}" + (f" — {det}" if det else "")
        extra = f" (共 {len(node_errors_list)} 处节点错误)" if len(node_errors_list) > 1 else ""
        summary = f"ComfyUI 工作流校验失败: {head}{extra}"
    elif parsed_dict is not None and is_json_dict(parsed_dict.get("error")):
        err_obj = cast(JsonObject, parsed_dict["error"])
        msg = str(err_obj.get("message") or err_obj.get("type") or "").strip()
        det = str(err_obj.get("details") or "").strip()
        if msg or det:
            combined = f"{msg} — {det}" if (msg and det) else (msg or det)
            summary = f"ComfyUI 返回错误 ({code}): {combined}"

    if not summary:
        summary = f"ComfyUI 返回错误 ({code}): {raw_detail[:240]}"

    details: JsonObject = {
        "httpStatus": code,
        "comfyError": parsed_dict,
        "nodeErrors": node_errors_list,
        "rawDetail": raw_detail[:8000],
    }
    return summary, details

"""Shared document schema checks for JSON persistence."""

from __future__ import annotations

import json
import math
from collections.abc import Iterable
from functools import lru_cache
from pathlib import Path
from typing import Protocol, TypedDict

from jsonschema import Draft202012Validator, FormatChecker

from ._types import JsonObject, JsonValue, is_json_dict, is_object_list
from .storage import StorageError


class ValidationIssue(TypedDict):
    path: str
    message: str


class _ValidationErrorProtocol(Protocol):
    @property
    def absolute_path(self) -> Iterable[str | int]: ...

    @property
    def message(self) -> str: ...


class _ValidatorProtocol(Protocol):
    def iter_errors(self, instance: JsonValue) -> Iterable[_ValidationErrorProtocol]: ...


@lru_cache(maxsize=1)
def _validators() -> dict[str, _ValidatorProtocol]:
    raw_schema: object = json.loads(
        (Path(__file__).resolve().parents[1] / "contracts" / "document.schema.json").read_text(encoding="utf-8")
    )
    if not is_json_dict(raw_schema):
        raise RuntimeError("Invalid contracts/document.schema.json root")
    defs = raw_schema.get("$defs")
    if not is_json_dict(defs):
        raise RuntimeError("Invalid contracts/document.schema.json $defs")
    validators: dict[str, _ValidatorProtocol] = {}
    for name in defs:
        validator: _ValidatorProtocol = Draft202012Validator(
            {**raw_schema, "$ref": f"#/$defs/{name}"},
            format_checker=FormatChecker(),
        )
        validators[name] = validator
    return validators


def _path(parts: Iterable[str | int]) -> str:
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in parts)


def _to_json_value(raw: object) -> JsonValue:
    if raw is None or isinstance(raw, bool | int):
        return raw
    if isinstance(raw, str):
        _ = raw.encode("utf-8")
        return raw
    if isinstance(raw, float):
        if not math.isfinite(raw):
            raise ValueError("Non-finite float")
        return raw
    if is_object_list(raw):
        return [_to_json_value(item) for item in raw]
    if is_json_dict(raw):
        return {key: _to_json_value(item) for key, item in raw.items()}
    raise TypeError(f"Unsupported JSON type: {type(raw).__name__}")


def validate(value: object, definition: str) -> JsonObject:
    code = "INVALID_ASSET" if definition in {"PromptAsset", "AssetSnapshot", "StoredAsset"} else "INVALID_DOCUMENT"
    issues: list[ValidationIssue] = []
    json_value: JsonValue = None
    json_valid = False
    try:
        json_value = _to_json_value(value)
        json_valid = True
    except (ValueError, TypeError, UnicodeEncodeError, RecursionError):
        issues.append({"path": "", "message": "内容包含无效 Unicode 或 JSON 值。"})

    if json_valid:
        schema_issues: list[ValidationIssue] = [
            {"path": _path(error.absolute_path), "message": error.message}
            for error in _validators()[definition].iter_errors(json_value)
        ]
        issues = [*schema_issues, *issues]

    if issues or not is_json_dict(value):
        raise StorageError(code, "记录不符合文档格式。", {"issues": issues})
    return value

"""Shared document schema checks for JSON persistence."""

import json
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker

from ..storage import StorageError


_SCHEMA = json.loads((Path(__file__).parents[2] / "contracts" / "document.schema.json").read_text(encoding="utf-8"))
_VALIDATORS = {
    name: Draft202012Validator({**_SCHEMA, "$ref": f"#/$defs/{name}"}, format_checker=FormatChecker())
    for name in _SCHEMA["$defs"]
}


def _path(parts) -> str:
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in parts)


def validate(value, definition: str):
    code = "INVALID_ASSET" if definition in {"PromptAsset", "AssetSnapshot", "StoredAsset"} else "INVALID_DOCUMENT"
    issues = [
        {"path": _path(error.absolute_path), "message": error.message}
        for error in _VALIDATORS[definition].iter_errors(value)
    ]
    try:
        json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (ValueError, TypeError, RecursionError):
        issues.append({"path": "", "message": "内容包含无效 Unicode 或 JSON 值。"})
    if issues:
        raise StorageError(code, "记录不符合文档格式。", {"issues": issues})
    return value

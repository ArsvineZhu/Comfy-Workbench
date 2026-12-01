"""Atomic JSON records in the current ComfyUI user directory."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
from collections.abc import Callable
from contextlib import suppress
from datetime import UTC, datetime
from pathlib import Path
from threading import RLock
from typing import ClassVar, Literal, NoReturn, TypedDict
from uuid import UUID, uuid4

from ._types import JsonObject, is_json_dict

type StorageArea = Literal["assets", "works", "runs", "bindings"]
type Stamp = tuple[int, int, int]


class StorageError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        details: JsonObject | None = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details: JsonObject = details or {}
        self.retryable = retryable


class UnreadableEntry(TypedDict):
    id: str
    code: str
    message: str


class StoredJsonScan(TypedDict):
    objects: list[JsonObject]
    unreadable: list[UnreadableEntry]


class TrashResult(TypedDict):
    kind: str
    id: str
    undoToken: str


class RestoreResult(TypedDict):
    kind: str
    id: str


def data_root() -> Path:
    import folder_paths

    return Path(folder_paths.get_user_directory()) / "prompt-ide"


def is_canonical_uuid(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        return str(UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def object_uuid(value: object) -> str:
    if not isinstance(value, str):
        raise StorageError("INVALID_ID", "对象 ID 必须是 UUID。", {"id": value})
    try:
        parsed = UUID(value)
    except (ValueError, TypeError, AttributeError) as error:
        raise StorageError("INVALID_ID", "对象 ID 必须是 UUID。", {"id": value}) from error
    if str(parsed) != value.lower():
        raise StorageError("INVALID_ID", "对象 ID 必须使用标准 UUID 格式。", {"id": value})
    return str(parsed)


def revision_error(current: str | None) -> StorageError:
    return StorageError("REVISION_MISMATCH", "此记录已在其他会话更改。", {"currentRevision": current})


def atomic_write_json(path: Path, payload: JsonObject, *, indent: int | None = None) -> None:
    """Atomically write JSON to `path` via temp file in parent directory + fsync + replace."""
    temporary: Path | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            dir=path.parent,
            prefix=f".{path.stem}.",
            suffix=".tmp",
            delete=False,
        ) as stream:
            temporary = Path(stream.name)
            json.dump(
                payload,
                stream,
                ensure_ascii=False,
                allow_nan=False,
                indent=indent,
                separators=None if indent is not None else (",", ":"),
            )
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            with suppress(OSError):
                temporary.unlink(missing_ok=True)


def _reject_constant(name: str) -> NoReturn:
    raise ValueError(f"Unsupported JSON number: {name}")


class AtomicJsonStore:
    _locks: ClassVar[dict[StorageArea, RLock]] = {area: RLock() for area in ("assets", "works", "runs", "bindings")}

    def __init__(
        self,
        area: StorageArea,
        validate_record: Callable[[JsonObject], JsonObject] | None = None,
    ) -> None:
        if area not in self._locks:
            raise ValueError(f"Unknown Prompt IDE storage area: {area}")
        self.area: StorageArea = area
        self.lock = self._locks[area]
        self.validate_record = validate_record
        self._cached: dict[Path, tuple[Stamp, JsonObject]] = {}

    def _read(self, path: Path) -> JsonObject:
        try:
            with path.open(encoding="utf-8") as stream:
                raw: object = json.load(stream, parse_constant=_reject_constant)
            if not is_json_dict(raw) or not isinstance(raw.get("revision"), str) or not isinstance(raw.get("updatedAt"), str):
                raise ValueError("Missing record metadata")
            return self.validate_record(raw) if self.validate_record else raw
        except FileNotFoundError as error:
            raise StorageError("NOT_FOUND", "找不到这条记录。", {"id": path.stem}) from error
        except (ValueError, OSError, RecursionError) as error:
            raise StorageError("STORAGE_FAILED", "无法读取记录文件。", {"id": path.stem, "reason": str(error)}) from error

    def _list(self) -> StoredJsonScan:
        result: StoredJsonScan = {"objects": [], "unreadable": []}
        directory = data_root() / self.area
        with self.lock:
            paths: set[Path] = set()
            for path in directory.glob("*.json"):
                paths.add(path)
                try:
                    object_uuid(path.stem)
                    stat = path.stat()
                    stamp: Stamp = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
                    cached = self._cached.get(path)
                    if cached is None or cached[0] != stamp:
                        cached = (stamp, self._read(path))
                        self._cached[path] = cached
                    result["objects"].append(cached[1])
                except (StorageError, OSError) as error:
                    result["unreadable"].append({
                        "id": path.stem,
                        "code": error.code if isinstance(error, StorageError) else "STORAGE_FAILED",
                        "message": str(error),
                    })
            self._cached = {path: cached for path, cached in self._cached.items() if path in paths}
        return result

    async def read(self, object_id: str) -> JsonObject:
        path = data_root() / self.area / f"{object_uuid(object_id)}.json"
        return await asyncio.to_thread(self._read, path)

    async def list(self) -> StoredJsonScan:
        return await asyncio.to_thread(self._list)

    @staticmethod
    def _write(path: Path, fields: JsonObject) -> None:
        try:
            atomic_write_json(path, fields)
        except (OSError, ValueError, TypeError, RecursionError) as error:
            raise StorageError("STORAGE_FAILED", "无法保存记录。", {"id": path.stem, "reason": str(error)}, True) from error

    def _put(
        self,
        object_id: str,
        fields: JsonObject,
        expected_revision: str | None,
        create: bool,
    ) -> JsonObject:
        path = data_root() / self.area / f"{object_uuid(object_id)}.json"
        if not create and expected_revision is None:
            raise StorageError("PRECONDITION_REQUIRED", "保存更新前需要一份当前 revision。")
        with self.lock:
            if path.exists():
                current_rev = self._read(path).get("revision")
                current = current_rev if isinstance(current_rev, str) else None
                if create or current != expected_revision:
                    raise revision_error(current)
            elif not create:
                raise revision_error(None)
            record: JsonObject = {
                **fields,
                "revision": str(uuid4()),
                "updatedAt": datetime.now(UTC).isoformat(timespec="microseconds"),
            }
            self._write(path, record)
            self._cached.pop(path, None)
            return record

    async def put(
        self,
        object_id: str,
        fields: JsonObject,
        *,
        expected_revision: str | None,
        create: bool = False,
    ) -> JsonObject:
        return await asyncio.to_thread(self._put, object_id, fields, expected_revision, create)

    def _upsert(self, object_id: str, fields: JsonObject) -> JsonObject:
        path = data_root() / self.area / f"{object_uuid(object_id)}.json"
        with self.lock:
            record: JsonObject = {
                **fields,
                "revision": str(uuid4()),
                "updatedAt": datetime.now(UTC).isoformat(timespec="microseconds"),
            }
            self._write(path, record)
            self._cached.pop(path, None)
            return record

    async def upsert(self, object_id: str, fields: JsonObject) -> JsonObject:
        return await asyncio.to_thread(self._upsert, object_id, fields)

    def _delete(self, object_id: str) -> bool:
        path = data_root() / self.area / f"{object_uuid(object_id)}.json"
        with self.lock:
            existed = path.exists()
            try:
                path.unlink(missing_ok=True)
            except OSError as error:
                raise StorageError("STORAGE_FAILED", "无法删除记录。", {"id": object_id, "reason": str(error)}, True) from error
            self._cached.pop(path, None)
            return existed

    async def delete(self, object_id: str) -> bool:
        return await asyncio.to_thread(self._delete, object_id)

    def _trash(self, object_id: str, expected_revision: str) -> TrashResult:
        root = data_root()
        original = root / self.area / f"{object_uuid(object_id)}.json"
        token = str(uuid4())
        destination = root / "trash" / token
        kind = {"assets": "asset", "works": "work", "runs": "run"}.get(self.area)
        if kind is None:
            raise ValueError(f"Trash is unsupported for area: {self.area}")
        with self.lock:
            revision = self._read(original).get("revision")
            if not isinstance(revision, str) or revision != expected_revision:
                raise revision_error(revision if isinstance(revision, str) else None)
            try:
                destination.mkdir(parents=True)
                os.replace(original, destination / f"{kind}-{original.name}")
                self._cached.pop(original, None)
            except OSError as error:
                raise StorageError("STORAGE_FAILED", "无法移除这条记录。", {"id": object_id, "reason": str(error)}, True) from error
        return {"kind": kind, "id": object_id, "undoToken": token}

    async def trash(self, object_id: str, expected_revision: str) -> TrashResult:
        return await asyncio.to_thread(self._trash, object_id, expected_revision)

    def _restore(self, undo_token: str) -> RestoreResult:
        root = data_root()
        directory = root / "trash" / object_uuid(undo_token)
        kind = {"assets": "asset", "works": "work", "runs": "run"}.get(self.area)
        if kind is None:
            raise ValueError(f"Restore is unsupported for area: {self.area}")
        with self.lock:
            stored = next(directory.glob(f"{kind}-*.json"), None)
            if stored is None:
                raise StorageError("NOT_FOUND", "找不到可恢复的记录。", {"undoToken": undo_token})
            object_id = object_uuid(stored.stem[len(kind) + 1:])
            original = root / self.area / f"{object_id}.json"
            if original.exists():
                raise StorageError("RESTORE_TARGET_EXISTS", "该记录 ID 已被使用。", {"id": object_id})
            try:
                original.parent.mkdir(parents=True, exist_ok=True)
                os.replace(stored, original)
            except OSError as error:
                raise StorageError("STORAGE_FAILED", "无法恢复这条记录。", {"id": object_id, "reason": str(error)}, True) from error
            with suppress(OSError):
                directory.rmdir()
            self._cached.pop(original, None)
            return {"kind": kind, "id": object_id}

    async def restore(self, undo_token: str) -> RestoreResult:
        return await asyncio.to_thread(self._restore, undo_token)

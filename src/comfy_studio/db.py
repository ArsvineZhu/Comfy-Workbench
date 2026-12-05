"""Unified thread-safe SQLite database owner for Comfy Workbench."""

from __future__ import annotations

import sqlite3
import threading
from collections.abc import Generator, Iterable, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from types import TracebackType
from typing import Self, cast

DbError = sqlite3.Error
type DbRow = tuple[object, ...]
type DbConnection = sqlite3.Connection


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


class StudioDatabase:
    """Persistent WAL SQLite connection shared safely across Comfy Workbench stores."""

    def __init__(self, db_path: Path) -> None:
        self.path = db_path
        self._lock = threading.RLock()
        self._initialized_schemas: set[str] = set()
        self._closed = False
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        try:
            self._conn.execute("PRAGMA journal_mode = WAL")
            self._conn.execute("PRAGMA foreign_keys = ON")
            self._conn.execute("PRAGMA busy_timeout = 5000")
        except sqlite3.Error:
            self._conn.close()
            self._closed = True
            raise

    def ensure_schema(self, name: str, schema_sql: str) -> None:
        with self._lock:
            if name in self._initialized_schemas:
                return
            self._conn.executescript(schema_sql)
            self._initialized_schemas.add(name)

    def query_one(self, sql: str, params: Sequence[object] = ()) -> DbRow | None:
        with self._lock:
            row = self._conn.execute(sql, params).fetchone()
            return cast(DbRow | None, row)

    def query_all(self, sql: str, params: Sequence[object] = ()) -> list[DbRow]:
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
            return cast(list[DbRow], rows)

    def execute(self, sql: str, params: Sequence[object] = ()) -> None:
        with self._lock, self._conn:
            self._conn.execute(sql, params)

    def executemany(self, sql: str, params_iter: Iterable[Sequence[object]]) -> None:
        with self._lock, self._conn:
            self._conn.executemany(sql, params_iter)

    @contextmanager
    def transaction(self) -> Generator[DbConnection]:
        with self._lock, self._conn:
            yield self._conn

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._conn.close()
                self._closed = True

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()

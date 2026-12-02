"""SQLite persistence for prompt works."""

from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import TracebackType
from typing import Self, cast


def now() -> str:
    return datetime.now(UTC).isoformat()


class PromptStore:
    def __init__(self, db_path: Path) -> None:
        self.db = sqlite3.connect(db_path)
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS prompt_works (id TEXT PRIMARY KEY, title TEXT NOT NULL, "
            "positive TEXT NOT NULL, negative TEXT NOT NULL, notes TEXT NOT NULL, linked_assets TEXT NOT NULL, "
            "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
        )
        self.db.commit()

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        self.db.close()

    @staticmethod
    def _work(row: tuple[str, str, str, str, str, str, str, str]) -> dict[str, object]:
        work_id, title, positive, negative, notes, assets, created, updated = row
        return {
            "id": work_id,
            "title": title,
            "positive": positive,
            "negative": negative,
            "notes": notes,
            "linkedAssets": cast(list[str], json.loads(assets)),
            "createdAt": created,
            "updatedAt": updated,
        }

    def list(self) -> list[dict[str, object]]:
        rows = cast(
            list[tuple[str, str, str, str, str, str, str, str]],
            self.db.execute("SELECT * FROM prompt_works ORDER BY updated_at DESC, id").fetchall(),
        )
        return [self._work(row) for row in rows]

    def save(self, data: dict[str, object]) -> dict[str, object]:
        work_id = str(data.get("id") or uuid.uuid4())
        timestamp = now()
        assets = data.get("linkedAssets", [])
        if not isinstance(assets, list) or not all(isinstance(item, str) for item in cast(list[object], assets)):
            raise ValueError("linkedAssets must be a list of asset IDs")
        values = (
            work_id,
            str(data.get("title", "")),
            str(data.get("positive", "")),
            str(data.get("negative", "")),
            str(data.get("notes", "")),
            json.dumps(assets),
            timestamp,
            timestamp,
        )
        with self.db:
            self.db.execute(
                "INSERT INTO prompt_works VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET "
                "title=excluded.title, positive=excluded.positive, negative=excluded.negative, notes=excluded.notes, "
                "linked_assets=excluded.linked_assets, updated_at=excluded.updated_at",
                values,
            )
        row = cast(
            tuple[str, str, str, str, str, str, str, str],
            self.db.execute("SELECT * FROM prompt_works WHERE id = ?", (work_id,)).fetchone(),
        )
        return self._work(row)

    def delete(self, work_id: str) -> None:
        with self.db:
            self.db.execute("DELETE FROM prompt_works WHERE id = ?", (work_id,))

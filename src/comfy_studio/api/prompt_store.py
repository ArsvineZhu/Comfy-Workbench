"""SQLite persistence for prompt works and cross-instance archived PromptIDE runs."""

from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import TracebackType
from typing import Any, Self, cast


def now() -> str:
    return datetime.now(UTC).isoformat()


_SCHEMA = """
CREATE TABLE IF NOT EXISTS prompt_works (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    positive TEXT NOT NULL,
    negative TEXT NOT NULL,
    notes TEXT NOT NULL,
    linked_assets TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archived_runs (
    submission_id TEXT PRIMARY KEY,
    instance_kind TEXT NOT NULL,
    instance_name TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    title TEXT NOT NULL,
    positive TEXT NOT NULL,
    negative TEXT NOT NULL,
    documents_json TEXT NOT NULL,
    outputs_json TEXT NOT NULL,
    raw_json TEXT NOT NULL
);
"""


class PromptStore:
    def __init__(self, db_path: Path) -> None:
        self.db = sqlite3.connect(db_path)
        self.db.executescript(_SCHEMA)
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
        created_at = str(data.get("createdAt") or timestamp)
        updated_at = str(data.get("updatedAt") or timestamp)
        values = (
            work_id,
            str(data.get("title", "")),
            str(data.get("positive", "")),
            str(data.get("negative", "")),
            str(data.get("notes", "")),
            json.dumps(assets),
            created_at,
            updated_at,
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

    def get_run(self, submission_id: str) -> dict[str, Any] | None:
        row = cast(
            tuple[str, str, str, str, str, str, str, str, str, str, str, str, str] | None,
            self.db.execute("SELECT * FROM archived_runs WHERE submission_id = ?", (submission_id,)).fetchone(),
        )
        if row is None:
            return None
        return self._run_dict(row, include_raw=True)

    def list_runs(self) -> list[dict[str, Any]]:
        rows = cast(
            list[tuple[str, str, str, str, str, str, str, str, str, str, str, str, str]],
            self.db.execute("SELECT * FROM archived_runs ORDER BY created_at DESC, submission_id").fetchall(),
        )
        return [self._run_dict(row, include_raw=False) for row in rows]

    def upsert_run(self, record: dict[str, Any]) -> None:
        with self.db:
            self.db.execute(
                "INSERT INTO archived_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(submission_id) DO UPDATE SET "
                "instance_kind=excluded.instance_kind, instance_name=excluded.instance_name, "
                "workflow_id=excluded.workflow_id, state=excluded.state, updated_at=excluded.updated_at, "
                "title=excluded.title, positive=excluded.positive, negative=excluded.negative, "
                "documents_json=excluded.documents_json, outputs_json=excluded.outputs_json, "
                "raw_json=excluded.raw_json",
                (
                    str(record["submissionId"]),
                    str(record.get("instanceKind", "cloud")),
                    str(record.get("instanceName", "")),
                    str(record.get("workflowId", "")),
                    str(record.get("state", "")),
                    str(record.get("createdAt", now())),
                    str(record.get("updatedAt", now())),
                    str(record.get("title", "")),
                    str(record.get("positive", "")),
                    str(record.get("negative", "")),
                    json.dumps(record.get("documents", []), ensure_ascii=False),
                    json.dumps(record.get("outputs", []), ensure_ascii=False),
                    json.dumps(record.get("raw", {}), ensure_ascii=False),
                ),
            )

    def delete_run(self, submission_id: str) -> None:
        with self.db:
            self.db.execute("DELETE FROM archived_runs WHERE submission_id = ?", (submission_id,))

    @staticmethod
    def _run_dict(
        row: tuple[str, str, str, str, str, str, str, str, str, str, str, str, str],
        *,
        include_raw: bool,
    ) -> dict[str, Any]:
        sid, kind, name, wf_id, state, created, updated, title, pos, neg, docs_s, outs_s, raw_s = row
        payload: dict[str, Any] = {
            "submissionId": sid,
            "instanceKind": kind,
            "instanceName": name,
            "workflowId": wf_id,
            "state": state,
            "createdAt": created,
            "updatedAt": updated,
            "title": title,
            "positive": pos,
            "negative": neg,
            "documents": cast(list[dict[str, Any]], json.loads(docs_s)),
            "outputs": cast(list[dict[str, Any]], json.loads(outs_s)),
        }
        if include_raw:
            payload["raw"] = cast(dict[str, Any], json.loads(raw_s))
        return payload

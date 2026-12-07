"""SQLite persistence for Studio archived generation runs."""

from __future__ import annotations

import json
from collections.abc import Sequence
from pathlib import Path
from types import TracebackType
from typing import Any, Self, cast

from comfy_studio.db import DbError, StudioDatabase, utc_now_iso

_SCHEMA = """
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
    raw_json TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS archived_runs_by_creation ON archived_runs (created_at DESC, submission_id);
"""

_SELECT_SUMMARY = (
    "SELECT submission_id, instance_kind, instance_name, workflow_id, state, created_at, updated_at, "
    "title, positive, negative, outputs_json, params_json"
)
_RUN_ORDER = "ORDER BY created_at DESC, submission_id"
type _RunSummary = tuple[str, str, str, str, str, str, str, str, str, str, str, str]


class PromptStore:
    def __init__(self, db_or_path: StudioDatabase | Path) -> None:
        self._owns_db = isinstance(db_or_path, Path)
        try:
            self._db = StudioDatabase(db_or_path) if isinstance(db_or_path, Path) else db_or_path
            self._db.ensure_schema("prompt_runs", _SCHEMA)
        except DbError as exc:
            raise RuntimeError(f"Failed to open prompt store: {exc}") from exc

    def close(self) -> None:
        if self._owns_db:
            self._db.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        self.close()

    def get_run(self, submission_id: str, *, include_raw: bool = True) -> dict[str, Any] | None:
        return self._select_run("submission_id = ?", (submission_id,), include_raw=include_raw)

    def _select_run(
        self, predicate: str, params: Sequence[object], *, include_raw: bool = False
    ) -> dict[str, Any] | None:
        columns = _SELECT_SUMMARY + (", documents_json, raw_json" if include_raw else "")
        row = self._db.query_one(f"{columns} FROM archived_runs WHERE {predicate} {_RUN_ORDER} LIMIT 1", params)
        if row is None:
            return None
        run = self._run_dict(cast(_RunSummary, row[:12]))
        if include_raw:
            run["documents"] = json.loads(cast(str, row[12]))
            run["raw"] = json.loads(cast(str, row[13]))
        return run

    def list_runs(self) -> list[dict[str, Any]]:
        rows = cast(
            list[_RunSummary],
            self._db.query_all(f"{_SELECT_SUMMARY} FROM archived_runs {_RUN_ORDER}"),
        )
        return [self._run_dict(row) for row in rows]

    def gallery_runs(self) -> list[tuple[str, str, str, str, list[dict[str, Any]]]]:
        rows = cast(
            list[tuple[str, str, str, str, str]],
            self._db.query_all(
                "SELECT submission_id, workflow_id, updated_at, positive, outputs_json "
                "FROM archived_runs WHERE outputs_json != '[]' "
                "ORDER BY updated_at DESC, submission_id",
            ),
        )
        return [
            (submission, workflow, updated_at, positive, cast(list[dict[str, Any]], json.loads(outputs)))
            for submission, workflow, updated_at, positive, outputs in rows
        ]

    def gallery_stamp(self) -> tuple[object, ...]:
        row = self._db.query_one("SELECT count(*), max(updated_at) FROM archived_runs WHERE outputs_json != '[]'")
        return tuple(row) if row is not None else ()

    def find_run_by_output(
        self,
        *,
        submission_id: str | None = None,
        sha256: str | None = None,
        filename: str | None = None,
        subfolder: str = "",
        instance_url: str | None = None,
    ) -> dict[str, Any] | None:
        if submission_id:
            found = self.get_run(submission_id)
            if found is not None:
                return found
        if sha256:
            found = self._select_run(
                "EXISTS (SELECT 1 FROM json_each(outputs_json) WHERE value ->> 'localSha256' = ?)",
                (sha256,),
            )
            if found is not None:
                return found
        if filename and instance_url:
            folder = subfolder.strip().strip("/")
            return self._select_run(
                "EXISTS (SELECT 1 FROM json_each(outputs_json) WHERE value ->> 'filename' = ? "
                "AND trim(COALESCE(value ->> 'subfolder', ''), '/') = ?) "
                "AND json_extract(raw_json, '$.instanceUrl') = ?",
                (filename, folder, instance_url),
            )
        return None

    def upsert_run(self, record: dict[str, Any]) -> None:
        try:
            self._db.execute(
                "INSERT INTO archived_runs ("
                "submission_id, instance_kind, instance_name, workflow_id, state, created_at, updated_at, "
                "title, positive, negative, documents_json, outputs_json, raw_json, params_json"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(submission_id) DO UPDATE SET "
                "instance_kind=excluded.instance_kind, instance_name=excluded.instance_name, "
                "workflow_id=excluded.workflow_id, state=excluded.state, updated_at=excluded.updated_at, "
                "title=excluded.title, positive=excluded.positive, negative=excluded.negative, "
                "outputs_json=excluded.outputs_json, raw_json=excluded.raw_json, "
                "params_json=CASE WHEN excluded.params_json != '{}' "
                "THEN excluded.params_json ELSE archived_runs.params_json END",
                (
                    str(record["submissionId"]),
                    str(record.get("instanceKind", "cloud")),
                    str(record.get("instanceName", "")),
                    str(record.get("workflowId", "")),
                    str(record.get("state", "")),
                    str(record.get("createdAt", utc_now_iso())),
                    str(record.get("updatedAt", utc_now_iso())),
                    str(record.get("title", "")),
                    str(record.get("positive", "")),
                    str(record.get("negative", "")),
                    json.dumps(record.get("documents", []), ensure_ascii=False),
                    json.dumps(record.get("outputs", []), ensure_ascii=False),
                    json.dumps(record.get("raw", {}), ensure_ascii=False),
                    json.dumps(record.get("params") or {}, ensure_ascii=False),
                ),
            )
        except DbError as exc:
            raise RuntimeError(f"Failed to record archived run: {exc}") from exc

    def delete_run(self, submission_id: str) -> None:
        self._db.execute("DELETE FROM archived_runs WHERE submission_id = ?", (submission_id,))

    @staticmethod
    def _run_dict(row: _RunSummary) -> dict[str, Any]:
        sid, kind, name, wf_id, state, created, updated, title, pos, neg, outs_s, params_s = row
        parsed_params: object = {}
        if params_s:
            try:
                parsed_params = json.loads(params_s)
            except ValueError:
                parsed_params = {}
        return {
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
            "outputs": cast(list[dict[str, Any]], json.loads(outs_s)),
            "params": cast(dict[str, Any], parsed_params)
            if isinstance(parsed_params, dict) and parsed_params
            else None,
        }

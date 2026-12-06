"""SQLite persistence for Studio archived generation runs."""

from __future__ import annotations

import json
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
"""

_SELECT_ONE_SQL = (
    "SELECT submission_id, instance_kind, instance_name, workflow_id, state, created_at, updated_at, "
    "title, positive, negative, documents_json, outputs_json, raw_json, params_json "
    "FROM archived_runs WHERE submission_id = ?"
)
_SELECT_ALL_SQL = (
    "SELECT submission_id, instance_kind, instance_name, workflow_id, state, created_at, updated_at, "
    "title, positive, negative, documents_json, outputs_json, raw_json, params_json "
    "FROM archived_runs ORDER BY created_at DESC, submission_id"
)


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
        row = cast(
            tuple[str, str, str, str, str, str, str, str, str, str, str, str, str, str] | None,
            self._db.query_one(_SELECT_ONE_SQL, (submission_id,)),
        )
        if row is None:
            return None
        return self._run_dict(row, include_raw=include_raw)

    def list_runs(self) -> list[dict[str, Any]]:
        rows = cast(
            list[tuple[str, str, str, str, str, str, str, str, str, str, str, str, str, str]],
            self._db.query_all(_SELECT_ALL_SQL),
        )
        return [self._run_dict(row, include_raw=False) for row in rows]

    def gallery_runs(self, limit: int | None = None) -> list[tuple[str, str, list[dict[str, Any]]]]:
        rows = cast(
            list[tuple[str, str, str]],
            self._db.query_all(
                "SELECT updated_at, positive, outputs_json FROM archived_runs WHERE outputs_json != '[]' "
                "ORDER BY updated_at DESC, submission_id LIMIT ?",
                (limit if limit is not None else -1,),
            ),
        )
        return [
            (updated_at, positive, cast(list[dict[str, Any]], json.loads(outputs)))
            for updated_at, positive, outputs in rows
        ]

    def find_run_by_output(
        self,
        *,
        submission_id: str | None = None,
        sha256: str | None = None,
        filename: str | None = None,
        subfolder: str = "",
    ) -> dict[str, Any] | None:
        if submission_id:
            found = self.get_run(submission_id)
            if found is not None:
                return found
        runs = self.list_runs()
        if sha256:
            for run in runs:
                for out in cast(list[dict[str, Any]], run.get("outputs") or []):
                    if out.get("localSha256") == sha256:
                        return run
        if filename:
            clean_sub = subfolder.strip().strip("/")
            for run in runs:
                for out in cast(list[dict[str, Any]], run.get("outputs") or []):
                    out_sub = str(out.get("subfolder") or "").strip().strip("/")
                    if out.get("filename") == filename and (not clean_sub or out_sub == clean_sub):
                        return run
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
    def _run_dict(
        row: tuple[str, str, str, str, str, str, str, str, str, str, str, str, str, str],
        *,
        include_raw: bool,
    ) -> dict[str, Any]:
        sid, kind, name, wf_id, state, created, updated, title, pos, neg, docs_s, outs_s, raw_s, params_s = row
        parsed_params: object = {}
        if params_s:
            try:
                parsed_params = json.loads(params_s)
            except ValueError:
                parsed_params = {}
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
            "outputs": cast(list[dict[str, Any]], json.loads(outs_s)),
            "params": cast(dict[str, Any], parsed_params)
            if isinstance(parsed_params, dict) and parsed_params
            else None,
        }
        if include_raw:
            payload["documents"] = cast(list[dict[str, Any]], json.loads(docs_s))
            payload["raw"] = cast(dict[str, Any], json.loads(raw_s))
        return payload

"""Durable collection work and its persisted progress in the shared SQLite database."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import cast

from comfy_studio.db import DbConnection, StudioDatabase, utc_now_iso
from comfy_studio.studio.types import JsonObject

_SCHEMA = """
CREATE TABLE IF NOT EXISTS studio_batches (
    id TEXT PRIMARY KEY,
    collection_id TEXT NOT NULL,
    title TEXT NOT NULL,
    instance_kind TEXT NOT NULL,
    instance_name TEXT NOT NULL,
    instance_url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS studio_batch_workflows (
    batch_id TEXT NOT NULL REFERENCES studio_batches(id),
    name TEXT NOT NULL,
    workflow_json TEXT NOT NULL,
    PRIMARY KEY (batch_id, name)
);
CREATE TABLE IF NOT EXISTS studio_batch_items (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES studio_batches(id),
    position INTEGER NOT NULL,
    scene_id TEXT NOT NULL,
    title TEXT NOT NULL,
    workflow_name TEXT NOT NULL,
    request_json TEXT NOT NULL,
    seed INTEGER,
    status TEXT NOT NULL DEFAULT 'queued',
    error TEXT NOT NULL DEFAULT '',
    expected_json TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at REAL NOT NULL DEFAULT 0,
    missing_since REAL,
    armed INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS studio_batch_items_order ON studio_batch_items (batch_id, position);
"""


@dataclass(frozen=True, slots=True)
class BatchTarget:
    kind: str
    name: str
    url: str

    @property
    def key(self) -> tuple[str, str]:
        return self.kind, self.name if self.kind == "colab" else self.url


@dataclass(frozen=True, slots=True)
class SceneRequest:
    submission_id: str
    scene_id: str
    title: str
    workflow_name: str
    workflow: JsonObject
    body: JsonObject
    seed: int | None


@dataclass(frozen=True, slots=True)
class BatchItem:
    submission_id: str
    batch_id: str
    target: BatchTarget
    status: str
    expected: list[JsonObject] | None
    archived: int
    attempts: int
    next_at: float
    missing_since: float | None
    armed: bool
    cancel_requested: bool


def _touch(conn: DbConnection, batch_id: str, now: str) -> None:
    conn.execute("UPDATE studio_batches SET updated_at = ? WHERE id = ?", (now, batch_id))


class BatchStore:
    def __init__(self, db: StudioDatabase) -> None:
        self._db = db
        db.ensure_schema("studio_batches", _SCHEMA)

    def create(
        self, batch_id: str, collection_id: str, title: str, target: BatchTarget, items: list[SceneRequest]
    ) -> None:
        now = utc_now_iso()
        with self._db.transaction() as conn:
            conn.execute(
                "INSERT INTO studio_batches VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (batch_id, collection_id, title, target.kind, target.name, target.url, now, now),
            )
            workflows = {item.workflow_name: item.workflow for item in items}
            conn.executemany(
                "INSERT INTO studio_batch_workflows (batch_id, name, workflow_json) VALUES (?, ?, ?)",
                ((batch_id, name, json.dumps(workflow, ensure_ascii=False)) for name, workflow in workflows.items()),
            )
            conn.executemany(
                "INSERT INTO studio_batch_items "
                "(id, batch_id, position, scene_id, title, workflow_name, request_json, seed) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    (
                        item.submission_id,
                        batch_id,
                        i,
                        item.scene_id,
                        item.title,
                        item.workflow_name,
                        json.dumps(item.body, ensure_ascii=False),
                        item.seed,
                    )
                    for i, item in enumerate(items)
                ),
            )

    def get(self, batch_id: str) -> JsonObject | None:
        rows = self._summaries(batch_id)
        return rows[0] if rows else None

    def list(self) -> list[JsonObject]:
        return self._summaries(None)

    def latest_single(self) -> JsonObject | None:
        row = self._db.query_one(
            "SELECT b.id FROM studio_batches b JOIN studio_batch_items i ON i.batch_id=b.id AND i.id=b.id "
            "ORDER BY i.status IN ('completed','failed','cancelled'), b.created_at DESC, b.id LIMIT 1"
        )
        return self.get(str(row[0])) if row is not None else None

    def _summaries(self, batch_id: str | None) -> list[JsonObject]:
        rows = self._db.query_all(
            "SELECT b.id, b.collection_id, b.title, b.instance_name, b.instance_url, b.created_at, b.updated_at, "
            "i.id, i.scene_id, i.title, i.status, i.error, COALESCE(json_array_length(i.expected_json),0), "
            "i.archived, i.cancel_requested, i.expected_json IS NULL "
            "FROM studio_batches b JOIN studio_batch_items i ON i.batch_id=b.id "
            "WHERE b.id=?1 OR (?1 IS NULL AND ("
            "b.id IN (SELECT id FROM studio_batches ORDER BY created_at DESC LIMIT 50) "
            "OR EXISTS (SELECT 1 FROM studio_batch_items a WHERE a.batch_id = b.id "
            "AND a.status NOT IN ('completed','failed','cancelled')))) "
            "ORDER BY b.created_at DESC, b.id, i.position",
            (batch_id,),
        )
        batches: dict[object, JsonObject] = {}
        for row in rows:
            (
                bid,
                cid,
                title,
                name,
                url,
                created,
                updated,
                sid,
                scene,
                label,
                status,
                error,
                total,
                done,
                cancel,
                active,
            ) = row
            batch = batches.setdefault(
                bid,
                {
                    "id": bid,
                    "collectionId": cid,
                    "title": title,
                    "instanceName": name,
                    "instanceUrl": url,
                    "createdAt": created,
                    "updatedAt": updated,
                    "items": [],
                },
            )
            cast(list[JsonObject], batch["items"]).append(
                {
                    "submissionId": sid,
                    "promptId": sid,
                    "sceneId": scene,
                    "title": label,
                    "status": status,
                    "error": error,
                    "expectedOutputs": total,
                    "archivedOutputs": done,
                    "cancelRequested": bool(cancel),
                    "canCancel": bool(active) and not cancel and status not in ("completed", "failed", "cancelled"),
                }
            )
        return list(batches.values())

    def live(self) -> list[BatchItem]:
        rows = self._db.query_all(
            "SELECT i.id, i.batch_id, b.instance_kind, b.instance_name, b.instance_url, i.status, "
            "i.expected_json, i.archived, i.attempts, i.next_at, i.missing_since, i.armed, i.cancel_requested "
            "FROM studio_batch_items i JOIN studio_batches b ON i.batch_id=b.id "
            "WHERE i.status NOT IN ('completed','failed','cancelled') "
            "ORDER BY b.created_at, b.id, i.position",
        )
        result: list[BatchItem] = []
        for row in rows:
            sid, bid, kind, name, url, status, expect, archived, attempts, next_at, missing_since, armed, cancel = row
            result.append(
                BatchItem(
                    cast(str, sid),
                    cast(str, bid),
                    BatchTarget(cast(str, kind), cast(str, name), cast(str, url)),
                    cast(str, status),
                    cast(list[JsonObject], json.loads(expect)) if isinstance(expect, str) else None,
                    cast(int, archived),
                    cast(int, attempts),
                    cast(float, next_at),
                    cast(float | None, missing_since),
                    bool(armed),
                    bool(cancel),
                )
            )
        return result

    def request(self, submission_id: str) -> SceneRequest:
        row = self._db.query_one(
            "SELECT i.scene_id, i.title, i.workflow_name, w.workflow_json, i.request_json, i.seed "
            "FROM studio_batch_items i JOIN studio_batch_workflows w "
            "ON w.batch_id=i.batch_id AND w.name=i.workflow_name "
            "WHERE i.id=?",
            (submission_id,),
        )
        if row is None:
            raise LookupError(submission_id)
        scene_id, title, name, workflow, body, seed = cast(tuple[str, str, str, str, str, int | None], row)
        return SceneRequest(
            submission_id,
            scene_id,
            title,
            name,
            cast(JsonObject, json.loads(workflow)),
            cast(JsonObject, json.loads(body)),
            seed,
        )

    def is_cancelled(self, submission_id: str) -> bool:
        row = self._db.query_one("SELECT cancel_requested FROM studio_batch_items WHERE id=?", (submission_id,))
        return row is not None and bool(row[0])

    def retains_run(self, submission_id: str) -> bool:
        return (
            self._db.query_one(
                "SELECT 1 FROM studio_batch_items WHERE id=? AND status NOT IN ('completed','failed','cancelled')",
                (submission_id,),
            )
            is not None
        )

    def arm(self, item: BatchItem) -> str | None:
        now = utc_now_iso()
        with self._db.transaction() as conn:
            changed = conn.execute(
                "UPDATE studio_batch_items SET status='submitting', armed=1, error='' "
                "WHERE id=? AND armed=0 AND cancel_requested=0",
                (item.submission_id,),
            ).rowcount
            if changed == 0:
                return None
            _touch(conn, item.batch_id, now)
            return now

    def update(self, item: BatchItem, *, error: str = "") -> str:
        now = utc_now_iso()
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE studio_batch_items SET status=?, error=?, expected_json=?, archived=?, attempts=?, "
                "next_at=?, missing_since=?, "
                "cancel_requested=CASE WHEN ? THEN 0 ELSE cancel_requested END WHERE id=?",
                (
                    item.status,
                    error,
                    json.dumps(item.expected, ensure_ascii=False) if item.expected is not None else None,
                    item.archived,
                    item.attempts,
                    item.next_at,
                    item.missing_since,
                    int(item.expected is not None),
                    item.submission_id,
                ),
            )
            _touch(conn, item.batch_id, now)
        return now

    def cancel(self, batch_id: str) -> None:
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE studio_batch_items SET cancel_requested=1, next_at=0, "
                "status=CASE WHEN status='queued' THEN 'cancelled' "
                "WHEN status='needs_review' THEN 'reconnecting' ELSE status END "
                "WHERE batch_id=? AND expected_json IS NULL AND status NOT IN ('completed','failed','cancelled')",
                (batch_id,),
            )
            _touch(conn, batch_id, utc_now_iso())

    def resume(self, batch_id: str) -> None:
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE studio_batch_items SET status=CASE WHEN expected_json IS NULL "
                "THEN 'reconnecting' ELSE 'downloading' END, error='', next_at=0, attempts=0, missing_since=NULL "
                "WHERE batch_id=? AND status IN ('needs_review','reconnecting')",
                (batch_id,),
            )
            _touch(conn, batch_id, utc_now_iso())

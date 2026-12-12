use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::Utc;
use serde_json::Value;
use workbench_auth::{AuthError, AuthService};
use workbench_contracts::{
    AccessLevel, BatchItemSummary, BatchSummary, JobId, JobSnapshot, Principal, ResourceKind,
};
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::store::{
    Connection, OptionalExtension, Row, SqliteError, StoreError, StudioStore, Transaction, params,
    params_from_iter, parse_rfc3339_utc,
};

use crate::comfy_client::ComfyTarget;
use crate::error::GenerationError;

#[derive(Debug, Clone)]
pub(crate) struct StoredBatchItem {
    pub id: String,
    pub title: String,
    pub workflow_name: String,
    pub request_json: String,
    pub seed: Option<u64>,
    pub status: String,
}

#[derive(Debug, Clone)]
pub(crate) struct NewBatchItemInput {
    pub id: String,
    pub position: u32,
    pub scene_id: String,
    pub title: String,
    pub workflow_name: String,
    pub request_json: String,
    pub seed: Option<u64>,
}

pub(crate) struct NewBatchInput<'a> {
    pub batch_id: &'a str,
    pub kind: &'a str,
    pub collection_id: &'a str,
    pub title: &'a str,
    pub target: &'a ComfyTarget,
    pub workflows: &'a BTreeMap<String, Value>,
    pub items: &'a [NewBatchItemInput],
}

pub(crate) struct BatchExecutionState {
    pub target: ComfyTarget,
    pub workflows: BTreeMap<String, Value>,
    pub items: Vec<StoredBatchItem>,
}

type RawBatchRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
);

pub(crate) enum BatchInsertOutcome {
    Created(BatchSummary, Box<JobSnapshot>),
    Existing {
        summary: BatchSummary,
        existing_job_id: JobId,
    },
}

fn resolve_existing_batch_tx(
    tx: &Transaction<'_>,
    principal: &Principal,
    existing: BatchSummary,
    expected_collection_id: &str,
    job_req: &EnqueueJobRequest,
) -> Result<BatchInsertOutcome, GenerationError> {
    if existing.collection_id != expected_collection_id {
        return Err(GenerationError::Conflict(format!(
            "requestId '{}' belongs to another collection",
            existing.id
        )));
    }
    let existing_job: Option<(String, String)> = tx
        .query_row(
            "SELECT id, origin_principal_id FROM jobs \
             WHERE kind = 'studioBatch' AND json_extract(payload_json, '$.batchId') = ?1 \
             ORDER BY created_at DESC, id DESC LIMIT 1",
            params![&existing.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(StoreError::from)?;

    if !principal.is_owner() {
        let is_originator = existing_job
            .as_ref()
            .is_some_and(|(_, origin_id)| origin_id == principal.id());
        if !is_originator {
            if existing.collection_id.is_empty() {
                AuthService::check_access_in(
                    tx,
                    principal,
                    ResourceKind::Run,
                    &existing.id,
                    AccessLevel::Read,
                )?;
            } else if existing_job.is_some() {
                return Err(GenerationError::Auth(AuthError::Forbidden(format!(
                    "requestId '{}' was originated by another principal",
                    existing.id
                ))));
            }
        }
    }

    if let Some((job_id, _)) = existing_job {
        return Ok(BatchInsertOutcome::Existing {
            summary: existing,
            existing_job_id: JobId(job_id),
        });
    }
    let job = JobScheduler::enqueue_tx(tx, job_req)?;
    Ok(BatchInsertOutcome::Created(existing, Box::new(job)))
}

/// Atomically check-or-insert a batch, its workflow snapshots, its items, AND its `StudioBatch`
/// job inside a single SQLite write transaction. On idempotent hit (`batches.id` already exists),
/// verifies collection match and principal access/origin before returning the existing batch.
pub(crate) fn insert_batch_and_enqueue_job(
    store: &StudioStore,
    principal: &Principal,
    input: &NewBatchInput<'_>,
    job_req: &EnqueueJobRequest,
) -> Result<BatchInsertOutcome, GenerationError> {
    let now = Utc::now();
    let now_str = now.to_rfc3339();
    let encoded_workflows: Vec<(String, String)> = input
        .workflows
        .iter()
        .map(|(name, wf)| Ok((name.clone(), serde_json::to_string(wf)?)))
        .collect::<Result<Vec<_>, serde_json::Error>>()?;

    store.with_write(|tx| {
        if let Some((existing, _)) = fetch_batch_summary_in(tx, input.batch_id)? {
            return resolve_existing_batch_tx(
                tx,
                principal,
                existing,
                input.collection_id,
                job_req,
            );
        }

        tx.execute(
            "INSERT INTO batches (id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
            params![
                input.batch_id,
                input.kind,
                input.collection_id,
                input.title,
                &input.target.kind,
                &input.target.name,
                &input.target.url,
                &now_str
            ],
        )
        .map_err(StoreError::from)?;

        for (name, wf_json) in &encoded_workflows {
            tx.execute(
                "INSERT INTO batch_workflows (batch_id, name, workflow_json) VALUES (?1, ?2, ?3)",
                params![input.batch_id, name, wf_json],
            )
            .map_err(StoreError::from)?;
        }

        let mut summary_items = Vec::with_capacity(input.items.len());
        for item in input.items {
            let seed_i64 = item.seed.map(|s| s as i64);
            tx.execute(
                "INSERT INTO batch_items (id, batch_id, position, scene_id, title, workflow_name, request_json, seed, status) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'queued')",
                params![
                    &item.id,
                    input.batch_id,
                    i64::from(item.position),
                    &item.scene_id,
                    &item.title,
                    &item.workflow_name,
                    &item.request_json,
                    seed_i64
                ],
            )
            .map_err(StoreError::from)?;
            summary_items.push(BatchItemSummary {
                id: item.id.clone(),
                batch_id: input.batch_id.to_owned(),
                position: item.position,
                scene_id: item.scene_id.clone(),
                title: item.title.clone(),
                workflow_name: item.workflow_name.clone(),
                status: "queued".to_owned(),
                seed: item.seed,
                error: String::new(),
                archived: false,
                attempts: 0,
                expected_outputs: parse_expected_outputs(&item.request_json),
                archived_outputs: 0,
            });
        }

        let job = JobScheduler::enqueue_tx(tx, job_req)?;
        let summary = BatchSummary {
            id: input.batch_id.to_owned(),
            kind: input.kind.to_owned(),
            collection_id: input.collection_id.to_owned(),
            title: input.title.to_owned(),
            instance_kind: input.target.kind.clone(),
            instance_name: input.target.name.clone(),
            instance_url: input.target.url.clone(),
            cancel_requested: false,
            created_at: now,
            updated_at: now,
            items: summary_items,
        };
        Ok::<_, GenerationError>(BatchInsertOutcome::Created(summary, Box::new(job)))
    })
}

pub(crate) fn fetch_batch_summary(
    store: &StudioStore,
    batch_id: &str,
) -> Result<Option<(BatchSummary, ComfyTarget)>, GenerationError> {
    store.with_read(|conn| fetch_batch_summary_in(conn, batch_id))
}

fn fetch_batch_summary_in(
    conn: &Connection,
    batch_id: &str,
) -> Result<Option<(BatchSummary, ComfyTarget)>, GenerationError> {
    let row: Option<RawBatchRow> = conn
        .query_row(
            "SELECT id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at \
             FROM batches WHERE id = ?1",
            params![batch_id],
            map_raw_batch_row,
        )
        .optional()
        .map_err(StoreError::from)?;
    let Some(raw) = row else {
        return Ok(None);
    };
    let items = fetch_batch_item_summaries_in(conn, &raw.0)?;
    let job_cancelling: bool = conn
        .query_row(
            "SELECT EXISTS( \
                SELECT 1 FROM jobs \
                WHERE kind = 'studioBatch' \
                  AND json_extract(payload_json, '$.batchId') = ?1 \
                  AND status IN ('cancelling', 'cancelled') \
             )",
            params![&raw.0],
            |r| Ok(r.get::<_, i64>(0)? != 0),
        )
        .unwrap_or(false);
    let summary = build_batch_summary(raw, items, job_cancelling)?;
    let target = ComfyTarget {
        kind: summary.instance_kind.clone(),
        name: summary.instance_name.clone(),
        url: summary.instance_url.clone(),
    };
    Ok(Some((summary, target)))
}

/// Loads recent batches and all their items in a single SQLite read closure (no N+1 per batch).
pub(crate) fn fetch_recent_batch_summaries(
    store: &StudioStore,
    limit: usize,
    kind_filter: Option<&str>,
) -> Result<Vec<BatchSummary>, GenerationError> {
    let cap = i64::try_from(limit.clamp(1, 200)).unwrap_or(50);
    store.with_read(|conn| {
        let batches: Vec<RawBatchRow> = if let Some(kind) = kind_filter {
            let mut stmt = conn
                .prepare(
                    "SELECT id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at \
                     FROM batches WHERE kind = ?1 \
                     ORDER BY updated_at DESC, created_at DESC LIMIT ?2",
                )
                .map_err(StoreError::from)?;
            stmt.query_map(params![kind, cap], map_raw_batch_row)
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at \
                     FROM batches ORDER BY updated_at DESC, created_at DESC LIMIT ?1",
                )
                .map_err(StoreError::from)?;
            stmt.query_map(params![cap], map_raw_batch_row)
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?
        };
        hydrate_batch_rows_in(conn, batches)
    })
}

/// Loads up to `limit` recent batches accessible via granted standalone run IDs or collection IDs,
/// applying grant filtering in SQL BEFORE `LIMIT` and chunking `IN (...)` safely.
pub(crate) fn fetch_recent_batch_summaries_for_grants(
    store: &StudioStore,
    limit: usize,
    kind_filter: Option<&str>,
    allowed_run_ids: &[String],
    allowed_collection_ids: &[String],
) -> Result<Vec<BatchSummary>, GenerationError> {
    const CHUNK: usize = 400;
    if allowed_run_ids.is_empty() && allowed_collection_ids.is_empty() {
        return Ok(Vec::new());
    }
    let cap_usize = limit.clamp(1, 200);
    let cap = i64::try_from(cap_usize).unwrap_or(50);
    store.with_read(|conn| {
        let mut by_id: HashMap<String, RawBatchRow> = HashMap::new();
        let query_chunk = |where_col: &str,
                           extra_where: &str,
                           chunk: &[String],
                           by_id: &mut HashMap<String, RawBatchRow>|
         -> Result<(), GenerationError> {
            let ph = vec!["?"; chunk.len()].join(",");
            let rows = if let Some(kind) = kind_filter {
                let mut bound: Vec<&str> = Vec::with_capacity(chunk.len() + 1);
                bound.push(kind);
                bound.extend(chunk.iter().map(String::as_str));
                let sql = format!(
                    "SELECT id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at \
                     FROM batches WHERE {extra_where}kind = ? AND {where_col} IN ({ph}) \
                     ORDER BY updated_at DESC, created_at DESC LIMIT {cap}"
                );
                let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
                stmt.query_map(params_from_iter(bound.iter()), map_raw_batch_row)
                    .map_err(StoreError::from)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(StoreError::from)?
            } else {
                let sql = format!(
                    "SELECT id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at \
                     FROM batches WHERE {extra_where}{where_col} IN ({ph}) \
                     ORDER BY updated_at DESC, created_at DESC LIMIT {cap}"
                );
                let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
                stmt.query_map(params_from_iter(chunk.iter()), map_raw_batch_row)
                    .map_err(StoreError::from)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(StoreError::from)?
            };
            for row in rows {
                by_id.entry(row.0.clone()).or_insert(row);
            }
            Ok(())
        };

        for chunk in allowed_run_ids.chunks(CHUNK) {
            if !chunk.is_empty() {
                query_chunk("id", "collection_id = '' AND ", chunk, &mut by_id)?;
            }
        }
        for chunk in allowed_collection_ids.chunks(CHUNK) {
            if !chunk.is_empty() {
                query_chunk("collection_id", "", chunk, &mut by_id)?;
            }
        }

        let mut batches: Vec<RawBatchRow> = by_id.into_values().collect();
        batches.sort_by(|a, b| b.8.cmp(&a.8).then_with(|| b.7.cmp(&a.7)));
        batches.truncate(cap_usize);
        hydrate_batch_rows_in(conn, batches)
    })
}

fn hydrate_batch_rows_in(
    conn: &Connection,
    batches: Vec<RawBatchRow>,
) -> Result<Vec<BatchSummary>, GenerationError> {
    if batches.is_empty() {
        return Ok(Vec::new());
    }

    let ids: Vec<String> = batches.iter().map(|b| b.0.clone()).collect();
    let placeholders = vec!["?"; ids.len()].join(",");
    let items_sql = format!(
        "SELECT bi.id, bi.batch_id, bi.position, bi.scene_id, bi.title, bi.workflow_name, \
                bi.status, bi.seed, bi.error, bi.archived, bi.attempts, bi.request_json, \
                (SELECT COUNT(*) FROM run_outputs ro WHERE ro.run_id = bi.id AND ro.asset_sha256 IS NOT NULL) \
         FROM batch_items bi WHERE bi.batch_id IN ({placeholders}) \
         ORDER BY bi.batch_id ASC, bi.position ASC"
    );
    let mut item_stmt = conn.prepare(&items_sql).map_err(StoreError::from)?;
    let item_rows = item_stmt
        .query_map(params_from_iter(ids.iter()), map_batch_item_summary)
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    let mut items_by_batch: HashMap<String, Vec<BatchItemSummary>> =
        HashMap::with_capacity(ids.len());
    for item in item_rows {
        items_by_batch
            .entry(item.batch_id.clone())
            .or_default()
            .push(item);
    }

    let cancel_sql = format!(
        "SELECT DISTINCT json_extract(payload_json, '$.batchId') FROM jobs \
         WHERE kind = 'studioBatch' AND json_extract(payload_json, '$.batchId') IN ({placeholders}) \
           AND status IN ('cancelling', 'cancelled')"
    );
    let mut cancel_stmt = conn.prepare(&cancel_sql).map_err(StoreError::from)?;
    let cancelling_ids: HashSet<String> = cancel_stmt
        .query_map(params_from_iter(ids.iter()), |r| r.get::<_, String>(0))
        .map_err(StoreError::from)?
        .collect::<Result<HashSet<_>, _>>()
        .map_err(StoreError::from)?;

    let mut out = Vec::with_capacity(batches.len());
    for raw in batches {
        let id = raw.0.clone();
        let items = items_by_batch.remove(&id).unwrap_or_default();
        let job_cancelling = cancelling_ids.contains(&id);
        out.push(build_batch_summary(raw, items, job_cancelling)?);
    }
    Ok(out)
}

fn fetch_batch_item_summaries_in(
    conn: &Connection,
    batch_id: &str,
) -> Result<Vec<BatchItemSummary>, GenerationError> {
    let mut stmt = conn
        .prepare(
            "SELECT bi.id, bi.batch_id, bi.position, bi.scene_id, bi.title, bi.workflow_name, \
                    bi.status, bi.seed, bi.error, bi.archived, bi.attempts, bi.request_json, \
                    (SELECT COUNT(*) FROM run_outputs ro WHERE ro.run_id = bi.id AND ro.asset_sha256 IS NOT NULL) \
             FROM batch_items bi WHERE bi.batch_id = ?1 ORDER BY bi.position ASC",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![batch_id], map_batch_item_summary)
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    Ok(rows)
}

fn map_raw_batch_row(r: &Row<'_>) -> Result<RawBatchRow, SqliteError> {
    Ok((
        r.get(0)?,
        r.get(1)?,
        r.get(2)?,
        r.get(3)?,
        r.get(4)?,
        r.get(5)?,
        r.get(6)?,
        r.get(7)?,
        r.get(8)?,
    ))
}

fn map_batch_item_summary(r: &Row<'_>) -> Result<BatchItemSummary, SqliteError> {
    let request_json: String = r.get(11)?;
    let seed: Option<i64> = r.get(7)?;
    let position: i64 = r.get(2)?;
    let attempts: i64 = r.get(10)?;
    let archived_outputs: i64 = r.get(12)?;
    Ok(BatchItemSummary {
        id: r.get(0)?,
        batch_id: r.get(1)?,
        position: u32::try_from(position.max(0)).unwrap_or(0),
        scene_id: r.get(3)?,
        title: r.get(4)?,
        workflow_name: r.get(5)?,
        status: r.get(6)?,
        seed: seed.map(|s| s as u64),
        error: r.get(8)?,
        archived: r.get::<_, i64>(9)? != 0,
        attempts: u32::try_from(attempts.max(0)).unwrap_or(0),
        expected_outputs: parse_expected_outputs(&request_json),
        archived_outputs: u32::try_from(archived_outputs.max(0)).unwrap_or(0),
    })
}

fn parse_expected_outputs(request_json: &str) -> u32 {
    serde_json::from_str::<Value>(request_json)
        .ok()
        .and_then(|v| v.get("batchSize").and_then(Value::as_u64))
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&n| n >= 1)
        .unwrap_or(1)
}

fn build_batch_summary(
    raw: RawBatchRow,
    items: Vec<BatchItemSummary>,
    job_cancelling: bool,
) -> Result<BatchSummary, GenerationError> {
    let (
        id,
        kind,
        collection_id,
        title,
        instance_kind,
        instance_name,
        instance_url,
        created_raw,
        updated_raw,
    ) = raw;
    let cancel_requested = job_cancelling || items.iter().any(|item| item.status == "cancelled");
    Ok(BatchSummary {
        id,
        kind,
        collection_id,
        title,
        instance_kind,
        instance_name,
        instance_url,
        cancel_requested,
        created_at: parse_rfc3339_utc(&created_raw)?,
        updated_at: parse_rfc3339_utc(&updated_raw)?,
        items,
    })
}

pub(crate) fn load_batch_execution_state(
    store: &StudioStore,
    batch_id: &str,
) -> Result<BatchExecutionState, GenerationError> {
    store.with_read(|conn| {
        let target: Option<ComfyTarget> = conn
            .query_row(
                "SELECT instance_kind, instance_name, instance_url FROM batches WHERE id = ?1",
                params![batch_id],
                |r| {
                    Ok(ComfyTarget {
                        kind: r.get(0)?,
                        name: r.get(1)?,
                        url: r.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(StoreError::from)?;
        let Some(target) = target else {
            return Err(GenerationError::NotFound(format!("batch '{batch_id}'")));
        };

        let mut wf_stmt = conn
            .prepare("SELECT name, workflow_json FROM batch_workflows WHERE batch_id = ?1")
            .map_err(StoreError::from)?;
        let wf_rows = wf_stmt
            .query_map(params![batch_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        let mut workflows = BTreeMap::new();
        for (name, raw) in wf_rows {
            workflows.insert(name, serde_json::from_str(&raw)?);
        }

        let mut item_stmt = conn
            .prepare(
                "SELECT id, title, workflow_name, request_json, seed, status \
                 FROM batch_items WHERE batch_id = ?1 ORDER BY position ASC",
            )
            .map_err(StoreError::from)?;
        let items: Vec<StoredBatchItem> = item_stmt
            .query_map(params![batch_id], |r| {
                let seed: Option<i64> = r.get(4)?;
                Ok(StoredBatchItem {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    workflow_name: r.get(2)?,
                    request_json: r.get(3)?,
                    seed: seed.map(|s| s as u64),
                    status: r.get(5)?,
                })
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;

        Ok(BatchExecutionState {
            target,
            workflows,
            items,
        })
    })
}

pub(crate) fn reset_batch_items_for_resume(
    store: &StudioStore,
    batch_id: &str,
) -> Result<usize, GenerationError> {
    let now_str = Utc::now().to_rfc3339();
    store.with_write(|tx| {
        let updated = tx
            .execute(
                "UPDATE batch_items SET status = 'queued', error = '', armed = 0 \
                 WHERE batch_id = ?1 AND status != 'completed'",
                params![batch_id],
            )
            .map_err(StoreError::from)?;
        tx.execute(
            "UPDATE batches SET updated_at = ?1 WHERE id = ?2",
            params![&now_str, batch_id],
        )
        .map_err(StoreError::from)?;
        Ok::<_, GenerationError>(updated)
    })
}

pub(crate) fn load_batch_workflow_for_item(
    store: &StudioStore,
    item_id: &str,
) -> Result<Option<Value>, GenerationError> {
    let raw: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT bw.workflow_json \
             FROM batch_items bi \
             JOIN batch_workflows bw ON bw.batch_id = bi.batch_id AND bw.name = bi.workflow_name \
             WHERE bi.id = ?1 LIMIT 1",
            params![item_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    raw.map(|s| serde_json::from_str::<Value>(&s))
        .transpose()
        .map_err(GenerationError::from)
}

/// Marks orphaned non-terminal `batch_items` with no active `studioBatch` job as `cancelled`
/// so restarts after an interrupted session never revive stale waiting banners.
pub(crate) fn reconcile_stale_batch_items(store: &StudioStore) -> Result<usize, GenerationError> {
    store.with_write(|tx| {
        let updated = tx
            .execute(
                "UPDATE batch_items \
                 SET status = 'cancelled', \
                     error = CASE WHEN error = '' THEN 'Interrupted by restart' ELSE error END \
                 WHERE status IN ('queued', 'submitting', 'running') \
                   AND NOT EXISTS ( \
                       SELECT 1 FROM jobs j \
                       WHERE j.kind = 'studioBatch' \
                         AND json_extract(j.payload_json, '$.batchId') = batch_items.batch_id \
                         AND j.status IN ('queued', 'running', 'awaitingApproval', 'waitingInput') \
                   )",
                [],
            )
            .map_err(StoreError::from)?;
        Ok::<_, GenerationError>(updated)
    })
}

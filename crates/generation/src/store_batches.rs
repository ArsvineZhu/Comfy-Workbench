use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde_json::Value;
use workbench_contracts::{BatchItemSummary, BatchSummary};
use workbench_platform::store::{Connection, OptionalExtension, StoreError, StudioStore, params};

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

pub(crate) fn parse_timestamp(raw: &str) -> Result<DateTime<Utc>, GenerationError> {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|err| {
            GenerationError::Store(StoreError::InvalidData(format!(
                "invalid timestamp '{raw}': {err}"
            )))
        })
}

pub(crate) fn insert_batch(
    store: &StudioStore,
    input: &NewBatchInput<'_>,
) -> Result<(), GenerationError> {
    let now_str = Utc::now().to_rfc3339();
    let encoded_workflows: Vec<(String, String)> = input
        .workflows
        .iter()
        .map(|(name, wf)| Ok((name.clone(), serde_json::to_string(wf)?)))
        .collect::<Result<Vec<_>, serde_json::Error>>()?;

    store.with_write(|tx| {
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
        }
        Ok::<_, GenerationError>(())
    })
}

pub(crate) fn fetch_batch_summary(
    store: &StudioStore,
    batch_id: &str,
) -> Result<Option<(BatchSummary, ComfyTarget)>, GenerationError> {
    store.with_read(|conn| {
        type RawBatch = (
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
        let row: Option<RawBatch> = conn
            .query_row(
                "SELECT id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at \
                 FROM batches WHERE id = ?1",
                params![batch_id],
                |r| {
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
                },
            )
            .optional()
            .map_err(StoreError::from)?;
        let Some((
            id,
            kind,
            collection_id,
            title,
            instance_kind,
            instance_name,
            instance_url,
            created_raw,
            updated_raw,
        )) = row
        else {
            return Ok(None);
        };

        let items = fetch_batch_item_summaries(conn, &id)?;
        let job_cancelling: bool = conn
            .query_row(
                "SELECT EXISTS( \
                    SELECT 1 FROM jobs \
                    WHERE kind = 'studioBatch' \
                      AND status IN ('cancelling', 'cancelled') \
                      AND json_extract(payload_json, '$.batchId') = ?1 \
                 )",
                params![&id],
                |r| Ok(r.get::<_, i64>(0)? != 0),
            )
            .unwrap_or(false);
        let cancel_requested =
            job_cancelling || items.iter().any(|item| item.status == "cancelled");
        let target = ComfyTarget {
            kind: instance_kind.clone(),
            name: instance_name.clone(),
            url: instance_url.clone(),
        };
        Ok(Some((
            BatchSummary {
                id,
                kind,
                collection_id,
                title,
                instance_kind,
                instance_name,
                instance_url,
                cancel_requested,
                created_at: parse_timestamp(&created_raw)?,
                updated_at: parse_timestamp(&updated_raw)?,
                items,
            },
            target,
        )))
    })
}

fn fetch_batch_item_summaries(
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
        .query_map(params![batch_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, Option<i64>>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, i64>(9)? != 0,
                r.get::<_, i64>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, i64>(12)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;

    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                batch_id,
                position,
                scene_id,
                title,
                workflow_name,
                status,
                seed,
                error,
                archived,
                attempts,
                request_json,
                archived_outputs,
            )| {
                let expected_outputs = serde_json::from_str::<Value>(&request_json)
                    .ok()
                    .and_then(|v| v.get("batchSize").and_then(Value::as_u64))
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|&n| n >= 1)
                    .unwrap_or(1);
                BatchItemSummary {
                    id,
                    batch_id,
                    position: u32::try_from(position.max(0)).unwrap_or(0),
                    scene_id,
                    title,
                    workflow_name,
                    status,
                    seed: seed.map(|s| s as u64),
                    error,
                    archived,
                    attempts: u32::try_from(attempts.max(0)).unwrap_or(0),
                    expected_outputs,
                    archived_outputs: u32::try_from(archived_outputs.max(0)).unwrap_or(0),
                }
            },
        )
        .collect())
}

pub(crate) fn load_batch_execution_state(
    store: &StudioStore,
    batch_id: &str,
) -> Result<BatchExecutionState, GenerationError> {
    let (_, target) = fetch_batch_summary(store, batch_id)?
        .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;

    let (workflows, items) = store.with_read(|conn| {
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
        let item_rows = item_stmt
            .query_map(params![batch_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                    r.get::<_, String>(5)?,
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;

        let items: Vec<StoredBatchItem> = item_rows
            .into_iter()
            .map(
                |(id, title, workflow_name, request_json, seed, status)| StoredBatchItem {
                    id,
                    title,
                    workflow_name,
                    request_json,
                    seed: seed.map(|s| s as u64),
                    status,
                },
            )
            .collect();
        Ok::<_, GenerationError>((workflows, items))
    })?;
    Ok(BatchExecutionState {
        target,
        workflows,
        items,
    })
}

pub(crate) fn list_recent_batch_ids(
    store: &StudioStore,
    limit: usize,
) -> Result<Vec<(String, String)>, GenerationError> {
    let cap = i64::try_from(limit.clamp(1, 200)).unwrap_or(50);
    store.with_read(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id, collection_id FROM batches \
                 ORDER BY updated_at DESC, created_at DESC LIMIT ?1",
            )
            .map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params![cap], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        Ok(rows)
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
                         AND j.status IN ('queued', 'running', 'awaitingApproval', 'waitingInput') \
                         AND json_extract(j.payload_json, '$.batchId') = batch_items.batch_id \
                   )",
                [],
            )
            .map_err(StoreError::from)?;
        Ok::<_, GenerationError>(updated)
    })
}

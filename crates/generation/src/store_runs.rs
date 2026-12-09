use chrono::{DateTime, Utc};
use workbench_contracts::RunSummary;
use workbench_platform::store::{Connection, OptionalExtension, StoreError, StudioStore, params};

use crate::comfy_client::ComfyTarget;
use crate::error::GenerationError;
use crate::store_batches::parse_timestamp;

#[derive(Debug, Clone)]
pub(crate) struct StoredRunRow {
    pub submission_id: String,
    pub instance_kind: String,
    pub instance_name: String,
    pub workflow_id: String,
    pub state: String,
    pub title: String,
    pub positive: String,
    pub negative: String,
    pub params_json: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredRunOutputRow {
    pub position: u32,
    pub node_execution_id: String,
    pub image_type: String,
    pub filename: String,
    pub subfolder: String,
    pub stage: String,
    pub asset_sha256: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone)]
pub(crate) struct NewRunInput {
    pub submission_id: String,
    pub target: ComfyTarget,
    pub workflow_id: String,
    pub state: String,
    pub title: String,
    pub positive: String,
    pub negative: String,
    pub params_json: String,
}

/// Arm-before-submit persistence: atomically marks the batch item `armed = 1` and inserts the
/// `runs` row (`state = 'submitting'`) BEFORE calling ComfyUI `POST /prompt`.
pub(crate) fn arm_item_and_stage_run(
    store: &StudioStore,
    item_id: &str,
    batch_id: &str,
    run: &NewRunInput,
) -> Result<(), GenerationError> {
    let now_str = Utc::now().to_rfc3339();
    store.with_write(|tx| {
        tx.execute(
            "UPDATE batch_items SET armed = 1, status = 'submitting', attempts = attempts + 1 \
             WHERE id = ?1",
            params![item_id],
        )
        .map_err(StoreError::from)?;
        tx.execute(
            "UPDATE batches SET updated_at = ?1 WHERE id = ?2",
            params![&now_str, batch_id],
        )
        .map_err(StoreError::from)?;
        tx.execute(
            "INSERT INTO runs (submission_id, instance_kind, instance_name, instance_url, workflow_id, \
             state, title, positive, negative, documents_json, params_json, raw_json, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '{}', ?10, '{}', ?11, ?11) \
             ON CONFLICT (submission_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
            params![
                &run.submission_id,
                &run.target.kind,
                &run.target.name,
                &run.target.url,
                &run.workflow_id,
                &run.state,
                &run.title,
                &run.positive,
                &run.negative,
                &run.params_json,
                &now_str
            ],
        )
        .map_err(StoreError::from)?;
        Ok::<_, GenerationError>(())
    })
}

pub(crate) fn update_run_and_item_state(
    store: &StudioStore,
    submission_id: &str,
    batch_id: Option<&str>,
    item_id: Option<&str>,
    states: (&str, &str),
    error: &str,
    archived: bool,
) -> Result<DateTime<Utc>, GenerationError> {
    let (run_state, item_status) = states;
    let now = Utc::now();
    let now_str = now.to_rfc3339();
    store.with_write(|tx| {
        tx.execute(
            "UPDATE runs SET state = ?1, updated_at = ?2 WHERE submission_id = ?3",
            params![run_state, &now_str, submission_id],
        )
        .map_err(StoreError::from)?;
        if let Some(iid) = item_id {
            tx.execute(
                "UPDATE batch_items SET status = ?1, error = ?2, archived = ?3 WHERE id = ?4",
                params![item_status, error, i64::from(archived), iid],
            )
            .map_err(StoreError::from)?;
        }
        if let Some(bid) = batch_id {
            tx.execute(
                "UPDATE batches SET updated_at = ?1 WHERE id = ?2",
                params![&now_str, bid],
            )
            .map_err(StoreError::from)?;
        }
        Ok::<_, GenerationError>(())
    })?;
    Ok(now)
}

pub(crate) fn replace_run_outputs(
    store: &StudioStore,
    submission_id: &str,
    instance_url: &str,
    outputs: &[StoredRunOutputRow],
) -> Result<(), GenerationError> {
    store.with_write(|tx| {
        tx.execute(
            "DELETE FROM run_outputs WHERE run_id = ?1",
            params![submission_id],
        )
        .map_err(StoreError::from)?;
        for out in outputs {
            tx.execute(
                "INSERT INTO run_outputs (run_id, position, node_execution_id, image_type, filename, subfolder, stage, asset_sha256, instance_url) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    submission_id,
                    i64::from(out.position),
                    &out.node_execution_id,
                    &out.image_type,
                    &out.filename,
                    &out.subfolder,
                    &out.stage,
                    out.asset_sha256.as_deref(),
                    instance_url
                ],
            )
            .map_err(StoreError::from)?;
        }
        Ok::<_, GenerationError>(())
    })
}

pub(crate) fn fetch_run_row(
    store: &StudioStore,
    submission_id: &str,
) -> Result<Option<(StoredRunRow, Vec<StoredRunOutputRow>)>, GenerationError> {
    store.with_read(|conn| {
        type RawRun = (
            String,
            String,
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
        let row: Option<RawRun> = conn
            .query_row(
                "SELECT submission_id, instance_kind, instance_name, workflow_id, state, \
                 title, positive, negative, params_json, created_at, updated_at \
                 FROM runs WHERE submission_id = ?1",
                params![submission_id],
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
                        r.get(9)?,
                        r.get(10)?,
                    ))
                },
            )
            .optional()
            .map_err(StoreError::from)?;
        let Some((
            submission_id,
            instance_kind,
            instance_name,
            workflow_id,
            state,
            title,
            positive,
            negative,
            params_json,
            created_raw,
            updated_raw,
        )) = row
        else {
            return Ok(None);
        };
        let outputs = fetch_run_outputs(conn, &submission_id)?;
        Ok(Some((
            StoredRunRow {
                submission_id,
                instance_kind,
                instance_name,
                workflow_id,
                state,
                title,
                positive,
                negative,
                params_json,
                created_at: parse_timestamp(&created_raw)?,
                updated_at: parse_timestamp(&updated_raw)?,
            },
            outputs,
        )))
    })
}

fn fetch_run_outputs(
    conn: &Connection,
    run_id: &str,
) -> Result<Vec<StoredRunOutputRow>, GenerationError> {
    type RawOutput = (
        i64,
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        Option<i64>,
        Option<i64>,
        Option<i64>,
    );
    let mut stmt = conn
        .prepare(
            "SELECT o.position, o.node_execution_id, o.image_type, o.filename, o.subfolder, o.stage, \
             o.asset_sha256, a.width, a.height, a.size_bytes \
             FROM run_outputs o \
             LEFT JOIN assets a ON a.sha256 = o.asset_sha256 \
             WHERE o.run_id = ?1 ORDER BY o.position ASC",
        )
        .map_err(StoreError::from)?;
    let rows: Vec<RawOutput> = stmt
        .query_map(params![run_id], |r| {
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
                r.get(9)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;

    Ok(rows
        .into_iter()
        .map(
            |(
                position,
                node_execution_id,
                image_type,
                filename,
                subfolder,
                stage,
                asset_sha256,
                width,
                height,
                size_bytes,
            )| {
                StoredRunOutputRow {
                    position: u32::try_from(position.max(0)).unwrap_or(0),
                    node_execution_id,
                    image_type,
                    filename,
                    subfolder,
                    stage,
                    asset_sha256,
                    width: width.and_then(|v| u32::try_from(v.max(0)).ok()),
                    height: height.and_then(|v| u32::try_from(v.max(0)).ok()),
                    size_bytes: size_bytes.and_then(|v| u64::try_from(v.max(0)).ok()),
                }
            },
        )
        .collect())
}

pub(crate) fn list_run_summaries(
    store: &StudioStore,
    allowed_ids: Option<&[String]>,
    limit: usize,
) -> Result<Vec<RunSummary>, GenerationError> {
    let cap = i64::try_from(limit.clamp(1, 500)).unwrap_or(100);
    store.with_read(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT r.submission_id, r.instance_kind, r.instance_name, r.workflow_id, r.state, \
                 r.title, r.created_at, r.updated_at, \
                 (SELECT COUNT(*) FROM run_outputs o WHERE o.run_id = r.submission_id) \
                 FROM runs r ORDER BY r.created_at DESC, r.submission_id DESC LIMIT ?1",
            )
            .map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params![cap], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, i64>(8)?,
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;

        let mut out = Vec::new();
        for (
            submission_id,
            instance_kind,
            instance_name,
            workflow_id,
            state,
            title,
            created_raw,
            updated_raw,
            output_count,
        ) in rows
        {
            if let Some(allowed) = allowed_ids
                && !allowed.contains(&submission_id)
            {
                continue;
            }
            out.push(RunSummary {
                submission_id,
                instance_kind,
                instance_name,
                workflow_id,
                state,
                title,
                output_count: u32::try_from(output_count.max(0)).unwrap_or(0),
                created_at: parse_timestamp(&created_raw)?,
                updated_at: parse_timestamp(&updated_raw)?,
            });
        }
        Ok(out)
    })
}

pub(crate) fn list_unreconciled_runs(
    store: &StudioStore,
) -> Result<Vec<(String, String, Option<String>)>, GenerationError> {
    store.with_read(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT r.submission_id, r.instance_url, bi.batch_id \
                 FROM runs r LEFT JOIN batch_items bi ON bi.id = r.submission_id \
                 WHERE r.state IN ('submitting', 'running', 'queued')",
            )
            .map_err(StoreError::from)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        Ok(rows)
    })
}

pub(crate) fn patch_run_params_fields(
    store: &StudioStore,
    submission_id: &str,
    prompt_id: Option<&str>,
    duration_ms: Option<u64>,
    error_message: Option<&str>,
) -> Result<(), GenerationError> {
    store.with_write(|tx| {
        let raw: Option<String> = tx
            .query_row(
                "SELECT params_json FROM runs WHERE submission_id = ?1",
                params![submission_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::from)?;
        let Some(existing) = raw else {
            return Ok::<_, GenerationError>(());
        };
        let mut obj: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(&existing).unwrap_or_default();
        if let Some(pid) = prompt_id {
            obj.insert(
                "promptId".to_owned(),
                serde_json::Value::String(pid.to_owned()),
            );
        }
        if let Some(dur) = duration_ms {
            obj.insert("durationMs".to_owned(), serde_json::Value::from(dur));
        }
        if let Some(err) = error_message {
            obj.insert(
                "errorMessage".to_owned(),
                serde_json::Value::String(err.to_owned()),
            );
        }
        let updated = serde_json::to_string(&serde_json::Value::Object(obj))?;
        tx.execute(
            "UPDATE runs SET params_json = ?1 WHERE submission_id = ?2",
            params![updated, submission_id],
        )
        .map_err(StoreError::from)?;
        Ok(())
    })
}

pub(crate) fn delete_run_row(
    store: &StudioStore,
    submission_id: &str,
) -> Result<bool, GenerationError> {
    store.with_write(|tx| {
        let deleted = tx
            .execute(
                "DELETE FROM runs WHERE submission_id = ?1",
                params![submission_id],
            )
            .map_err(StoreError::from)?;
        Ok::<_, GenerationError>(deleted > 0)
    })
}

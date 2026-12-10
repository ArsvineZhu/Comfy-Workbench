use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use workbench_contracts::{AssetNsfwVerdict, RunParamsSnapshot, RunSummary};
use workbench_platform::store::{
    Connection, OptionalExtension, Row, SqliteError, StoreError, StudioStore, Transaction, params,
    params_from_iter, parse_rfc3339_utc,
};

use crate::comfy_client::ComfyTarget;
use crate::error::GenerationError;

const SQL_IN_CHUNK_SIZE: usize = 400;

fn unique_ids(ids: &[String]) -> Vec<&str> {
    let mut seen = HashSet::with_capacity(ids.len());
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if seen.insert(id.as_str()) {
            out.push(id.as_str());
        }
    }
    out
}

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
    pub nsfw: Option<AssetNsfwVerdict>,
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

pub(crate) struct RunTransitionUpdate<'a> {
    pub submission_id: &'a str,
    pub batch_id: Option<&'a str>,
    pub item_id: Option<&'a str>,
    pub run_state: &'a str,
    pub item_status: &'a str,
    pub error: &'a str,
    pub archived: bool,
    pub prompt_id: Option<&'a str>,
    pub duration_ms: Option<u64>,
    pub error_message: Option<&'a str>,
    pub replace_outputs: Option<(&'a str, &'a [StoredRunOutputRow])>,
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
             state, title, positive, negative, params_json, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11) \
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

/// Atomically applies any combination of `run_outputs` replacement, `runs.params_json` patch,
/// `runs.state` update, `batch_items.status` update, and `batches.updated_at` touch in ONE tx.
pub(crate) fn apply_run_transition(
    store: &StudioStore,
    upd: &RunTransitionUpdate<'_>,
) -> Result<DateTime<Utc>, GenerationError> {
    let now = Utc::now();
    let now_str = now.to_rfc3339();
    store.with_write(|tx| {
        if let Some((instance_url, outputs)) = upd.replace_outputs {
            replace_run_outputs_tx(tx, upd.submission_id, instance_url, outputs)?;
        }
        if upd.prompt_id.is_some() || upd.duration_ms.is_some() || upd.error_message.is_some() {
            patch_run_params_fields_tx(
                tx,
                upd.submission_id,
                upd.prompt_id,
                upd.duration_ms,
                upd.error_message,
            )?;
        }
        tx.execute(
            "UPDATE runs SET state = ?1, updated_at = ?2 WHERE submission_id = ?3",
            params![upd.run_state, &now_str, upd.submission_id],
        )
        .map_err(StoreError::from)?;
        if let Some(iid) = upd.item_id {
            tx.execute(
                "UPDATE batch_items SET status = ?1, error = ?2, archived = ?3 WHERE id = ?4",
                params![upd.item_status, upd.error, i64::from(upd.archived), iid],
            )
            .map_err(StoreError::from)?;
        }
        if let Some(bid) = upd.batch_id {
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

fn replace_run_outputs_tx(
    tx: &Transaction<'_>,
    submission_id: &str,
    instance_url: &str,
    outputs: &[StoredRunOutputRow],
) -> Result<(), GenerationError> {
    tx.execute(
        "DELETE FROM run_outputs WHERE run_id = ?1",
        params![submission_id],
    )
    .map_err(StoreError::from)?;
    let mut stmt = tx
        .prepare(
            "INSERT INTO run_outputs (run_id, position, node_execution_id, image_type, filename, subfolder, stage, asset_sha256, instance_url) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )
        .map_err(StoreError::from)?;
    for out in outputs {
        stmt.execute(params![
            submission_id,
            i64::from(out.position),
            &out.node_execution_id,
            &out.image_type,
            &out.filename,
            &out.subfolder,
            &out.stage,
            out.asset_sha256.as_deref(),
            instance_url
        ])
        .map_err(StoreError::from)?;
    }
    Ok(())
}

fn patch_run_params_fields_tx(
    tx: &Transaction<'_>,
    submission_id: &str,
    prompt_id: Option<&str>,
    duration_ms: Option<u64>,
    error_message: Option<&str>,
) -> Result<(), GenerationError> {
    let raw: Option<String> = tx
        .query_row(
            "SELECT params_json FROM runs WHERE submission_id = ?1",
            params![submission_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)?;
    let Some(existing) = raw else {
        return Ok(());
    };
    let mut snapshot: RunParamsSnapshot = if existing.trim().is_empty() || existing.trim() == "{}" {
        RunParamsSnapshot::default()
    } else {
        serde_json::from_str(&existing).unwrap_or_default()
    };
    if let Some(pid) = prompt_id {
        pid.clone_into(&mut snapshot.prompt_id);
    }
    if let Some(dur) = duration_ms {
        snapshot.duration_ms = Some(dur);
    }
    if let Some(err) = error_message {
        snapshot.error_message = Some(err.to_owned());
    }
    let updated = serde_json::to_string(&snapshot)?;
    tx.execute(
        "UPDATE runs SET params_json = ?1 WHERE submission_id = ?2",
        params![updated, submission_id],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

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

fn decode_stored_run(raw: RawRun) -> Result<StoredRunRow, GenerationError> {
    let (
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
    ) = raw;
    Ok(StoredRunRow {
        submission_id,
        instance_kind,
        instance_name,
        workflow_id,
        state,
        title,
        positive,
        negative,
        params_json,
        created_at: parse_rfc3339_utc(&created_raw)?,
        updated_at: parse_rfc3339_utc(&updated_raw)?,
    })
}

pub(crate) fn fetch_run_row(
    store: &StudioStore,
    submission_id: &str,
) -> Result<Option<(StoredRunRow, Vec<StoredRunOutputRow>)>, GenerationError> {
    store.with_read(|conn| {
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
        let Some(raw) = row else {
            return Ok(None);
        };
        let run = decode_stored_run(raw)?;
        let outputs = fetch_run_outputs_in(conn, &run.submission_id)?;
        Ok(Some((run, outputs)))
    })
}

/// Fetches up to `limit` runs (filtering `allowed_ids` in SQL BEFORE `LIMIT`) along with all
/// joined outputs + NSFW verdicts in ONE `with_read` closure.
pub(crate) fn list_run_rows_with_outputs(
    store: &StudioStore,
    allowed_ids: Option<&[String]>,
    limit: usize,
) -> Result<Vec<(StoredRunRow, Vec<StoredRunOutputRow>)>, GenerationError> {
    if let Some(ids) = allowed_ids
        && ids.is_empty()
    {
        return Ok(Vec::new());
    }
    let cap_usize = limit.clamp(1, 500);
    let cap = i64::try_from(cap_usize).unwrap_or(100);
    store.with_read(|conn| {
        let mut runs: Vec<StoredRunRow> = if let Some(ids) = allowed_ids {
            let unique = unique_ids(ids);
            let mut gathered = Vec::new();
            for chunk in unique.chunks(SQL_IN_CHUNK_SIZE) {
                let ph = vec!["?"; chunk.len()].join(",");
                let sql = format!(
                    "SELECT submission_id, instance_kind, instance_name, workflow_id, state, \
                     title, positive, negative, params_json, created_at, updated_at \
                     FROM runs WHERE submission_id IN ({ph}) \
                     ORDER BY created_at DESC, submission_id DESC LIMIT {cap}"
                );
                let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
                let chunk_rows = stmt
                    .query_map(params_from_iter(chunk.iter()), map_raw_run)
                    .map_err(StoreError::from)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(StoreError::from)?;
                for raw in chunk_rows {
                    gathered.push(decode_stored_run(raw)?);
                }
            }
            gathered.sort_by(|a, b| {
                b.created_at
                    .cmp(&a.created_at)
                    .then_with(|| b.submission_id.cmp(&a.submission_id))
            });
            gathered.truncate(cap_usize);
            gathered
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT submission_id, instance_kind, instance_name, workflow_id, state, \
                     title, positive, negative, params_json, created_at, updated_at \
                     FROM runs ORDER BY created_at DESC, submission_id DESC LIMIT ?1",
                )
                .map_err(StoreError::from)?;
            let raw_runs = stmt
                .query_map(params![cap], map_raw_run)
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;
            raw_runs
                .into_iter()
                .map(decode_stored_run)
                .collect::<Result<Vec<_>, _>>()?
        };
        if runs.is_empty() {
            return Ok(Vec::new());
        }

        let run_ids: Vec<String> = runs.iter().map(|r| r.submission_id.clone()).collect();
        let mut outputs_by_run = fetch_run_outputs_batch_in(conn, &run_ids)?;
        let mut out = Vec::with_capacity(runs.len());
        for run in runs.drain(..) {
            let outputs = outputs_by_run
                .remove(&run.submission_id)
                .unwrap_or_default();
            out.push((run, outputs));
        }
        Ok(out)
    })
}

fn map_raw_run(r: &Row<'_>) -> Result<RawRun, SqliteError> {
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
}

type RawOutputRow = (
    String,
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
    Option<i64>,
    Option<String>,
    Option<f64>,
    Option<String>,
    Option<String>,
);

fn decode_output_row(raw: RawOutputRow) -> Result<(String, StoredRunOutputRow), GenerationError> {
    let (
        run_id,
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
        nsfw_flag,
        nsfw_level,
        nsfw_score,
        nsfw_source,
        nsfw_updated,
    ) = raw;
    let nsfw = match (nsfw_flag, nsfw_level, nsfw_score, nsfw_source, nsfw_updated) {
        (Some(flag), Some(level), Some(score), Some(source), Some(updated)) => {
            Some(AssetNsfwVerdict {
                is_nsfw: flag != 0,
                level,
                score,
                source,
                updated_at: parse_rfc3339_utc(&updated)?,
            })
        }
        _ => None,
    };
    Ok((
        run_id,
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
            nsfw,
        },
    ))
}

fn fetch_run_outputs_in(
    conn: &Connection,
    run_id: &str,
) -> Result<Vec<StoredRunOutputRow>, GenerationError> {
    let mut map = fetch_run_outputs_batch_in(conn, &[run_id.to_owned()])?;
    Ok(map.remove(run_id).unwrap_or_default())
}

fn fetch_run_outputs_batch_in(
    conn: &Connection,
    run_ids: &[String],
) -> Result<HashMap<String, Vec<StoredRunOutputRow>>, GenerationError> {
    let mut out: HashMap<String, Vec<StoredRunOutputRow>> = HashMap::with_capacity(run_ids.len());
    for chunk in run_ids.chunks(400) {
        if chunk.is_empty() {
            continue;
        }
        let ph = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT o.run_id, o.position, o.node_execution_id, o.image_type, o.filename, o.subfolder, o.stage, \
             o.asset_sha256, a.width, a.height, a.size_bytes, \
             m.is_nsfw, m.level, m.score, m.source, m.updated_at \
             FROM run_outputs o \
             LEFT JOIN assets a ON a.sha256 = o.asset_sha256 \
             LEFT JOIN media_nsfw_cache m ON m.cache_key = o.asset_sha256 \
             WHERE o.run_id IN ({ph}) ORDER BY o.run_id ASC, o.position ASC"
        );
        let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
        let rows: Vec<RawOutputRow> = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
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
                    r.get(11)?,
                    r.get(12)?,
                    r.get(13)?,
                    r.get(14)?,
                    r.get(15)?,
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        for raw in rows {
            let (run_id, output) = decode_output_row(raw)?;
            out.entry(run_id).or_default().push(output);
        }
    }
    Ok(out)
}

pub(crate) fn list_run_summaries(
    store: &StudioStore,
    allowed_ids: Option<&[String]>,
    limit: usize,
) -> Result<Vec<RunSummary>, GenerationError> {
    if let Some(ids) = allowed_ids
        && ids.is_empty()
    {
        return Ok(Vec::new());
    }
    let cap_usize = limit.clamp(1, 500);
    let cap = i64::try_from(cap_usize).unwrap_or(100);
    store.with_read(|conn| {
        let rows = if let Some(ids) = allowed_ids {
            let unique = unique_ids(ids);
            let mut gathered = Vec::new();
            for chunk in unique.chunks(SQL_IN_CHUNK_SIZE) {
                let ph = vec!["?"; chunk.len()].join(",");
                let sql = format!(
                    "SELECT r.submission_id, r.instance_kind, r.instance_name, r.workflow_id, r.state, \
                     r.title, r.created_at, r.updated_at, \
                     (SELECT COUNT(*) FROM run_outputs o WHERE o.run_id = r.submission_id) \
                     FROM runs r WHERE r.submission_id IN ({ph}) \
                     ORDER BY r.created_at DESC, r.submission_id DESC LIMIT {cap}"
                );
                let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
                let chunk_rows = stmt
                    .query_map(params_from_iter(chunk.iter()), map_summary_tuple)
                    .map_err(StoreError::from)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(StoreError::from)?;
                gathered.extend(chunk_rows);
            }
            gathered
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT r.submission_id, r.instance_kind, r.instance_name, r.workflow_id, r.state, \
                     r.title, r.created_at, r.updated_at, \
                     (SELECT COUNT(*) FROM run_outputs o WHERE o.run_id = r.submission_id) \
                     FROM runs r ORDER BY r.created_at DESC, r.submission_id DESC LIMIT ?1",
                )
                .map_err(StoreError::from)?;
            stmt.query_map(params![cap], map_summary_tuple)
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?
        };

        let mut out = Vec::with_capacity(rows.len());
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
            out.push(RunSummary {
                submission_id,
                instance_kind,
                instance_name,
                workflow_id,
                state,
                title,
                output_count: u32::try_from(output_count.max(0)).unwrap_or(0),
                created_at: parse_rfc3339_utc(&created_raw)?,
                updated_at: parse_rfc3339_utc(&updated_raw)?,
            });
        }
        if allowed_ids.is_some() {
            out.sort_by(|a, b| {
                b.created_at
                    .cmp(&a.created_at)
                    .then_with(|| b.submission_id.cmp(&a.submission_id))
            });
            out.truncate(cap_usize);
        }
        Ok(out)
    })
}

type RawSummaryTuple = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    i64,
);

fn map_summary_tuple(r: &Row<'_>) -> Result<RawSummaryTuple, SqliteError> {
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

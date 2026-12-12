use chrono::{DateTime, Utc};
use workbench_contracts::{
    JobId, JobInputPrompt, JobKind, JobLogEntry, JobPayload, JobProgressSnapshot, JobResultPayload,
    JobSnapshot, JobStatus, PromptReplyParams, ResourceKind, ResourceRef,
};

use super::JobError;
use crate::store::{OptionalExtension, StoreError, params, parse_rfc3339_utc};

pub(super) fn reconcile_orphans_tx(
    tx: &rusqlite::Transaction<'_>,
    now_str: &str,
) -> Result<Vec<(JobId, JobKind, Option<ResourceRef>)>, JobError> {
    let mut stmt = tx
        .prepare(
            "SELECT id, kind, resource_kind, resource_id FROM jobs \
             WHERE status IN ('queued', 'running', 'waitingInput', 'cancelling', 'reconciling')",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let kind: String = row.get(1)?;
            let rk: Option<String> = row.get(2)?;
            let rid: Option<String> = row.get(3)?;
            Ok((id, kind, rk, rid))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;

    if !rows.is_empty() {
        tx.execute(
            "UPDATE jobs SET status = 'failed', error = ?1, pending_prompt_json = NULL, \
             finished_at = ?2, updated_at = ?2 \
             WHERE status IN ('queued', 'running', 'waitingInput', 'cancelling', 'reconciling')",
            params!["Interrupted by server restart", now_str],
        )
        .map_err(StoreError::from)?;
    }

    let mut out = Vec::with_capacity(rows.len());
    for (id, kind_raw, rk_raw, rid_raw) in rows {
        let kind = parse_job_kind(&kind_raw)?;
        let resource_ref = parse_resource_ref(rk_raw.as_deref(), rid_raw.as_deref())?;
        out.push((JobId(id), kind, resource_ref));
    }
    Ok(out)
}

pub(super) fn insert_log_tx(
    tx: &rusqlite::Transaction<'_>,
    job_id: &JobId,
    now: DateTime<Utc>,
    now_str: &str,
    level: &str,
    message: &str,
) -> Result<(JobLogEntry, Option<ResourceRef>), JobError> {
    let (_status, _kind, resource_ref) = fetch_job_meta(tx, job_id)?;
    let next_seq: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM job_logs WHERE job_id = ?1",
            params![job_id.as_str()],
            |row| row.get(0),
        )
        .map_err(StoreError::from)?;
    tx.execute(
        "INSERT INTO job_logs (job_id, seq, timestamp, level, message) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![job_id.as_str(), next_seq, now_str, level, message],
    )
    .map_err(StoreError::from)?;
    let entry = JobLogEntry {
        job_id: job_id.clone(),
        seq: next_seq,
        timestamp: now,
        level: level.to_owned(),
        message: message.to_owned(),
    };
    Ok((entry, resource_ref))
}

pub(super) fn apply_submit_input_tx(
    tx: &rusqlite::Transaction<'_>,
    job_id: &JobId,
    now_str: &str,
    reply: &mut PromptReplyParams,
) -> Result<(JobKind, Option<ResourceRef>, JobSnapshot), JobError> {
    let (current, kind, resource_ref) = fetch_job_meta(tx, job_id)?;
    if current != JobStatus::WaitingInput {
        return Err(JobError::InvalidTransition {
            job_id: job_id.0.clone(),
            from: current,
            to: JobStatus::Running,
        });
    }
    let prompt_json: Option<String> = tx
        .query_row(
            "SELECT pending_prompt_json FROM jobs WHERE id = ?1",
            params![job_id.as_str()],
            |r| r.get(0),
        )
        .map_err(StoreError::from)?;
    let stored_prompt = prompt_json
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(serde_json::from_str::<JobInputPrompt>)
        .transpose()?;
    let trimmed_pid = reply.prompt_id.trim();
    if let Some(prompt) = stored_prompt {
        if trimmed_pid.is_empty() || trimmed_pid == prompt.prompt_id {
            reply.prompt_id = prompt.prompt_id;
        } else {
            return Err(JobError::InvalidPromptId {
                job_id: job_id.0.clone(),
                expected: prompt.prompt_id,
                found: reply.prompt_id.clone(),
            });
        }
    }
    tx.execute(
        "UPDATE jobs SET status = 'running', pending_prompt_json = NULL, \
         updated_at = ?1 WHERE id = ?2",
        params![now_str, job_id.as_str()],
    )
    .map_err(StoreError::from)?;
    let snap = require_snapshot_in(tx, job_id)?;
    Ok((kind, resource_ref, snap))
}

pub(super) fn fetch_job_meta(
    tx: &rusqlite::Transaction<'_>,
    job_id: &JobId,
) -> Result<(JobStatus, JobKind, Option<ResourceRef>), JobError> {
    let row: Option<(String, String, Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT status, kind, resource_kind, resource_id FROM jobs WHERE id = ?1",
            params![job_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(StoreError::from)?;
    let (status_raw, kind_raw, rk, rid) =
        row.ok_or_else(|| JobError::NotFound(job_id.0.clone()))?;
    Ok((
        parse_job_status(&status_raw)?,
        parse_job_kind(&kind_raw)?,
        parse_resource_ref(rk.as_deref(), rid.as_deref())?,
    ))
}

pub(super) fn require_snapshot_in(
    conn: &rusqlite::Connection,
    job_id: &JobId,
) -> Result<JobSnapshot, JobError> {
    select_snapshot_by_id(conn, job_id)?.ok_or_else(|| JobError::NotFound(job_id.0.clone()))
}

pub(super) fn select_snapshot_by_id(
    conn: &rusqlite::Connection,
    job_id: &JobId,
) -> Result<Option<JobSnapshot>, JobError> {
    Ok(select_snapshot_with_ref(conn, job_id)?.map(|(snap, _)| snap))
}

pub(super) fn select_snapshot_with_ref(
    conn: &rusqlite::Connection,
    job_id: &JobId,
) -> Result<Option<(JobSnapshot, Option<ResourceRef>)>, JobError> {
    let row = conn
        .query_row(
            "SELECT j.id, j.kind, j.label, j.status, j.origin_principal_id, \
             j.created_at, j.started_at, j.finished_at, j.progress_json, j.result_json, \
             j.error, j.pending_prompt_json, \
             (SELECT COALESCE(MAX(l.seq), 0) + 1 FROM job_logs l WHERE l.job_id = j.id), \
             j.resource_kind, j.resource_id \
             FROM jobs j WHERE j.id = ?1",
            params![job_id.as_str()],
            row_to_snapshot_with_ref,
        )
        .optional()
        .map_err(StoreError::from)?;
    row.transpose()
}

pub(super) fn select_payload(
    conn: &rusqlite::Connection,
    job_id: &JobId,
) -> Result<Option<JobPayload>, JobError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT payload_json FROM jobs WHERE id = ?1",
            params![job_id.as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)?;
    let Some(text) = raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = serde_json::from_str::<JobPayload>(text).map_err(|err| {
        JobError::Store(StoreError::InvalidData(format!(
            "jobs.payload_json for '{job_id}': {err}"
        )))
    })?;
    Ok(Some(parsed))
}

pub(super) fn select_logs_since(
    conn: &rusqlite::Connection,
    job_id: &JobId,
    since_seq: i64,
) -> Result<Vec<JobLogEntry>, JobError> {
    let mut stmt = conn
        .prepare(
            "SELECT job_id, seq, timestamp, level, message FROM job_logs \
             WHERE job_id = ?1 AND seq >= ?2 ORDER BY seq ASC",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![job_id.as_str(), since_seq], |row| {
            let id: String = row.get(0)?;
            let seq: i64 = row.get(1)?;
            let ts: String = row.get(2)?;
            let level: String = row.get(3)?;
            let message: String = row.get(4)?;
            Ok((id, seq, ts, level, message))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;

    rows.into_iter()
        .map(|(id, seq, ts, level, message)| {
            Ok(JobLogEntry {
                job_id: JobId(id),
                seq,
                timestamp: parse_rfc3339_utc(&ts)?,
                level,
                message,
            })
        })
        .collect()
}

pub(super) fn select_job_list(
    conn: &rusqlite::Connection,
    cap: i64,
) -> Result<Vec<JobSnapshot>, JobError> {
    Ok(select_job_list_with_refs(conn, cap)?
        .into_iter()
        .map(|(snap, _)| snap)
        .collect())
}

pub(super) fn select_job_list_with_refs(
    conn: &rusqlite::Connection,
    cap: i64,
) -> Result<Vec<(JobSnapshot, Option<ResourceRef>)>, JobError> {
    let mut stmt = conn
        .prepare(
            "SELECT j.id, j.kind, j.label, j.status, j.origin_principal_id, \
             j.created_at, j.started_at, j.finished_at, j.progress_json, j.result_json, \
             j.error, j.pending_prompt_json, \
             (SELECT COALESCE(MAX(l.seq), 0) + 1 FROM job_logs l WHERE l.job_id = j.id), \
             j.resource_kind, j.resource_id \
             FROM jobs j ORDER BY j.created_at DESC, j.id DESC LIMIT ?1",
        )
        .map_err(StoreError::from)?;
    let mapped = stmt
        .query_map(params![cap], row_to_snapshot_with_ref)
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    mapped.into_iter().collect()
}

fn row_to_snapshot_with_ref(
    row: &rusqlite::Row<'_>,
) -> Result<Result<(JobSnapshot, Option<ResourceRef>), JobError>, rusqlite::Error> {
    let snap_res = row_to_snapshot(row)?;
    let rk: Option<String> = row.get(13)?;
    let rid: Option<String> = row.get(14)?;
    Ok(snap_res.and_then(|snap| {
        let rref = parse_resource_ref(rk.as_deref(), rid.as_deref())?;
        Ok((snap, rref))
    }))
}

fn row_to_snapshot(
    row: &rusqlite::Row<'_>,
) -> Result<Result<JobSnapshot, JobError>, rusqlite::Error> {
    let id: String = row.get(0)?;
    let kind_raw: String = row.get(1)?;
    let label: String = row.get(2)?;
    let status_raw: String = row.get(3)?;
    let origin_principal_id: String = row.get(4)?;
    let created_raw: String = row.get(5)?;
    let started_raw: Option<String> = row.get(6)?;
    let finished_raw: Option<String> = row.get(7)?;
    let progress_raw: Option<String> = row.get(8)?;
    let result_raw: Option<String> = row.get(9)?;
    let error: Option<String> = row.get(10)?;
    let prompt_raw: Option<String> = row.get(11)?;
    let next_log_seq: i64 = row.get(12)?;

    let parsed = (|| -> Result<JobSnapshot, JobError> {
        let progress = decode_optional_json::<JobProgressSnapshot>(
            &id,
            "progress_json",
            progress_raw.as_deref(),
        )?;
        let result =
            decode_optional_json::<JobResultPayload>(&id, "result_json", result_raw.as_deref())?;
        Ok(JobSnapshot {
            id: JobId(id),
            kind: parse_job_kind(&kind_raw)?,
            label,
            status: parse_job_status(&status_raw)?,
            origin_principal_id,
            created_at: parse_rfc3339_utc(&created_raw)?,
            started_at: started_raw.as_deref().map(parse_rfc3339_utc).transpose()?,
            finished_at: finished_raw.as_deref().map(parse_rfc3339_utc).transpose()?,
            progress,
            result,
            error,
            pending_prompt: prompt_raw
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?,
            next_log_seq,
        })
    })();
    Ok(parsed)
}

fn decode_optional_json<T: serde::de::DeserializeOwned>(
    job_id: &str,
    column: &str,
    raw: Option<&str>,
) -> Result<Option<T>, JobError> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty() && *s != "null") else {
        return Ok(None);
    };
    serde_json::from_str::<T>(text).map(Some).map_err(|err| {
        JobError::Store(StoreError::InvalidData(format!(
            "jobs.{column} for '{job_id}': {err}"
        )))
    })
}

pub(super) fn parse_job_kind(raw: &str) -> Result<JobKind, JobError> {
    match raw {
        "colabUp" => Ok(JobKind::ColabUp),
        "colabSync" => Ok(JobKind::ColabSync),
        "colabFetchModels" => Ok(JobKind::ColabFetchModels),
        "colabTrain" => Ok(JobKind::ColabTrain),
        "colabAttachTrain" => Ok(JobKind::ColabAttachTrain),
        "localSync" => Ok(JobKind::LocalSync),
        "modelDownload" => Ok(JobKind::ModelDownload),
        "loraTag" => Ok(JobKind::LoraTag),
        "loraWatermarkScan" => Ok(JobKind::LoraWatermarkScan),
        "studioBatch" => Ok(JobKind::StudioBatch),
        "visionAnalyze" => Ok(JobKind::VisionAnalyze),
        other => Err(JobError::Store(StoreError::InvalidData(format!(
            "unknown job kind '{other}'"
        )))),
    }
}

pub(super) fn parse_job_status(raw: &str) -> Result<JobStatus, JobError> {
    match raw {
        "queued" => Ok(JobStatus::Queued),
        "running" => Ok(JobStatus::Running),
        "awaitingApproval" => Ok(JobStatus::AwaitingApproval),
        "waitingInput" => Ok(JobStatus::WaitingInput),
        "cancelling" => Ok(JobStatus::Cancelling),
        "cancelled" => Ok(JobStatus::Cancelled),
        "succeeded" => Ok(JobStatus::Succeeded),
        "failed" => Ok(JobStatus::Failed),
        "reconciling" => Ok(JobStatus::Reconciling),
        other => Err(JobError::Store(StoreError::InvalidData(format!(
            "unknown job status '{other}'"
        )))),
    }
}

pub(super) fn serialize_resource_ref(
    resource_ref: Option<&ResourceRef>,
) -> (Option<&'static str>, Option<&str>) {
    let Some(rref) = resource_ref else {
        return (None, None);
    };
    let kind_str = match rref.kind {
        ResourceKind::Collection => "collection",
        ResourceKind::Scene => "scene",
        ResourceKind::Run => "run",
        ResourceKind::Asset => "asset",
        ResourceKind::LoraProject => "loraProject",
    };
    (Some(kind_str), Some(rref.id.as_str()))
}

pub(super) fn parse_resource_ref(
    kind_raw: Option<&str>,
    id_raw: Option<&str>,
) -> Result<Option<ResourceRef>, JobError> {
    let (Some(kind_str), Some(id_str)) = (kind_raw, id_raw) else {
        return Ok(None);
    };
    let kind = match kind_str {
        "collection" => ResourceKind::Collection,
        "scene" => ResourceKind::Scene,
        "run" => ResourceKind::Run,
        "asset" => ResourceKind::Asset,
        "loraProject" => ResourceKind::LoraProject,
        other => {
            return Err(JobError::Store(StoreError::InvalidData(format!(
                "unknown resource kind '{other}'"
            ))));
        }
    };
    Ok(Some(ResourceRef {
        kind,
        id: id_str.to_owned(),
    }))
}

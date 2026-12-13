mod codec;

use std::collections::HashMap;
use std::fmt::Display;
use std::future::Future;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use thiserror::Error;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ApiError, DomainEvent, JobId, JobInputPrompt, JobKind, JobLogEntry, JobPayload,
    JobProgressSnapshot, JobResultPayload, JobSnapshot, JobStatus, PromptReplyParams, ResourceRef,
    Sensitivity,
};

use self::codec::{
    fetch_job_meta, insert_log_tx, reconcile_orphans_tx, require_snapshot_in, select_job_list,
    select_job_list_with_refs, select_logs_since, select_payload, select_snapshot_by_id,
    select_snapshot_with_ref, serialize_resource_ref,
};
use crate::error::DiagnosticError;
use crate::events::EventBus;
use crate::store::{StoreError, StudioStore, Transaction, params};
use crate::telemetry::{TraceContext, current_trace_id, with_trace_context};

#[derive(Debug, Error)]
pub enum JobError {
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("job not found: {0}")]
    NotFound(String),
    #[error("invalid job state transition for {job_id}: cannot transition from {from:?} to {to:?}")]
    InvalidTransition {
        job_id: String,
        from: JobStatus,
        to: JobStatus,
    },
    #[error("prompt id mismatch for job {job_id}: expected '{expected}', got '{found}'")]
    InvalidPromptId {
        job_id: String,
        expected: String,
        found: String,
    },
    #[error("job scheduler lock poisoned")]
    Poisoned,
}

impl JobError {
    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        DiagnosticError::from(self).to_api_error()
    }
}

#[derive(Debug, Clone)]
pub struct EnqueueJobRequest {
    pub kind: JobKind,
    pub label: String,
    pub origin_principal_id: String,
    pub resource_ref: Option<ResourceRef>,
    pub payload: JobPayload,
    pub requires_approval: bool,
}

struct ActiveControl {
    cancel_token: CancellationToken,
    input_waiter: Option<oneshot::Sender<PromptReplyParams>>,
}

impl Default for ActiveControl {
    fn default() -> Self {
        Self {
            cancel_token: CancellationToken::new(),
            input_waiter: None,
        }
    }
}

#[derive(Clone)]
pub struct JobScheduler {
    store: StudioStore,
    events: EventBus,
    controls: Arc<Mutex<HashMap<JobId, ActiveControl>>>,
}

impl JobScheduler {
    pub fn new(store: StudioStore, events: EventBus) -> Self {
        Self {
            store,
            events,
            controls: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn reconcile_orphans_on_boot(&self) -> Result<Vec<JobId>, JobError> {
        let now_str = Utc::now().to_rfc3339();
        let reconciled = self
            .store
            .with_write(|tx| reconcile_orphans_tx(tx, &now_str))?;

        let mut ids = Vec::with_capacity(reconciled.len());
        for (id, kind, resource_ref, trace_id) in reconciled {
            self.emit_state_changed(
                &id,
                kind,
                JobStatus::Failed,
                Some("Interrupted by server restart".to_owned()),
                None,
                resource_ref,
                trace_id,
            );
            ids.push(id);
        }
        Ok(ids)
    }

    /// Insert a new job row inside an existing SQLite write transaction.
    /// Callers MUST call `emit_enqueued` after the transaction commits.
    pub fn enqueue_tx(
        tx: &Transaction<'_>,
        req: &EnqueueJobRequest,
    ) -> Result<JobSnapshot, JobError> {
        let trace_id = current_trace_id();
        Self::enqueue_tx_with_trace(tx, req, trace_id.as_deref())
    }

    /// Insert a new job row with an explicit causal `trace_id` inside an existing write transaction.
    pub fn enqueue_tx_with_trace(
        tx: &Transaction<'_>,
        req: &EnqueueJobRequest,
        trace_id: Option<&str>,
    ) -> Result<JobSnapshot, JobError> {
        let id = JobId::new();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let status = if req.requires_approval {
            JobStatus::AwaitingApproval
        } else {
            JobStatus::Queued
        };
        let payload_json = serde_json::to_string(&req.payload)?;
        let (rk, rid) = serialize_resource_ref(req.resource_ref.as_ref());
        let owned_trace = trace_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        tx.execute(
            "INSERT INTO jobs (id, kind, label, status, origin_principal_id, trace_id, \
             resource_kind, resource_id, payload_json, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
            params![
                id.as_str(),
                req.kind.as_str(),
                &req.label,
                status.as_str(),
                &req.origin_principal_id,
                owned_trace.as_deref(),
                rk,
                rid,
                &payload_json,
                &now_str,
            ],
        )
        .map_err(StoreError::from)?;

        Ok(JobSnapshot {
            id,
            kind: req.kind,
            label: req.label.clone(),
            status,
            origin_principal_id: req.origin_principal_id.clone(),
            trace_id: owned_trace,
            created_at: now,
            started_at: None,
            finished_at: None,
            progress: None,
            result: None,
            error: None,
            pending_prompt: None,
            next_log_seq: 1,
        })
    }

    pub fn emit_enqueued(&self, snap: &JobSnapshot, resource_ref: Option<ResourceRef>) {
        self.emit_status(
            &snap.id,
            snap.kind,
            snap.status,
            resource_ref,
            snap.trace_id.clone(),
        );
    }

    pub fn enqueue(&self, req: EnqueueJobRequest) -> Result<JobSnapshot, JobError> {
        let snap = self.store.with_write(|tx| Self::enqueue_tx(tx, &req))?;
        self.emit_enqueued(&snap, req.resource_ref);
        Ok(snap)
    }

    pub fn enqueue_with_trace(
        &self,
        req: EnqueueJobRequest,
        trace_id: Option<&str>,
    ) -> Result<JobSnapshot, JobError> {
        let snap = self
            .store
            .with_write(|tx| Self::enqueue_tx_with_trace(tx, &req, trace_id))?;
        self.emit_enqueued(&snap, req.resource_ref);
        Ok(snap)
    }

    pub fn approve(&self, job_id: &JobId) -> Result<JobSnapshot, JobError> {
        let now_str = Utc::now().to_rfc3339();
        let (kind, resource_ref, trace_id, snap) = self.store.with_write(|tx| {
            let (current, kind, resource_ref, trace_id) = fetch_job_meta(tx, job_id)?;
            if current != JobStatus::AwaitingApproval {
                return Err(invalid_transition(job_id, current, JobStatus::Queued));
            }
            tx.execute(
                "UPDATE jobs SET status = 'queued', updated_at = ?1 WHERE id = ?2",
                params![&now_str, job_id.as_str()],
            )
            .map_err(StoreError::from)?;
            let snap = require_snapshot_in(tx, job_id)?;
            Ok::<_, JobError>((kind, resource_ref, trace_id, snap))
        })?;

        self.emit_status(job_id, kind, JobStatus::Queued, resource_ref, trace_id);
        Ok(snap)
    }

    pub fn mark_running(
        &self,
        job_id: &JobId,
    ) -> Result<(JobSnapshot, CancellationToken), JobError> {
        let now_str = Utc::now().to_rfc3339();
        let token = CancellationToken::new();
        let mut control_registered = false;
        let write_result = self.store.with_write(|tx| {
            let (current, kind, resource_ref, trace_id) = fetch_job_meta(tx, job_id)?;
            if current != JobStatus::Queued {
                return Err(invalid_transition(job_id, current, JobStatus::Running));
            }
            tx.execute(
                "UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, ?1), \
                 updated_at = ?1 WHERE id = ?2",
                params![&now_str, job_id.as_str()],
            )
            .map_err(StoreError::from)?;
            let snap = require_snapshot_in(tx, job_id)?;
            {
                let mut map = self.controls.lock().map_err(|_| JobError::Poisoned)?;
                map.insert(
                    job_id.clone(),
                    ActiveControl {
                        cancel_token: token.clone(),
                        input_waiter: None,
                    },
                );
                control_registered = true;
            }
            Ok::<_, JobError>((kind, resource_ref, trace_id, snap))
        });

        let (kind, resource_ref, trace_id, snap) = match write_result {
            Ok(val) => val,
            Err(err) => {
                if control_registered && let Ok(mut map) = self.controls.lock() {
                    map.remove(job_id);
                }
                return Err(err);
            }
        };

        self.emit_status(job_id, kind, JobStatus::Running, resource_ref, trace_id);
        Ok((snap, token))
    }

    /// Unified async job execution wrapper: transitions `Queued -> Running`, runs `work(cancel)`
    /// inside the job's causal `TraceContext`, and transitions to `Succeeded`, `Cancelled`, or `Failed`.
    pub async fn run_job<T, E, F, Fut, R>(
        &self,
        job_id: &JobId,
        work: F,
        to_result: R,
        is_cancelled: impl Fn(&E) -> bool,
        cancel_log: Option<&str>,
    ) -> Result<T, E>
    where
        E: From<JobError> + Display,
        F: FnOnce(CancellationToken) -> Fut,
        Fut: Future<Output = Result<T, E>>,
        R: FnOnce(&T) -> Option<JobResultPayload>,
    {
        let (snap, cancel) = self.mark_running(job_id)?;
        let active_trace = snap.trace_id.or_else(current_trace_id);
        let outcome = if let Some(tid) = active_trace {
            with_trace_context(TraceContext::from_trace_id(tid), work(cancel)).await
        } else {
            work(cancel).await
        };
        match outcome {
            Ok(val) => {
                let result_payload = to_result(&val);
                let _ = self.complete(job_id, result_payload.as_ref());
                Ok(val)
            }
            Err(err) if is_cancelled(&err) => {
                if let Some(msg) = cancel_log {
                    let _ = self.append_log(job_id, "info", msg);
                }
                let _ = self.mark_cancelled(job_id, None);
                Err(err)
            }
            Err(err) => {
                let _ = self.fail(job_id, err.to_string());
                Err(err)
            }
        }
    }

    pub fn request_input(
        &self,
        job_id: &JobId,
        prompt: JobInputPrompt,
    ) -> Result<oneshot::Receiver<PromptReplyParams>, JobError> {
        let now_str = Utc::now().to_rfc3339();
        let prompt_json = serde_json::to_string(&prompt)?;
        let (tx, rx) = oneshot::channel();
        let mut tx_slot = Some(tx);
        let (kind, resource_ref, trace_id) = self.store.with_write(|tx_db| {
            let (current, kind, resource_ref, trace_id) = fetch_job_meta(tx_db, job_id)?;
            if current != JobStatus::Running {
                return Err(invalid_transition(job_id, current, JobStatus::WaitingInput));
            }
            tx_db
                .execute(
                    "UPDATE jobs SET status = 'waitingInput', pending_prompt_json = ?1, \
                     updated_at = ?2 WHERE id = ?3",
                    params![&prompt_json, &now_str, job_id.as_str()],
                )
                .map_err(StoreError::from)?;
            let mut map = self.controls.lock().map_err(|_| JobError::Poisoned)?;
            let ctrl = map.entry(job_id.clone()).or_default();
            ctrl.input_waiter = tx_slot.take();
            Ok::<_, JobError>((kind, resource_ref, trace_id))
        })?;

        self.emit_state_changed(
            job_id,
            kind,
            JobStatus::WaitingInput,
            None,
            Some(prompt),
            resource_ref,
            trace_id,
        );
        Ok(rx)
    }

    pub fn submit_input(
        &self,
        job_id: &JobId,
        mut reply: PromptReplyParams,
    ) -> Result<JobSnapshot, JobError> {
        let now_str = Utc::now().to_rfc3339();
        let (kind, resource_ref, trace_id, snap) = self
            .store
            .with_write(|tx| codec::apply_submit_input_tx(tx, job_id, &now_str, &mut reply))?;

        let waiter = {
            let mut map = self.controls.lock().map_err(|_| JobError::Poisoned)?;
            map.get_mut(job_id)
                .and_then(|ctrl| ctrl.input_waiter.take())
        };
        if let Some(tx) = waiter {
            let _ = tx.send(reply);
        }

        self.emit_status(job_id, kind, JobStatus::Running, resource_ref, trace_id);
        Ok(snap)
    }

    pub fn cancel(&self, job_id: &JobId) -> Result<JobSnapshot, JobError> {
        self.cancel_with_reason(job_id, None)
    }

    pub fn cancel_with_reason(
        &self,
        job_id: &JobId,
        reason: Option<String>,
    ) -> Result<JobSnapshot, JobError> {
        let clean_reason = reason
            .map(|r| r.trim().to_owned())
            .filter(|r| !r.is_empty());
        let now_str = Utc::now().to_rfc3339();
        let (transitioned, next_status, kind, resource_ref, trace_id, snap) =
            self.store.with_write(|tx| {
                let (current, kind, resource_ref, trace_id) = fetch_job_meta(tx, job_id)?;
                let next = if current.is_terminal() {
                    current
                } else {
                    match current {
                        JobStatus::Queued | JobStatus::AwaitingApproval => {
                            tx.execute(
                                "UPDATE jobs SET status = 'cancelled', error = COALESCE(?1, error), \
                                 pending_prompt_json = NULL, finished_at = ?2, updated_at = ?2 WHERE id = ?3",
                                params![clean_reason.as_deref(), &now_str, job_id.as_str()],
                            )
                            .map_err(StoreError::from)?;
                            JobStatus::Cancelled
                        }
                        JobStatus::Running | JobStatus::WaitingInput | JobStatus::Reconciling => {
                            tx.execute(
                                "UPDATE jobs SET status = 'cancelling', error = COALESCE(?1, error), \
                                 pending_prompt_json = NULL, updated_at = ?2 WHERE id = ?3",
                                params![clean_reason.as_deref(), &now_str, job_id.as_str()],
                            )
                            .map_err(StoreError::from)?;
                            JobStatus::Cancelling
                        }
                        JobStatus::Cancelling
                        | JobStatus::Cancelled
                        | JobStatus::Succeeded
                        | JobStatus::Failed => current,
                    }
                };
                let snap = require_snapshot_in(tx, job_id)?;
                Ok::<_, JobError>((next != current, next, kind, resource_ref, trace_id, snap))
            })?;

        let (token, waiter) = {
            let mut map = self.controls.lock().map_err(|_| JobError::Poisoned)?;
            if next_status.is_terminal() {
                map.remove(job_id).map_or((None, None), |ctrl| {
                    (Some(ctrl.cancel_token), ctrl.input_waiter)
                })
            } else if let Some(ctrl) = map.get_mut(job_id) {
                (Some(ctrl.cancel_token.clone()), ctrl.input_waiter.take())
            } else {
                (None, None)
            }
        };
        if let Some(tok) = token {
            tok.cancel();
        }
        if let Some(tx) = waiter {
            let _ = tx.send(PromptReplyParams {
                prompt_id: String::new(),
                reply: String::new(),
                cancelled: true,
            });
        }

        if transitioned {
            self.emit_state_changed(
                job_id,
                kind,
                next_status,
                snap.error.clone(),
                None,
                resource_ref,
                trace_id,
            );
        }
        Ok(snap)
    }

    pub fn complete(
        &self,
        job_id: &JobId,
        result: Option<&JobResultPayload>,
    ) -> Result<JobSnapshot, JobError> {
        self.finish_job(job_id, JobStatus::Succeeded, result, None)
    }

    pub fn fail(&self, job_id: &JobId, error: impl Into<String>) -> Result<JobSnapshot, JobError> {
        let msg = error.into();
        self.finish_job(job_id, JobStatus::Failed, None, Some(msg.as_str()))
    }

    pub fn mark_cancelled(
        &self,
        job_id: &JobId,
        reason: Option<&str>,
    ) -> Result<JobSnapshot, JobError> {
        self.finish_job(job_id, JobStatus::Cancelled, None, reason)
    }

    fn finish_job(
        &self,
        job_id: &JobId,
        status: JobStatus,
        result: Option<&JobResultPayload>,
        error: Option<&str>,
    ) -> Result<JobSnapshot, JobError> {
        let now_str = Utc::now().to_rfc3339();
        let result_json = result.map(serde_json::to_string).transpose()?;
        let (transitioned, kind, resource_ref, trace_id, snap) = self.store.with_write(|tx| {
            let (current, kind, resource_ref, trace_id) = fetch_job_meta(tx, job_id)?;
            if current.is_terminal() {
                let snap = require_snapshot_in(tx, job_id)?;
                return Ok::<_, JobError>((false, kind, resource_ref, trace_id, snap));
            }
            let sql = if status == JobStatus::Cancelled {
                "UPDATE jobs SET status = ?1, result_json = ?2, error = COALESCE(error, ?3), \
                 pending_prompt_json = NULL, finished_at = ?4, updated_at = ?4 WHERE id = ?5"
            } else {
                "UPDATE jobs SET status = ?1, result_json = ?2, error = ?3, \
                 pending_prompt_json = NULL, finished_at = ?4, updated_at = ?4 WHERE id = ?5"
            };
            tx.execute(
                sql,
                params![
                    status.as_str(),
                    result_json,
                    error,
                    &now_str,
                    job_id.as_str()
                ],
            )
            .map_err(StoreError::from)?;
            let snap = require_snapshot_in(tx, job_id)?;
            Ok::<_, JobError>((true, kind, resource_ref, trace_id, snap))
        })?;

        if let Ok(mut map) = self.controls.lock() {
            map.remove(job_id);
        }

        if transitioned {
            self.emit_state_changed(
                job_id,
                kind,
                snap.status,
                snap.error.clone(),
                None,
                resource_ref,
                trace_id,
            );
        }
        Ok(snap)
    }

    pub fn update_progress(
        &self,
        job_id: &JobId,
        progress: &JobProgressSnapshot,
    ) -> Result<(), JobError> {
        let now_str = Utc::now().to_rfc3339();
        let encoded = serde_json::to_string(&progress)?;
        let (resource_ref, job_trace_id) = self.store.with_write(|tx| {
            let (_status, _kind, resource_ref, trace_id) = fetch_job_meta(tx, job_id)?;
            tx.execute(
                "UPDATE jobs SET progress_json = ?1, updated_at = ?2 WHERE id = ?3",
                params![&encoded, &now_str, job_id.as_str()],
            )
            .map_err(StoreError::from)?;
            Ok::<_, JobError>((resource_ref, trace_id))
        })?;
        let sensitivity = sensitivity_for(resource_ref.as_ref());
        let trace_id = current_trace_id().or(job_trace_id);
        self.events.publish_with_trace(
            trace_id,
            resource_ref,
            sensitivity,
            DomainEvent::JobProgress {
                job_id: job_id.clone(),
                progress: progress.clone(),
            },
        );
        Ok(())
    }

    pub fn append_log(
        &self,
        job_id: &JobId,
        level: &str,
        message: &str,
    ) -> Result<JobLogEntry, JobError> {
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let active_trace_id = current_trace_id();
        let (entry, resource_ref, trace_id) = self.store.with_write(|tx| {
            insert_log_tx(
                tx,
                job_id,
                now,
                &now_str,
                level,
                message,
                active_trace_id.clone(),
            )
        })?;

        let sensitivity = sensitivity_for(resource_ref.as_ref());
        self.events.publish_with_trace(
            trace_id,
            resource_ref,
            sensitivity,
            DomainEvent::JobLogAppended {
                entry: entry.clone(),
            },
        );
        Ok(entry)
    }

    pub fn snapshot(&self, job_id: &JobId) -> Result<Option<JobSnapshot>, JobError> {
        self.store
            .with_read(|conn| select_snapshot_by_id(conn, job_id))
    }

    pub fn snapshot_with_ref(
        &self,
        job_id: &JobId,
    ) -> Result<Option<(JobSnapshot, Option<ResourceRef>)>, JobError> {
        self.store
            .with_read(|conn| select_snapshot_with_ref(conn, job_id))
    }

    pub fn payload(&self, job_id: &JobId) -> Result<Option<JobPayload>, JobError> {
        self.store.with_read(|conn| select_payload(conn, job_id))
    }

    pub fn logs_since(&self, job_id: &JobId, since_seq: i64) -> Result<Vec<JobLogEntry>, JobError> {
        self.store
            .with_read(|conn| select_logs_since(conn, job_id, since_seq))
    }

    pub fn list(&self, limit: usize) -> Result<Vec<JobSnapshot>, JobError> {
        let cap = i64::try_from(limit.clamp(1, 500)).unwrap_or(100);
        self.store.with_read(|conn| select_job_list(conn, cap))
    }

    pub fn list_with_refs(
        &self,
        limit: usize,
    ) -> Result<Vec<(JobSnapshot, Option<ResourceRef>)>, JobError> {
        let cap = i64::try_from(limit.clamp(1, 500)).unwrap_or(100);
        self.store
            .with_read(|conn| select_job_list_with_refs(conn, cap))
    }

    fn emit_status(
        &self,
        job_id: &JobId,
        kind: JobKind,
        status: JobStatus,
        resource_ref: Option<ResourceRef>,
        job_trace_id: Option<String>,
    ) {
        self.emit_state_changed(job_id, kind, status, None, None, resource_ref, job_trace_id);
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_state_changed(
        &self,
        job_id: &JobId,
        kind: JobKind,
        status: JobStatus,
        error: Option<String>,
        pending_prompt: Option<JobInputPrompt>,
        resource_ref: Option<ResourceRef>,
        job_trace_id: Option<String>,
    ) {
        let sensitivity = sensitivity_for(resource_ref.as_ref());
        let trace_id = current_trace_id().or(job_trace_id);
        self.events.publish_with_trace(
            trace_id,
            resource_ref,
            sensitivity,
            DomainEvent::JobStateChanged {
                job_id: job_id.clone(),
                kind,
                status,
                error,
                pending_prompt,
            },
        );
    }
}

fn sensitivity_for(resource_ref: Option<&ResourceRef>) -> Sensitivity {
    if resource_ref.is_some() {
        Sensitivity::UserContent
    } else {
        Sensitivity::Public
    }
}

fn invalid_transition(job_id: &JobId, from: JobStatus, to: JobStatus) -> JobError {
    JobError::InvalidTransition {
        job_id: job_id.0.clone(),
        from,
        to,
    }
}

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde::de::DeserializeOwned;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    CancelParams, LogParams, ProgressParams, PromptReplyParams, PromptRequestParams, RpcError,
    RpcId, RpcNotification, RpcRequest, RpcResponse, WorkerErrorCode,
};

use crate::process::{ProcessError, ProcessSupervisor, SpawnConfig, SupervisedChild};

const STDERR_RING_CAPACITY: usize = 200;

pub type PromptHandler = Arc<
    dyn Fn(PromptRequestParams) -> Pin<Box<dyn Future<Output = PromptReplyParams> + Send>>
        + Send
        + Sync,
>;

#[derive(Default, Clone)]
pub struct JsonRpcCallbacks {
    pub on_progress: Option<Arc<dyn Fn(ProgressParams) + Send + Sync>>,
    pub on_log: Option<Arc<dyn Fn(LogParams) + Send + Sync>>,
    pub on_prompt: Option<PromptHandler>,
    pub on_stderr: Option<Arc<dyn Fn(String) + Send + Sync>>,
}

#[derive(Debug, Error)]
pub enum RpcClientError {
    #[error("process error: {0}")]
    Process(#[from] ProcessError),
    #[error("json serialization/deserialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("worker stdin channel closed")]
    TransportClosed,
    #[error("rpc call cancelled")]
    Cancelled,
    #[error("worker exited before responding")]
    WorkerExited,
    #[error("remote rpc error ({code}): {message}")]
    Remote {
        code: i32,
        message: String,
        error: RpcError,
    },
    #[error("rpc response missing result and error fields")]
    MalformedResponse,
    #[error("rpc protocol error: {0}")]
    Protocol(String),
}

impl RpcClientError {
    pub fn worker_error_code(&self) -> Option<WorkerErrorCode> {
        match self {
            Self::Remote { error, .. } => error.data.as_ref().map(|d| d.error_code),
            _ => None,
        }
    }

    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
            || self.worker_error_code() == Some(WorkerErrorCode::Cancelled)
    }
}

type PendingMap = Arc<Mutex<HashMap<RpcId, oneshot::Sender<Result<RpcResponse, RpcClientError>>>>>;
type RequestCallbackMap = Arc<Mutex<HashMap<RpcId, JsonRpcCallbacks>>>;

struct CallCleanupGuard {
    pending: PendingMap,
    request_callbacks: RequestCallbackMap,
    id: RpcId,
}

impl Drop for CallCleanupGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.pending.lock() {
            guard.remove(&self.id);
        }
        if let Ok(mut guard) = self.request_callbacks.lock() {
            guard.remove(&self.id);
        }
    }
}

pub struct JsonRpcProcess {
    child: AsyncMutex<SupervisedChild>,
    stdin_tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending: PendingMap,
    request_callbacks: RequestCallbackMap,
    stderr_ring: Arc<Mutex<VecDeque<String>>>,
    last_activity: Arc<Mutex<Instant>>,
    next_id: AtomicI64,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl JsonRpcProcess {
    pub fn spawn(config: &SpawnConfig, callbacks: JsonRpcCallbacks) -> Result<Self, ProcessError> {
        let supervisor = ProcessSupervisor::new();
        let mut child = supervisor.spawn_piped(config)?;
        let stdin = child
            .inner_mut()
            .stdin
            .take()
            .ok_or(ProcessError::MissingPipe("stdin"))?;
        let stdout = child
            .inner_mut()
            .stdout
            .take()
            .ok_or(ProcessError::MissingPipe("stdout"))?;
        let stderr = child
            .inner_mut()
            .stderr
            .take()
            .ok_or(ProcessError::MissingPipe("stderr"))?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let request_callbacks: RequestCallbackMap = Arc::new(Mutex::new(HashMap::new()));
        let stderr_ring: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_RING_CAPACITY)));
        let last_activity = Arc::new(Mutex::new(Instant::now()));

        let writer_task = tokio::spawn(async move {
            let mut writer = stdin;
            while let Some(line) = stdin_rx.recv().await {
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if writer.write_all(b"\n").await.is_err() {
                    break;
                }
                if writer.flush().await.is_err() {
                    break;
                }
            }
        });

        let reader_pending = Arc::clone(&pending);
        let reader_req_cbs = Arc::clone(&request_callbacks);
        let reader_activity = Arc::clone(&last_activity);
        let reader_stdin = stdin_tx.clone();
        let reader_callbacks = callbacks.clone();
        let stdout_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(raw_line)) = lines.next_line().await {
                let trimmed = raw_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                touch_activity(&reader_activity);
                handle_stdout_line(
                    trimmed,
                    &reader_pending,
                    &reader_req_cbs,
                    &reader_stdin,
                    &reader_callbacks,
                );
            }
            if let Ok(mut map) = reader_pending.lock() {
                map.clear();
            }
            if let Ok(mut map) = reader_req_cbs.lock() {
                map.clear();
            }
        });

        let err_ring = Arc::clone(&stderr_ring);
        let err_activity = Arc::clone(&last_activity);
        let on_stderr = callbacks.on_stderr;
        let stderr_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                touch_activity(&err_activity);
                if let Ok(mut ring) = err_ring.lock() {
                    if ring.len() >= STDERR_RING_CAPACITY {
                        ring.pop_front();
                    }
                    ring.push_back(line.clone());
                }
                if let Some(cb) = &on_stderr {
                    cb(line);
                }
            }
        });

        Ok(Self {
            child: AsyncMutex::new(child),
            stdin_tx: Mutex::new(Some(stdin_tx)),
            pending,
            request_callbacks,
            stderr_ring,
            last_activity,
            next_id: AtomicI64::new(1),
            tasks: Mutex::new(vec![writer_task, stdout_task, stderr_task]),
        })
    }

    pub async fn call<P, R>(
        &self,
        method: &str,
        params: &P,
        cancel: CancellationToken,
        cancel_grace: Duration,
    ) -> Result<R, RpcClientError>
    where
        P: Serialize,
        R: DeserializeOwned,
    {
        self.call_with_callbacks(method, params, cancel, cancel_grace, None)
            .await
    }

    /// Execute an RPC call with optional per-request callbacks keyed by `RpcId`,
    /// ensuring concurrent calls on a shared worker never clobber each other's log/prompt handlers.
    pub async fn call_with_callbacks<P, R>(
        &self,
        method: &str,
        params: &P,
        cancel: CancellationToken,
        cancel_grace: Duration,
        callbacks: Option<JsonRpcCallbacks>,
    ) -> Result<R, RpcClientError>
    where
        P: Serialize,
        R: DeserializeOwned,
    {
        if cancel.is_cancelled() {
            return Err(RpcClientError::Cancelled);
        }
        let id = RpcId::Number(self.next_id.fetch_add(1, Ordering::Relaxed));
        let request = RpcRequest::new(id.clone(), method, serde_json::to_value(params)?);
        let encoded = serde_json::to_string(&request)?;

        let _cleanup_guard = CallCleanupGuard {
            pending: Arc::clone(&self.pending),
            request_callbacks: Arc::clone(&self.request_callbacks),
            id: id.clone(),
        };
        if let Some(cb) = callbacks
            && let Ok(mut map) = self.request_callbacks.lock()
        {
            map.insert(id.clone(), cb);
        }

        let (resp_tx, mut resp_rx) = oneshot::channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(id.clone(), resp_tx);
        }
        self.send_line(encoded)?;
        touch_activity(&self.last_activity);

        let response = tokio::select! {
            biased;
            res = &mut resp_rx => {
                res.map_err(|_| RpcClientError::WorkerExited)??
            }
            () = cancel.cancelled() => {
                let cancel_notif = serde_json::json!({
                    "jsonrpc": "2.0",
                    "method": "$/cancel",
                    "params": CancelParams { id: id.clone() },
                });
                if let Ok(line) = serde_json::to_string(&cancel_notif) {
                    let _ = self.send_line(line);
                }
                if let Ok(Ok(resp)) = tokio::time::timeout(cancel_grace, &mut resp_rx).await {
                    resp?
                } else {
                    return Err(RpcClientError::Cancelled);
                }
            }
        };

        decode_response(response)
    }

    pub fn last_activity_elapsed(&self) -> Duration {
        self.last_activity
            .lock()
            .map(|ts| ts.elapsed())
            .unwrap_or_default()
    }

    pub fn stderr_tail(&self) -> Vec<String> {
        self.stderr_ring
            .lock()
            .map(|ring| ring.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn shutdown(&self, grace: Duration) -> Result<(), ProcessError> {
        if let Ok(mut guard) = self.stdin_tx.lock() {
            guard.take();
        }
        let mut child = self.child.lock().await;
        let term_res = child.terminate(grace).await;
        drop(child);
        self.abort_tasks_and_clear();
        term_res?;
        Ok(())
    }

    pub async fn kill(&self) -> Result<(), ProcessError> {
        if let Ok(mut guard) = self.stdin_tx.lock() {
            guard.take();
        }
        let mut child = self.child.lock().await;
        let kill_res = child.force_kill().await;
        drop(child);
        self.abort_tasks_and_clear();
        kill_res?;
        Ok(())
    }

    fn abort_tasks_and_clear(&self) {
        if let Ok(mut handles) = self.tasks.lock() {
            for handle in handles.drain(..) {
                handle.abort();
            }
        }
        if let Ok(mut map) = self.pending.lock() {
            map.clear();
        }
        if let Ok(mut map) = self.request_callbacks.lock() {
            map.clear();
        }
    }

    fn send_line(&self, line: String) -> Result<(), RpcClientError> {
        let sender = self
            .stdin_tx
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .ok_or(RpcClientError::TransportClosed)?;
        sender
            .send(line)
            .map_err(|_| RpcClientError::TransportClosed)
    }
}

fn resolve_log_cb(
    req_cbs: &RequestCallbackMap,
    request_id: Option<&RpcId>,
    defaults: &JsonRpcCallbacks,
) -> Option<Arc<dyn Fn(LogParams) + Send + Sync>> {
    if let Ok(map) = req_cbs.lock() {
        if let Some(rid) = request_id
            && let Some(cb) = map.get(rid).and_then(|c| c.on_log.clone())
        {
            return Some(cb);
        }
        if request_id.is_none() {
            let mut active = map.values().filter_map(|c| c.on_log.clone());
            if let Some(first) = active.next()
                && active.next().is_none()
            {
                return Some(first);
            }
        }
    }
    defaults.on_log.clone()
}

fn resolve_progress_cb(
    req_cbs: &RequestCallbackMap,
    request_id: &RpcId,
    defaults: &JsonRpcCallbacks,
) -> Option<Arc<dyn Fn(ProgressParams) + Send + Sync>> {
    if let Ok(map) = req_cbs.lock()
        && let Some(cb) = map.get(request_id).and_then(|c| c.on_progress.clone())
    {
        return Some(cb);
    }
    defaults.on_progress.clone()
}

fn resolve_prompt_cb(
    req_cbs: &RequestCallbackMap,
    request_id: &RpcId,
    defaults: &JsonRpcCallbacks,
) -> Option<PromptHandler> {
    if let Ok(map) = req_cbs.lock()
        && let Some(cb) = map.get(request_id).and_then(|c| c.on_prompt.clone())
    {
        return Some(cb);
    }
    defaults.on_prompt.clone()
}

fn handle_stdout_line(
    trimmed: &str,
    pending: &PendingMap,
    req_cbs: &RequestCallbackMap,
    stdin_tx: &mpsc::UnboundedSender<String>,
    callbacks: &JsonRpcCallbacks,
) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        tracing::warn!("ignoring non-JSON worker stdout line: {trimmed}");
        if let Some(cb) = resolve_log_cb(req_cbs, None, callbacks) {
            cb(LogParams {
                request_id: None,
                level: "warn".to_owned(),
                message: format!("[stdout-noise] {trimmed}"),
            });
        }
        return;
    };

    let Some(obj) = value.as_object() else {
        return;
    };
    if let Some(raw_id) = obj.get("id")
        && !obj.contains_key("method")
    {
        let parsed_id = serde_json::from_value::<RpcId>(raw_id.clone()).ok();
        match serde_json::from_value::<RpcResponse>(value) {
            Ok(resp) => {
                if let Ok(mut map) = pending.lock()
                    && let Some(tx) = map.remove(&resp.id)
                {
                    let _ = tx.send(Ok(resp));
                }
            }
            Err(err) => {
                let detail = format!("failed to decode RpcResponse ({err}): {trimmed}");
                tracing::warn!("{detail}");
                if let Some(id) = parsed_id
                    && let Ok(mut map) = pending.lock()
                    && let Some(tx) = map.remove(&id)
                {
                    let _ = tx.send(Err(RpcClientError::Protocol(detail)));
                }
            }
        }
        return;
    }

    if obj.contains_key("method") {
        match serde_json::from_value::<RpcNotification>(value) {
            Ok(RpcNotification::Progress(progress)) => {
                if let Some(cb) = resolve_progress_cb(req_cbs, &progress.request_id, callbacks) {
                    cb(progress);
                }
            }
            Ok(RpcNotification::Log(log)) => {
                if let Some(cb) = resolve_log_cb(req_cbs, log.request_id.as_ref(), callbacks) {
                    cb(log);
                }
            }
            Ok(RpcNotification::PromptRequest(req)) => {
                let tx = stdin_tx.clone();
                let handler = resolve_prompt_cb(req_cbs, &req.request_id, callbacks);
                tokio::spawn(async move {
                    let reply = if let Some(cb) = handler {
                        cb(req).await
                    } else {
                        PromptReplyParams {
                            prompt_id: req.prompt_id,
                            reply: String::new(),
                            cancelled: true,
                        }
                    };
                    let envelope = serde_json::json!({
                        "jsonrpc": "2.0",
                        "method": "$/prompt_reply",
                        "params": reply,
                    });
                    if let Ok(line) = serde_json::to_string(&envelope) {
                        let _ = tx.send(line);
                    }
                });
            }
            Ok(RpcNotification::PromptReply(_) | RpcNotification::Cancel(_)) => {}
            Err(err) => tracing::warn!("ignoring unknown worker notification: {err}"),
        }
    }
}

fn decode_response<R: DeserializeOwned>(response: RpcResponse) -> Result<R, RpcClientError> {
    if let Some(err) = response.error {
        return Err(RpcClientError::Remote {
            code: err.code,
            message: err.message.clone(),
            error: err,
        });
    }
    let result = response.result.ok_or(RpcClientError::MalformedResponse)?;
    Ok(serde_json::from_value(result)?)
}

fn touch_activity(slot: &Arc<Mutex<Instant>>) {
    if let Ok(mut guard) = slot.lock() {
        *guard = Instant::now();
    }
}

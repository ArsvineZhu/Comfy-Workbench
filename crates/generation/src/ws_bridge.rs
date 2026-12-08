use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use reqwest::Url;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{DomainEvent, ResourceKind, ResourceRef, Sensitivity};
use workbench_platform::events::EventBus;

use crate::comfy_client::{ComfyOutputRef, validate_loopback_url};
use crate::error::GenerationError;

const EVENT_PREVIEW_WITH_METADATA: u32 = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComfyWsEvent {
    Progress {
        prompt_id: String,
        node_id: Option<String>,
        value: u32,
        max: u32,
    },
    Preview {
        prompt_id: String,
        node_id: Option<String>,
        mime_type: String,
        data_url: String,
    },
    Executed {
        prompt_id: String,
        node_id: String,
        outputs: Vec<ComfyOutputRef>,
    },
    ExecutionSuccess {
        prompt_id: String,
    },
    ExecutionError {
        prompt_id: String,
        message: String,
        node_id: Option<String>,
    },
    ExecutionInterrupted {
        prompt_id: String,
    },
    ExecutingFinished {
        prompt_id: String,
    },
}

impl ComfyWsEvent {
    pub fn prompt_id(&self) -> &str {
        match self {
            Self::Progress { prompt_id, .. }
            | Self::Preview { prompt_id, .. }
            | Self::Executed { prompt_id, .. }
            | Self::ExecutionSuccess { prompt_id }
            | Self::ExecutionError { prompt_id, .. }
            | Self::ExecutionInterrupted { prompt_id }
            | Self::ExecutingFinished { prompt_id } => prompt_id,
        }
    }
}

/// Decodes ComfyUI binary preview frames (`event_type == 4`: big-endian u32 type + u32 metadata_len
/// + JSON metadata `{ prompt_id, node_id, image_type }` + raw PNG/JPEG payload).
pub fn decode_binary_preview(bytes: &[u8]) -> Option<ComfyWsEvent> {
    if bytes.len() <= 8 {
        return None;
    }
    let event_type = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let meta_len = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let image_start = 8_usize.checked_add(meta_len)?;
    if event_type != EVENT_PREVIEW_WITH_METADATA || image_start >= bytes.len() {
        return None;
    }
    let meta: Value = serde_json::from_slice(&bytes[8..image_start]).ok()?;
    let prompt_id = meta.get("prompt_id")?.as_str()?.to_owned();
    let mime_type = meta.get("image_type")?.as_str()?;
    if !matches!(mime_type, "image/png" | "image/jpeg" | "image/webp") {
        return None;
    }
    let node_id = meta
        .get("node_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes[image_start..]);
    Some(ComfyWsEvent::Preview {
        prompt_id,
        node_id,
        mime_type: mime_type.to_owned(),
        data_url: format!("data:{mime_type};base64,{b64}"),
    })
}

/// Decodes ComfyUI JSON text WebSocket messages into typed lifecycle & progress events.
pub fn decode_text_ws_message(text: &str) -> Option<ComfyWsEvent> {
    let parsed: Value = serde_json::from_str(text).ok()?;
    let msg_type = parsed.get("type")?.as_str()?;
    let data = parsed.get("data")?;
    let prompt_id = data.get("prompt_id").and_then(Value::as_str)?.to_owned();

    match msg_type {
        "progress" => {
            let value = u32::try_from(data.get("value")?.as_u64()?).ok()?;
            let max = u32::try_from(data.get("max")?.as_u64()?).ok()?;
            let node_id = data.get("node").and_then(Value::as_str).map(str::to_owned);
            Some(ComfyWsEvent::Progress {
                prompt_id,
                node_id,
                value,
                max,
            })
        }
        "executing" => {
            if data.get("node").is_none_or(Value::is_null) {
                Some(ComfyWsEvent::ExecutingFinished { prompt_id })
            } else {
                None
            }
        }
        "executed" => {
            let node_id = data
                .get("node")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let mut outputs = Vec::new();
            if let Some(images) = data
                .get("output")
                .and_then(|out| out.get("images"))
                .and_then(Value::as_array)
            {
                for img in images {
                    if let Some(filename) = img.get("filename").and_then(Value::as_str)
                        && !filename.is_empty()
                    {
                        outputs.push(ComfyOutputRef {
                            node_execution_id: node_id.clone(),
                            image_type: img
                                .get("type")
                                .and_then(Value::as_str)
                                .unwrap_or("output")
                                .to_owned(),
                            filename: filename.to_owned(),
                            subfolder: img
                                .get("subfolder")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_owned(),
                        });
                    }
                }
            }
            Some(ComfyWsEvent::Executed {
                prompt_id,
                node_id,
                outputs,
            })
        }
        "execution_success" => Some(ComfyWsEvent::ExecutionSuccess { prompt_id }),
        "execution_error" => {
            let message = data
                .get("exception_message")
                .and_then(Value::as_str)
                .unwrap_or("ComfyUI execution failed")
                .to_owned();
            let node_id = data
                .get("node_id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            Some(ComfyWsEvent::ExecutionError {
                prompt_id,
                message,
                node_id,
            })
        }
        "execution_interrupted" => Some(ComfyWsEvent::ExecutionInterrupted { prompt_id }),
        _ => None,
    }
}

struct ActiveRunSubscription {
    tx: mpsc::UnboundedSender<ComfyWsEvent>,
    resource_ref: ResourceRef,
}

struct ActiveConnection {
    cancel: CancellationToken,
    active_runs: usize,
}

/// Manages persistent ComfyUI `/ws` connections whenever any run is active, routing binary
/// previews + progress to `EventBus` and delivering immediate completion wakeups to waiters.
#[derive(Clone)]
pub struct ComfyWsBridge {
    client_id: String,
    events: EventBus,
    runs: Arc<Mutex<HashMap<String, ActiveRunSubscription>>>,
    aliases: Arc<Mutex<HashMap<String, String>>>,
    connections: Arc<Mutex<HashMap<String, ActiveConnection>>>,
}

impl ComfyWsBridge {
    pub fn new(client_id: impl Into<String>, events: EventBus) -> Self {
        Self {
            client_id: client_id.into(),
            events,
            runs: Arc::new(Mutex::new(HashMap::new())),
            aliases: Arc::new(Mutex::new(HashMap::new())),
            connections: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn watch_run(
        &self,
        base_url: &str,
        prompt_id: &str,
    ) -> Result<RunWatchGuard, GenerationError> {
        let clean_url = validate_loopback_url(base_url)?;
        let (tx, rx) = mpsc::unbounded_channel();
        {
            let mut runs = self
                .runs
                .lock()
                .map_err(|_| GenerationError::ComfyOffline("ws bridge lock poisoned".to_owned()))?;
            runs.insert(
                prompt_id.to_owned(),
                ActiveRunSubscription {
                    tx,
                    resource_ref: ResourceRef {
                        kind: ResourceKind::Run,
                        id: prompt_id.to_owned(),
                    },
                },
            );
        }

        let ready_rx = self.ensure_connection(&clean_url)?;
        if let Some(rx_ready) = ready_rx {
            let _ = tokio::time::timeout(Duration::from_secs(3), rx_ready).await;
        }

        Ok(RunWatchGuard {
            bridge: self.clone(),
            base_url: clean_url,
            prompt_id: prompt_id.to_owned(),
            comfy_prompt_id: None,
            rx,
        })
    }

    fn bind_alias(&self, comfy_prompt_id: &str, submission_id: &str) {
        if comfy_prompt_id == submission_id || comfy_prompt_id.trim().is_empty() {
            return;
        }
        if let Ok(mut map) = self.aliases.lock() {
            map.insert(comfy_prompt_id.to_owned(), submission_id.to_owned());
        }
    }

    fn ensure_connection(
        &self,
        clean_url: &str,
    ) -> Result<Option<oneshot::Receiver<()>>, GenerationError> {
        let mut conns = self
            .connections
            .lock()
            .map_err(|_| GenerationError::ComfyOffline("ws bridge lock poisoned".to_owned()))?;
        if let Some(existing) = conns.get_mut(clean_url) {
            existing.active_runs += 1;
            return Ok(None);
        }

        let cancel = CancellationToken::new();
        conns.insert(
            clean_url.to_owned(),
            ActiveConnection {
                cancel: cancel.clone(),
                active_runs: 1,
            },
        );
        drop(conns);

        let (ready_tx, ready_rx) = oneshot::channel();
        let ws_url = build_ws_url(clean_url, &self.client_id)?;
        let runs = Arc::clone(&self.runs);
        let aliases = Arc::clone(&self.aliases);
        let events = self.events.clone();
        tokio::spawn(async move {
            run_ws_loop(ws_url, cancel, runs, aliases, events, Some(ready_tx)).await;
        });
        Ok(Some(ready_rx))
    }

    fn release_run(&self, clean_url: &str, prompt_id: &str, comfy_prompt_id: Option<&str>) {
        if let Ok(mut runs) = self.runs.lock() {
            runs.remove(prompt_id);
        }
        if let Some(alias) = comfy_prompt_id
            && let Ok(mut map) = self.aliases.lock()
        {
            map.remove(alias);
        }
        if let Ok(mut conns) = self.connections.lock()
            && let Some(entry) = conns.get_mut(clean_url)
        {
            entry.active_runs = entry.active_runs.saturating_sub(1);
            if entry.active_runs == 0 {
                entry.cancel.cancel();
                conns.remove(clean_url);
            }
        }
    }
}

pub struct RunWatchGuard {
    bridge: ComfyWsBridge,
    base_url: String,
    prompt_id: String,
    comfy_prompt_id: Option<String>,
    rx: mpsc::UnboundedReceiver<ComfyWsEvent>,
}

impl RunWatchGuard {
    pub fn bind_comfy_prompt_id(&mut self, comfy_prompt_id: &str) {
        if comfy_prompt_id != self.prompt_id && !comfy_prompt_id.trim().is_empty() {
            self.bridge.bind_alias(comfy_prompt_id, &self.prompt_id);
            self.comfy_prompt_id = Some(comfy_prompt_id.to_owned());
        }
    }

    pub async fn recv(&mut self) -> Option<ComfyWsEvent> {
        self.rx.recv().await
    }
}

impl Drop for RunWatchGuard {
    fn drop(&mut self) {
        self.bridge.release_run(
            &self.base_url,
            &self.prompt_id,
            self.comfy_prompt_id.as_deref(),
        );
    }
}

fn build_ws_url(clean_http_url: &str, client_id: &str) -> Result<String, GenerationError> {
    let mut parsed = Url::parse(clean_http_url)
        .map_err(|_| GenerationError::InvalidInstanceUrl(clean_http_url.to_owned(), "bad url"))?;
    let ws_scheme = if parsed.scheme() == "https" {
        "wss"
    } else {
        "ws"
    };
    parsed.set_scheme(ws_scheme).map_err(|()| {
        GenerationError::InvalidInstanceUrl(clean_http_url.to_owned(), "bad scheme")
    })?;
    parsed.set_path("/ws");
    parsed.query_pairs_mut().append_pair("clientId", client_id);
    Ok(parsed.into())
}

async fn run_ws_loop(
    ws_url: String,
    cancel: CancellationToken,
    runs: Arc<Mutex<HashMap<String, ActiveRunSubscription>>>,
    aliases: Arc<Mutex<HashMap<String, String>>>,
    events: EventBus,
    mut ready_tx: Option<oneshot::Sender<()>>,
) {
    while !cancel.is_cancelled() {
        let connect_fut = connect_async(&ws_url);
        let stream_res = tokio::select! {
            biased;
            () = cancel.cancelled() => return,
            res = connect_fut => res,
        };
        let Ok((mut ws_stream, _)) = stream_res else {
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(Duration::from_millis(500)) => continue,
            }
        };

        let feature_flags = serde_json::json!({
            "type": "feature_flags",
            "data": { "supports_preview_metadata": true },
        })
        .to_string();
        let _ = ws_stream.send(Message::Text(feature_flags.into())).await;
        if let Some(tx) = ready_tx.take() {
            let _ = tx.send(());
        }

        loop {
            let next_msg = tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    let _ = ws_stream.close(None).await;
                    return;
                }
                msg = ws_stream.next() => msg,
            };
            match next_msg {
                Some(Ok(Message::Text(text))) => {
                    if let Some(ev) = decode_text_ws_message(&text) {
                        dispatch_ws_event(&runs, &aliases, &events, ev);
                    }
                }
                Some(Ok(Message::Binary(bin))) => {
                    if let Some(ev) = decode_binary_preview(&bin) {
                        dispatch_ws_event(&runs, &aliases, &events, ev);
                    }
                }
                Some(Ok(Message::Ping(payload))) => {
                    let _ = ws_stream.send(Message::Pong(payload)).await;
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => {}
            }
        }

        tokio::select! {
            () = cancel.cancelled() => return,
            () = tokio::time::sleep(Duration::from_millis(400)) => {}
        }
    }
}

fn dispatch_ws_event(
    runs: &Arc<Mutex<HashMap<String, ActiveRunSubscription>>>,
    aliases: &Arc<Mutex<HashMap<String, String>>>,
    events: &EventBus,
    ev: ComfyWsEvent,
) {
    let raw_prompt_id = ev.prompt_id();
    let prompt_id = aliases
        .lock()
        .ok()
        .and_then(|map| map.get(raw_prompt_id).cloned())
        .unwrap_or_else(|| raw_prompt_id.to_owned());
    let (tx_opt, resource_ref) = if let Ok(map) = runs.lock() {
        if let Some(sub) = map.get(&prompt_id) {
            (Some(sub.tx.clone()), sub.resource_ref.clone())
        } else {
            (
                None,
                ResourceRef {
                    kind: ResourceKind::Run,
                    id: prompt_id.clone(),
                },
            )
        }
    } else {
        (
            None,
            ResourceRef {
                kind: ResourceKind::Run,
                id: prompt_id.clone(),
            },
        )
    };

    match &ev {
        ComfyWsEvent::Progress {
            node_id,
            value,
            max,
            ..
        } => {
            events.publish(
                Some(resource_ref),
                Sensitivity::UserContent,
                DomainEvent::ComfyProgress {
                    prompt_id: prompt_id.clone(),
                    node_id: node_id.clone(),
                    value: *value,
                    max: *max,
                },
            );
        }
        ComfyWsEvent::Preview {
            node_id,
            mime_type,
            data_url,
            ..
        } => {
            events.publish(
                Some(resource_ref),
                Sensitivity::SensitiveMedia,
                DomainEvent::ComfyPreview {
                    prompt_id: prompt_id.clone(),
                    node_id: node_id.clone(),
                    mime_type: mime_type.clone(),
                    data_url: data_url.clone(),
                },
            );
        }
        _ => {}
    }

    if let Some(tx) = tx_opt {
        let _ = tx.send(ev);
    }
}

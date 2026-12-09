#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message as AxumWsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use image::{ImageFormat, Rgba, RgbaImage};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::broadcast;

pub fn make_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    let img = RgbaImage::from_pixel(width, height, Rgba(rgba));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png).unwrap();
    buf.into_inner()
}

pub fn encode_preview_frame(prompt_id: &str, node_id: &str, png: &[u8]) -> Vec<u8> {
    let meta = json!({
        "prompt_id": prompt_id,
        "node_id": node_id,
        "image_type": "image/png"
    })
    .to_string();
    let meta_bytes = meta.as_bytes();
    let mut frame = Vec::with_capacity(8 + meta_bytes.len() + png.len());
    frame.extend_from_slice(&4_u32.to_be_bytes());
    frame.extend_from_slice(&(meta_bytes.len() as u32).to_be_bytes());
    frame.extend_from_slice(meta_bytes);
    frame.extend_from_slice(png);
    frame
}

pub fn minimal_litegraph_workflow() -> Value {
    json!({
        "nodes": [
            {
                "id": 1,
                "type": "CLIPTextEncode",
                "title": "Positive Prompt",
                "mode": 0,
                "inputs": [],
                "outputs": [{ "name": "CONDITIONING", "type": "CONDITIONING", "links": [1] }],
                "widgets_values": ["default positive"]
            },
            {
                "id": 2,
                "type": "CLIPTextEncode",
                "title": "Negative Prompt",
                "mode": 0,
                "inputs": [],
                "outputs": [{ "name": "CONDITIONING", "type": "CONDITIONING", "links": [2] }],
                "widgets_values": ["default negative"]
            },
            {
                "id": 3,
                "type": "KSampler",
                "mode": 0,
                "inputs": [
                    { "name": "positive", "type": "CONDITIONING", "link": 1 },
                    { "name": "negative", "type": "CONDITIONING", "link": 2 }
                ],
                "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [3] }],
                "widgets_values": [12345, "fixed", 20, 7.0, "euler", "normal", 1.0]
            },
            {
                "id": 9,
                "type": "SaveImage",
                "mode": 0,
                "inputs": [{ "name": "images", "type": "IMAGE", "link": 3 }],
                "outputs": [],
                "widgets_values": ["workbench"]
            }
        ],
        "links": [
            [1, 1, 0, 3, 0, "CONDITIONING"],
            [2, 2, 0, 3, 1, "CONDITIONING"],
            [3, 3, 0, 9, 0, "LATENT"]
        ],
        "extra": {
            "prompt_ide": {
                "outputStages": {
                    "8": "base",
                    "9": "final"
                }
            }
        }
    })
}

#[derive(Clone)]
pub struct MockComfyState {
    pub is_gpu: bool,
    pub preview_method_seen: Arc<Mutex<Option<String>>>,
    pub feature_flags_seen: Arc<Mutex<bool>>,
    pub ws_tx: broadcast::Sender<AxumWsMessage>,
    pub history: Arc<Mutex<HashMap<String, Value>>>,
    pub images: Arc<HashMap<String, Vec<u8>>>,
}

pub async fn spawn_mock_comfy(state: MockComfyState) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route("/system_stats", get(handle_system_stats))
        .route("/object_info", get(|| async { Json(json!({})) }))
        .route(
            "/queue",
            get(|| async { Json(json!({ "queue_running": [], "queue_pending": [] })) }),
        )
        .route("/prompt", post(handle_prompt))
        .route("/history/{id}", get(handle_history))
        .route("/view", get(handle_view))
        .route("/ws", get(handle_ws))
        .with_state(state);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

async fn handle_system_stats(State(state): State<MockComfyState>) -> Json<Value> {
    let dev_type = if state.is_gpu { "cuda" } else { "cpu" };
    Json(json!({
        "devices": [{ "name": "mock-device", "type": dev_type }]
    }))
}

async fn handle_prompt(
    State(state): State<MockComfyState>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let prompt_id = body
        .get("prompt_id")
        .and_then(Value::as_str)
        .unwrap_or("mock-prompt")
        .to_owned();
    let preview_method = body
        .get("extra_data")
        .and_then(|e| e.get("preview_method"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    *state.preview_method_seen.lock().unwrap() = preview_method;

    let prompt_obj = body.get("prompt").cloned().unwrap_or_else(|| json!({}));
    let batch_size = prompt_obj
        .as_object()
        .and_then(|nodes| {
            nodes.values().find_map(|n| {
                n.get("inputs")
                    .and_then(|ins| ins.get("batch_size"))
                    .and_then(Value::as_u64)
            })
        })
        .unwrap_or(1)
        .clamp(1, 8);

    let mut final_refs =
        vec![json!({ "filename": "out_final.png", "subfolder": "", "type": "output" })];
    for idx in 2..=batch_size {
        let name = format!("out_final_{idx}.png");
        if state.images.contains_key(&name) {
            final_refs.push(json!({ "filename": name, "subfolder": "", "type": "output" }));
        }
    }

    let history_entry = json!({
        "prompt": [1, prompt_id, prompt_obj],
        "outputs": {
            "8": { "images": [{ "filename": "out_base.png", "subfolder": "", "type": "output" }] },
            "9": { "images": final_refs }
        }
    });
    state
        .history
        .lock()
        .unwrap()
        .insert(prompt_id.clone(), history_entry);

    let tx = state.ws_tx.clone();
    let preview_png = state.images.get("preview.png").unwrap().clone();
    let pid = prompt_id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(30)).await;
        let _ = tx.send(AxumWsMessage::Text(
            json!({
                "type": "progress",
                "data": { "prompt_id": pid, "node": "3", "value": 10, "max": 20 }
            })
            .to_string()
            .into(),
        ));
        let _ = tx.send(AxumWsMessage::Binary(
            encode_preview_frame(&pid, "3", &preview_png).into(),
        ));
        let _ = tx.send(AxumWsMessage::Text(
            json!({
                "type": "executed",
                "data": {
                    "prompt_id": pid,
                    "node": "8",
                    "output": {
                        "images": [{ "filename": "out_base.png", "subfolder": "", "type": "output" }]
                    }
                }
            })
            .to_string()
            .into(),
        ));
        let _ = tx.send(AxumWsMessage::Text(
            json!({
                "type": "execution_success",
                "data": { "prompt_id": pid }
            })
            .to_string()
            .into(),
        ));
    });

    Json(json!({ "prompt_id": prompt_id, "number": 1, "node_errors": {} }))
}

async fn handle_history(
    State(state): State<MockComfyState>,
    AxumPath(id): AxumPath<String>,
) -> Json<Value> {
    let mut map = serde_json::Map::new();
    if let Some(entry) = state.history.lock().unwrap().get(&id).cloned() {
        map.insert(id, entry);
    }
    Json(Value::Object(map))
}

async fn handle_view(
    State(state): State<MockComfyState>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let filename = params.get("filename").cloned().unwrap_or_default();
    match state.images.get(&filename) {
        Some(bytes) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "image/png")],
            bytes.clone(),
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "missing").into_response(),
    }
}

async fn handle_ws(State(state): State<MockComfyState>, ws: WebSocketUpgrade) -> impl IntoResponse {
    ws.on_upgrade(move |socket| drive_mock_ws(socket, state))
}

async fn drive_mock_ws(mut socket: WebSocket, state: MockComfyState) {
    let mut rx = state.ws_tx.subscribe();
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(AxumWsMessage::Text(txt))) => {
                        if txt.contains("supports_preview_metadata") {
                            *state.feature_flags_seen.lock().unwrap() = true;
                        }
                    }
                    Some(Ok(AxumWsMessage::Close(_))) | None => break,
                    _ => {}
                }
            }
            outgoing = rx.recv() => {
                if let Ok(msg) = outgoing && socket.send(msg).await.is_err() {
                    break;
                }
            }
        }
    }
}

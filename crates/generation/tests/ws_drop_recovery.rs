#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::{BTreeMap, HashMap};
use std::io::Cursor;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message as AxumWsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use image::{ImageFormat, Rgba, RgbaImage};
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use workbench_assets::AssetService;
use workbench_auth::{AuthService, MediaUrlSigner};
use workbench_contracts::{JobStatus, Principal, SubmitGenerationRequest};
use workbench_generation::{ComfyTarget, GenerationService};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::store::StudioStore;

fn make_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    let img = RgbaImage::from_pixel(width, height, Rgba(rgba));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png).unwrap();
    buf.into_inner()
}

fn minimal_litegraph_workflow() -> Value {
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
struct DropWsComfyState {
    ws_tx: broadcast::Sender<AxumWsMessage>,
    drop_after_progress: Arc<AtomicBool>,
    fail_in_history: bool,
    history: Arc<Mutex<HashMap<String, Value>>>,
    images: Arc<HashMap<String, Vec<u8>>>,
}

async fn spawn_drop_ws_comfy(state: DropWsComfyState) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/system_stats",
            get(|| async { Json(json!({ "devices": [{ "name": "cpu", "type": "cpu" }] })) }),
        )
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

async fn handle_prompt(
    State(state): State<DropWsComfyState>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let prompt_id = body
        .get("prompt_id")
        .and_then(Value::as_str)
        .unwrap_or("drop-ws-prompt")
        .to_owned();
    let prompt_obj = body.get("prompt").cloned().unwrap_or_else(|| json!({}));

    let tx = state.ws_tx.clone();
    let history = Arc::clone(&state.history);
    let pid = prompt_id.clone();
    let fail = state.fail_in_history;
    tokio::spawn(async move {
        // Send one progress message, which triggers the WS handler to drop the socket
        // BEFORE execution_success is ever emitted.
        tokio::time::sleep(Duration::from_millis(40)).await;
        let _ = tx.send(AxumWsMessage::Text(
            json!({
                "type": "progress",
                "data": { "prompt_id": pid, "node": "3", "value": 5, "max": 20 }
            })
            .to_string()
            .into(),
        ));

        // Populate /history/{prompt_id} shortly after the WS drops, simulating ComfyUI
        // finishing while the WS connection was reconnecting.
        tokio::time::sleep(Duration::from_millis(120)).await;
        let entry = if fail {
            json!({
                "prompt": [1, pid, prompt_obj],
                "outputs": {},
                "status": {
                    "status_str": "error",
                    "completed": false,
                    "messages": [
                        ["execution_error", {
                            "node_type": "KSampler",
                            "exception_message": "CUDA out of memory"
                        }]
                    ]
                }
            })
        } else {
            json!({
                "prompt": [1, pid, prompt_obj],
                "outputs": {
                    "9": {
                        "images": [
                            { "filename": "out_final.png", "subfolder": "", "type": "output" }
                        ]
                    }
                },
                "status": {
                    "status_str": "success",
                    "completed": true,
                    "messages": []
                }
            })
        };
        history.lock().unwrap().insert(pid, entry);
    });

    Json(json!({ "prompt_id": prompt_id, "number": 1, "node_errors": {} }))
}

async fn handle_history(
    State(state): State<DropWsComfyState>,
    AxumPath(id): AxumPath<String>,
) -> Json<Value> {
    let mut map = serde_json::Map::new();
    if let Some(entry) = state.history.lock().unwrap().get(&id).cloned() {
        map.insert(id, entry);
    }
    Json(Value::Object(map))
}

async fn handle_view(
    State(state): State<DropWsComfyState>,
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

async fn handle_ws(
    State(state): State<DropWsComfyState>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| drive_dropping_ws(socket, state))
}

async fn drive_dropping_ws(mut socket: WebSocket, state: DropWsComfyState) {
    let mut rx = state.ws_tx.subscribe();
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                if matches!(incoming, Some(Ok(AxumWsMessage::Close(_))) | None) {
                    break;
                }
            }
            outgoing = rx.recv() => {
                if let Ok(msg) = outgoing {
                    let _ = socket.send(msg).await;
                    if state.drop_after_progress.swap(false, Ordering::SeqCst) {
                        // Abruptly drop socket mid-run so execution_success is never sent
                        drop(socket);
                        break;
                    }
                }
            }
        }
    }
}

fn new_service() -> (tempfile::TempDir, JobScheduler, GenerationService) {
    let dir = tempdir().unwrap();
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let auth = AuthService::new(store.clone(), bus.clone());
    let signer = MediaUrlSigner::new_random().unwrap();
    let assets = AssetService::new(
        dir.path(),
        store.clone(),
        auth.clone(),
        bus.clone(),
        signer.clone(),
    );
    let jobs = JobScheduler::new(store.clone(), bus.clone());
    // Set a long run_wait_timeout (30s) so tests fail immediately if they wait for timeout
    let gen_svc = GenerationService::new(
        store,
        auth,
        assets,
        jobs.clone(),
        bus,
        signer,
        NetworkHub::new().unwrap(),
    )
    .with_run_wait_timeout(Duration::from_secs(30));
    (dir, jobs, gen_svc)
}

#[tokio::test]
async fn mid_run_ws_drop_recovers_promptly_via_history_polling() {
    let (_dir, jobs, gen_svc) = new_service();
    let final_png = make_png(16, 16, [40, 190, 90, 255]);
    let mut images = HashMap::new();
    images.insert("out_final.png".to_owned(), final_png);

    let (ws_tx, _) = broadcast::channel(16);
    let state = DropWsComfyState {
        ws_tx,
        drop_after_progress: Arc::new(AtomicBool::new(true)),
        fail_in_history: false,
        history: Arc::new(Mutex::new(HashMap::new())),
        images: Arc::new(images),
    };
    let (base_url, srv_handle) = spawn_drop_ws_comfy(state).await;

    let req = SubmitGenerationRequest {
        workflow_name: "ws-drop.json".to_owned(),
        positive: "1girl".to_owned(),
        negative: String::new(),
        collection_id: None,
        scene_id: None,
        title: Some("WS Drop Recovery".to_owned()),
        overrides: BTreeMap::new(),
        input_assets: BTreeMap::new(),
        random_seed: false,
        seed: Some(77),
        batch_size: Some(1),
        request_id: Some("run-ws-drop-ok".to_owned()),
        instance_url: Some(base_url.clone()),
    };
    let (batch, job) = gen_svc
        .submit_single(
            &Principal::Owner,
            ComfyTarget {
                kind: "local".to_owned(),
                name: "Mock".to_owned(),
                url: base_url,
            },
            minimal_litegraph_workflow(),
            req,
        )
        .unwrap();

    let started = Instant::now();
    let runs = gen_svc.execute_batch_job(&job.id, &batch.id).await.unwrap();
    let elapsed = started.elapsed();

    assert!(
        elapsed < Duration::from_secs(6),
        "expected prompt history-poll recovery (<6s), took {elapsed:?}"
    );
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].summary.submission_id, "run-ws-drop-ok");
    assert_eq!(
        jobs.snapshot(&job.id).unwrap().unwrap().status,
        JobStatus::Succeeded
    );
    let detail = gen_svc
        .get_run(&Principal::Owner, "run-ws-drop-ok")
        .unwrap();
    assert_eq!(detail.summary.state, "succeeded");
    assert_eq!(detail.outputs.len(), 1);
    assert_eq!(detail.outputs[0].filename, "out_final.png");

    srv_handle.abort();
}

#[tokio::test]
async fn mid_run_ws_drop_surfaces_history_execution_error_promptly() {
    let (_dir, jobs, gen_svc) = new_service();
    let (ws_tx, _) = broadcast::channel(16);
    let state = DropWsComfyState {
        ws_tx,
        drop_after_progress: Arc::new(AtomicBool::new(true)),
        fail_in_history: true,
        history: Arc::new(Mutex::new(HashMap::new())),
        images: Arc::new(HashMap::new()),
    };
    let (base_url, srv_handle) = spawn_drop_ws_comfy(state).await;

    let req = SubmitGenerationRequest {
        workflow_name: "ws-drop-err.json".to_owned(),
        positive: "1girl".to_owned(),
        negative: String::new(),
        collection_id: None,
        scene_id: None,
        title: Some("WS Drop Error".to_owned()),
        overrides: BTreeMap::new(),
        input_assets: BTreeMap::new(),
        random_seed: false,
        seed: Some(88),
        batch_size: Some(1),
        request_id: Some("run-ws-drop-err".to_owned()),
        instance_url: Some(base_url.clone()),
    };
    let (batch, job) = gen_svc
        .submit_single(
            &Principal::Owner,
            ComfyTarget {
                kind: "local".to_owned(),
                name: "Mock".to_owned(),
                url: base_url,
            },
            minimal_litegraph_workflow(),
            req,
        )
        .unwrap();

    let started = Instant::now();
    let err = gen_svc
        .execute_batch_job(&job.id, &batch.id)
        .await
        .expect_err("history execution_error should fail batch job promptly");
    let elapsed = started.elapsed();

    assert!(
        elapsed < Duration::from_secs(6),
        "expected prompt history error detection (<6s), took {elapsed:?}"
    );
    assert!(
        err.to_string().contains("CUDA out of memory"),
        "expected error to include CUDA out of memory, got: {err}"
    );
    assert_eq!(
        jobs.snapshot(&job.id).unwrap().unwrap().status,
        JobStatus::Failed
    );
    let detail = gen_svc
        .get_run(&Principal::Owner, "run-ws-drop-err")
        .unwrap();
    assert_eq!(detail.summary.state, "failed");
    let err_msg = detail
        .params
        .as_ref()
        .and_then(|p| p.error_message.as_deref())
        .unwrap_or("");
    assert!(
        err_msg.contains("CUDA out of memory"),
        "expected history error message, got: {err_msg}"
    );

    srv_handle.abort();
}

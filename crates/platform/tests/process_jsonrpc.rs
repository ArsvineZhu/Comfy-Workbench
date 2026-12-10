#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tempfile::tempdir;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    LogParams, ProgressParams, PromptReplyParams, PromptRequestParams, VisionOklabParams,
    VisionOklabResult, VisionUnloadParams, VisionUnloadResult, WorkerErrorCode,
};
use workbench_platform::process::{JsonRpcCallbacks, JsonRpcProcess, RpcClientError, SpawnConfig};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn find_python() -> PathBuf {
    let repo_root = repo_root();
    for rel in [".venv/Scripts/python.exe", ".venv/bin/python"] {
        let candidate = repo_root.join(rel);
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(if cfg!(windows) {
        "python.exe"
    } else {
        "python3"
    })
}

const MOCK_WORKER_PY: &str = r#"
import json, os, sys, threading, time

rpc_fd = os.dup(1)
rpc_out = os.fdopen(rpc_fd, "w", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr

write_lock = threading.Lock()
cancel_events = {}
prompt_events = {}
prompt_replies = {}

def emit(obj):
    with write_lock:
        rpc_out.write(json.dumps(obj) + "\n")
        rpc_out.flush()

# Emit intentional noise on raw fd 1 and stderr to verify resilience
with write_lock:
    rpc_out.write("NON_JSON_BANNER_NOISE\n")
    rpc_out.flush()
print("worker started on redirected stdout->stderr", flush=True)

def handle_req(req):
    rid = req["id"]
    method = req["method"]
    params = req.get("params") or {}
    ev = threading.Event()
    cancel_events[rid] = ev
    if method == "echo_with_prompt":
        emit({"jsonrpc": "2.0", "method": "$/progress", "params": {"requestId": rid, "stage": "step1", "current": 1, "total": 2, "message": "working"}})
        emit({"jsonrpc": "2.0", "method": "$/log", "params": {"requestId": rid, "level": "info", "message": "requesting confirmation"}})
        pid = "prompt-42"
        pev = threading.Event()
        prompt_events[pid] = pev
        emit({"jsonrpc": "2.0", "method": "$/prompt_request", "params": {"requestId": rid, "promptId": pid, "kind": "confirm", "prompt": "Say hi", "url": None}})
        pev.wait(timeout=5.0)
        reply = prompt_replies.pop(pid, {"reply": "", "cancelled": True})
        emit({"jsonrpc": "2.0", "id": rid, "result": {"echo": params.get("text"), "reply": reply["reply"]}})
    elif method == "slow":
        for _ in range(100):
            if ev.wait(0.05):
                emit({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "cancelled", "data": {"errorCode": "CANCELLED"}}})
                return
        emit({"jsonrpc": "2.0", "id": rid, "result": {"done": True}})
    elif method == "unknown_error_code":
        emit({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "google auth failed", "data": {"errorCode": "AUTH_FAILED"}}})
    elif method == "log_burst":
        tag = params.get("tag", "")
        for idx in range(3):
            emit({"jsonrpc": "2.0", "method": "$/log", "params": {"requestId": rid, "level": "info", "message": f"{tag}:{idx}"}})
            time.sleep(0.02)
        emit({"jsonrpc": "2.0", "id": rid, "result": {"tag": tag}})
    elif method == "ping":
        emit({"jsonrpc": "2.0", "id": rid, "result": {"pong": True}})
    elif method == "hang":
        ev.wait(timeout=30.0)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    if msg.get("method") == "$/cancel":
        cid = msg["params"]["id"]
        if cid in cancel_events:
            cancel_events[cid].set()
    elif msg.get("method") == "$/prompt_reply":
        p = msg["params"]
        pid = p["promptId"]
        prompt_replies[pid] = p
        if pid in prompt_events:
            prompt_events[pid].set()
    elif "id" in msg and "method" in msg:
        threading.Thread(target=handle_req, args=(msg,), daemon=True).start()
"#;

#[tokio::test]
async fn jsonrpc_process_handles_progress_prompt_noise_and_cancel() {
    let progress_seen = Arc::new(Mutex::new(Vec::<ProgressParams>::new()));
    let logs_seen = Arc::new(Mutex::new(Vec::<LogParams>::new()));
    let stderr_seen = Arc::new(Mutex::new(Vec::<String>::new()));

    let p_store = Arc::clone(&progress_seen);
    let l_store = Arc::clone(&logs_seen);
    let s_store = Arc::clone(&stderr_seen);

    let callbacks = JsonRpcCallbacks {
        on_progress: Some(Arc::new(move |p| p_store.lock().unwrap().push(p))),
        on_log: Some(Arc::new(move |l| l_store.lock().unwrap().push(l))),
        on_prompt: Some(Arc::new(|req: PromptRequestParams| {
            Box::pin(async move {
                assert_eq!(req.prompt_id, "prompt-42");
                PromptReplyParams {
                    prompt_id: req.prompt_id,
                    reply: "approved-from-rust".to_owned(),
                    cancelled: false,
                }
            })
        })),
        on_stderr: Some(Arc::new(move |line| s_store.lock().unwrap().push(line))),
    };

    let config = SpawnConfig::new(find_python())
        .args(["-u", "-c", MOCK_WORKER_PY])
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1");

    let worker = JsonRpcProcess::spawn(&config, callbacks).unwrap();

    // 1. Round-trip with progress + log + prompt_request/prompt_reply + stdout noise resilience
    let res: serde_json::Value = worker
        .call(
            "echo_with_prompt",
            &serde_json::json!({ "text": "hello" }),
            CancellationToken::new(),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    assert_eq!(res["echo"], "hello");
    assert_eq!(res["reply"], "approved-from-rust");
    assert!(!progress_seen.lock().unwrap().is_empty());
    assert!(
        logs_seen
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.message == "requesting confirmation")
    );
    assert!(
        worker
            .stderr_tail()
            .iter()
            .any(|l| l.contains("worker started"))
    );
    assert!(!stderr_seen.lock().unwrap().is_empty());

    // 2. Cooperative $/cancel round-trip
    let cancel = CancellationToken::new();
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        cancel_trigger.cancel();
    });

    let err = worker
        .call::<_, serde_json::Value>(
            "slow",
            &serde_json::json!({}),
            cancel,
            Duration::from_secs(3),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(
            &err,
            RpcClientError::Remote { error, .. }
                if error.data.as_ref().map(|d| d.error_code) == Some(WorkerErrorCode::Cancelled)
        ),
        "expected remote CANCELLED error, got: {err:?}"
    );

    worker.shutdown(Duration::from_secs(2)).await.unwrap();
}

#[tokio::test]
async fn jsonrpc_process_rejects_pending_call_immediately_on_unknown_error_code() {
    let config = SpawnConfig::new(find_python())
        .args(["-u", "-c", MOCK_WORKER_PY])
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1");

    let worker = JsonRpcProcess::spawn(&config, JsonRpcCallbacks::default()).unwrap();

    let res = tokio::time::timeout(
        Duration::from_secs(3),
        worker.call::<_, serde_json::Value>(
            "unknown_error_code",
            &serde_json::json!({}),
            CancellationToken::new(),
            Duration::from_secs(1),
        ),
    )
    .await
    .expect("unknown errorCode frame must reject immediately instead of hanging");

    assert!(
        matches!(
            &res,
            Err(RpcClientError::Protocol(msg)) if msg.contains("AUTH_FAILED")
        ),
        "expected RpcClientError::Protocol containing AUTH_FAILED, got: {res:?}"
    );

    // Subsequent valid RPC call on the same process must continue working cleanly.
    let ping: serde_json::Value = worker
        .call(
            "ping",
            &serde_json::json!({}),
            CancellationToken::new(),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    assert_eq!(ping["pong"], true);

    worker.shutdown(Duration::from_secs(2)).await.unwrap();
}

#[tokio::test]
async fn jsonrpc_process_round_trips_real_python_vision_worker() {
    let dir = tempdir().unwrap();
    let image_path = dir.path().join("sample.ppm");
    let mut ppm = b"P6\n2 2\n255\n".to_vec();
    ppm.extend_from_slice(&[220, 40, 60, 220, 40, 60, 30, 120, 210, 30, 120, 210]);
    std::fs::write(&image_path, ppm).unwrap();

    let python_root = repo_root().join("python");
    let config = SpawnConfig::new(find_python())
        .args(["-u", "-m", "workbench_worker.vision_worker"])
        .env("PYTHONPATH", python_root.to_string_lossy().as_ref())
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1");

    let worker = JsonRpcProcess::spawn(&config, JsonRpcCallbacks::default()).unwrap();

    let unload: VisionUnloadResult = worker
        .call(
            "vision.unload",
            &VisionUnloadParams {
                model_kind: Some("all".to_owned()),
            },
            CancellationToken::new(),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert!(unload.unloaded.is_empty());

    let oklab: VisionOklabResult = worker
        .call(
            "vision.oklab",
            &VisionOklabParams {
                image_path: image_path.to_string_lossy().into_owned(),
                mask_path: None,
                threshold: Some(0.5),
                color_count: Some(2),
            },
            CancellationToken::new(),
            Duration::from_secs(10),
        )
        .await
        .unwrap();
    assert_eq!(oklab.width, 2);
    assert_eq!(oklab.height, 2);
    assert!(!oklab.is_subject);
    assert!(!oklab.swatches.is_empty());

    worker.shutdown(Duration::from_secs(2)).await.unwrap();
}

#[tokio::test]
async fn jsonrpc_call_with_callbacks_isolates_concurrent_request_streams() {
    let config = SpawnConfig::new(find_python())
        .args(["-u", "-c", MOCK_WORKER_PY])
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1");
    let worker = JsonRpcProcess::spawn(&config, JsonRpcCallbacks::default()).unwrap();

    let logs_a = Arc::new(Mutex::new(Vec::<String>::new()));
    let logs_b = Arc::new(Mutex::new(Vec::<String>::new()));
    let la = Arc::clone(&logs_a);
    let lb = Arc::clone(&logs_b);

    let alpha_payload = serde_json::json!({ "tag": "alpha" });
    let beta_payload = serde_json::json!({ "tag": "beta" });
    let (res_a, res_b) = tokio::join!(
        worker.call_with_callbacks::<_, serde_json::Value>(
            "log_burst",
            &alpha_payload,
            CancellationToken::new(),
            Duration::from_secs(2),
            Some(JsonRpcCallbacks {
                on_log: Some(Arc::new(move |l| la.lock().unwrap().push(l.message))),
                ..JsonRpcCallbacks::default()
            }),
        ),
        worker.call_with_callbacks::<_, serde_json::Value>(
            "log_burst",
            &beta_payload,
            CancellationToken::new(),
            Duration::from_secs(2),
            Some(JsonRpcCallbacks {
                on_log: Some(Arc::new(move |l| lb.lock().unwrap().push(l.message))),
                ..JsonRpcCallbacks::default()
            }),
        ),
    );
    assert_eq!(res_a.unwrap()["tag"], "alpha");
    assert_eq!(res_b.unwrap()["tag"], "beta");

    let a_msgs = logs_a.lock().unwrap().clone();
    let b_msgs = logs_b.lock().unwrap().clone();
    assert_eq!(a_msgs, vec!["alpha:0", "alpha:1", "alpha:2"]);
    assert_eq!(b_msgs, vec!["beta:0", "beta:1", "beta:2"]);

    worker.shutdown(Duration::from_secs(2)).await.unwrap();
}

#[tokio::test]
async fn jsonrpc_cleans_up_pending_on_timeout_and_wakes_inflight_on_kill_and_shutdown() {
    let config = SpawnConfig::new(find_python())
        .args(["-u", "-c", MOCK_WORKER_PY])
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1");

    // 1. Timeout drops the future cleanly and subsequent RPC calls continue working;
    //    kill() wakes an in-flight hanging call immediately instead of hanging forever.
    let worker_kill =
        Arc::new(JsonRpcProcess::spawn(&config, JsonRpcCallbacks::default()).unwrap());
    let timed_out = tokio::time::timeout(
        Duration::from_millis(80),
        worker_kill.call::<_, serde_json::Value>(
            "hang",
            &serde_json::json!({}),
            CancellationToken::new(),
            Duration::from_millis(50),
        ),
    )
    .await;
    assert!(timed_out.is_err());

    let ping: serde_json::Value = worker_kill
        .call(
            "ping",
            &serde_json::json!({}),
            CancellationToken::new(),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    assert_eq!(ping["pong"], true);

    let inflight_worker = Arc::clone(&worker_kill);
    let inflight = tokio::spawn(async move {
        inflight_worker
            .call::<_, serde_json::Value>(
                "hang",
                &serde_json::json!({}),
                CancellationToken::new(),
                Duration::from_secs(5),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    worker_kill.kill().await.unwrap();
    let kill_res = tokio::time::timeout(Duration::from_secs(2), inflight)
        .await
        .expect("in-flight call must not hang after kill()")
        .unwrap();
    assert!(matches!(kill_res, Err(RpcClientError::WorkerExited)));

    // 2. shutdown() also wakes an in-flight hanging call promptly.
    let worker_shut =
        Arc::new(JsonRpcProcess::spawn(&config, JsonRpcCallbacks::default()).unwrap());
    let inflight_worker2 = Arc::clone(&worker_shut);
    let inflight2 = tokio::spawn(async move {
        inflight_worker2
            .call::<_, serde_json::Value>(
                "hang",
                &serde_json::json!({}),
                CancellationToken::new(),
                Duration::from_secs(5),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    worker_shut
        .shutdown(Duration::from_millis(200))
        .await
        .unwrap();
    let shut_res = tokio::time::timeout(Duration::from_secs(2), inflight2)
        .await
        .expect("in-flight call must not hang after shutdown()")
        .unwrap();
    assert!(matches!(shut_res, Err(RpcClientError::WorkerExited)));
}

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use chrono::Utc;
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use workbench_auth::AuthService;
use workbench_compute::{
    BoxFuture, ColabCallOptions, ColabProvider, ColabRemoteOps, ColabUpRequest, ColabWorkerConfig,
    ComputeError, ComputeService, ExternalComfyProvider, LocalComfyConfig, LocalProvider,
    SshTunnelManager, SshTunnelSpec, build_proxy_command, build_ssh_args, is_ssh_slot_occupied,
    load_last_colab_tunnel, save_last_colab_tunnel, ssh_null_device,
};
use workbench_contracts::{
    AgentCapability, ColabClearSshParams, ColabClearSshResult, ColabDriveParams, ColabDriveResult,
    ColabExecParams, ColabExecResult, ColabKernelDeleteParams, ColabKernelDeleteResult,
    ColabKernelListParams, ColabKernelListResult, ColabKernelStartBgParams,
    ColabKernelStartBgResult, ColabSessionCreateParams, ColabSessionCreateResult,
    ColabSessionStopParams, ColabSessionStopResult, ColabSessionsListResult,
    ColabUploadChunkedParams, ColabUploadChunkedResult, ColabVisionBatchParams,
    ColabVisionBatchResult, DomainEvent, JobStatus, PromptReplyParams, SavedColabTunnel,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::process::SpawnConfig;
use workbench_platform::store::StudioStore;

fn find_python() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let venv = root.join(".venv/Scripts/python.exe");
    if venv.is_file() {
        return venv;
    }
    PathBuf::from("python")
}

#[test]
fn ssh_tunnel_windows_posix_slashes_percent_escape_and_msys_detection() {
    let proxy = build_proxy_command(
        "sess%1",
        Path::new(r"C:\Users\Dev 100%\.ssh\id_ed25519"),
        Some(r"C:\Program Files\Colab\colab.exe"),
        true,
    );
    assert!(proxy.contains("\"C:/Program Files/Colab/colab.exe\""));
    assert!(proxy.contains("\"C:/Users/Dev 100%%/.ssh/id_ed25519\""));
    assert!(proxy.contains("sess%%1"));
    assert!(!proxy.contains('\\'));

    let dir = tempdir().unwrap();
    let msys_dir = dir.path().join("msys");
    let win32_dir = dir.path().join("win32");
    std::fs::create_dir_all(&msys_dir).unwrap();
    std::fs::create_dir_all(&win32_dir).unwrap();
    std::fs::write(msys_dir.join("msys-2.0.dll"), b"").unwrap();

    let msys_ssh = msys_dir.join("ssh.exe");
    let win32_ssh = win32_dir.join("ssh.exe");
    assert_eq!(ssh_null_device(&msys_ssh, true), "/dev/null");
    assert_eq!(ssh_null_device(&win32_ssh, true), "NUL");
    assert_eq!(ssh_null_device(&win32_ssh, false), "/dev/null");

    let spec = SshTunnelSpec::new("gpu-l4", PathBuf::from(r"C:\keys\colab_key"), 8189);
    let args = build_ssh_args(&spec, &msys_ssh, true);
    assert!(args.iter().any(|a| a == "UserKnownHostsFile=/dev/null"));
    assert!(args.iter().any(|a| a == "ExitOnForwardFailure=yes"));
    assert_eq!(args.last().map(String::as_str), Some("root@colab-runtime"));

    assert!(is_ssh_slot_occupied(
        "Error: HTTP 429 already-active tunnel"
    ));
    assert!(is_ssh_slot_occupied("429 Too Many Requests: session limit"));
    assert!(!is_ssh_slot_occupied("Connection refused"));
}

struct MockClearOps {
    cleared_calls: Arc<AtomicUsize>,
}

impl ColabRemoteOps for MockClearOps {
    fn list_sessions(
        &self,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionsListResult, ComputeError>> {
        Box::pin(async { Ok(ColabSessionsListResult { sessions: vec![] }) })
    }
    fn create_session(
        &self,
        _params: ColabSessionCreateParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabSessionCreateResult, ComputeError>> {
        Box::pin(async { Err(ComputeError::Internal("unused".to_owned())) })
    }
    fn stop_session(
        &self,
        _params: ColabSessionStopParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionStopResult, ComputeError>> {
        Box::pin(async { Ok(ColabSessionStopResult { stopped: true }) })
    }
    fn check_drive(
        &self,
        _params: ColabDriveParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        Box::pin(async { Ok(ColabDriveResult { mounted: true }) })
    }
    fn mount_drive(
        &self,
        _params: ColabDriveParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        Box::pin(async { Ok(ColabDriveResult { mounted: true }) })
    }
    fn exec_script(
        &self,
        _params: ColabExecParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabExecResult, ComputeError>> {
        Box::pin(async { Err(ComputeError::Internal("unused".to_owned())) })
    }
    fn upload_chunked(
        &self,
        _params: ColabUploadChunkedParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabUploadChunkedResult, ComputeError>> {
        Box::pin(async { Err(ComputeError::Internal("unused".to_owned())) })
    }
    fn list_kernels(
        &self,
        _params: ColabKernelListParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelListResult, ComputeError>> {
        Box::pin(async { Ok(ColabKernelListResult { kernels: vec![] }) })
    }
    fn delete_kernel(
        &self,
        _params: ColabKernelDeleteParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelDeleteResult, ComputeError>> {
        Box::pin(async { Ok(ColabKernelDeleteResult { deleted: true }) })
    }
    fn start_bg_kernel(
        &self,
        _params: ColabKernelStartBgParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelStartBgResult, ComputeError>> {
        Box::pin(async { Err(ComputeError::Internal("unused".to_owned())) })
    }
    fn vision_batch(
        &self,
        _params: ColabVisionBatchParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabVisionBatchResult, ComputeError>> {
        Box::pin(async { Err(ComputeError::Internal("unused".to_owned())) })
    }
    fn clear_ssh_sessions(
        &self,
        _params: ColabClearSshParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabClearSshResult, ComputeError>> {
        self.cleared_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(ColabClearSshResult { cleared: 1 }) })
    }
}

#[tokio::test]
async fn ssh_tunnel_manager_recovers_from_http_429_and_clears_remote_slot() {
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_port = probe.local_addr().unwrap().port();
    drop(probe);

    let fail_script = "import sys; sys.stderr.write('HTTP 429 already-active session limit\\n'); sys.stderr.flush(); sys.exit(255)";
    let ok_script = format!(
        "import socket, time; s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); \
         s.bind(('127.0.0.1', {local_port})); s.listen(2); time.sleep(30)"
    );

    let cleared = Arc::new(AtomicUsize::new(0));
    let mock_ops = MockClearOps {
        cleared_calls: Arc::clone(&cleared),
    };
    let manager = SshTunnelManager::default();
    let mut spec = SshTunnelSpec::new("gpu-l4", PathBuf::from("dummy_key"), local_port);
    spec.startup_timeout = Duration::from_secs(5);

    let python = find_python();
    let status = manager
        .start_tunnel_with_spawn(
            &spec,
            |attempt| {
                let code = if attempt == 0 {
                    fail_script
                } else {
                    ok_script.as_str()
                };
                SpawnConfig::new(&python).args(["-c", code])
            },
            Some(&mock_ops),
            CancellationToken::new(),
        )
        .await
        .unwrap();

    assert!(status.active);
    assert_eq!(status.local_port, Some(local_port));
    assert_eq!(cleared.load(Ordering::SeqCst), 1);
    assert!(manager.stop_tunnel().await.unwrap());
    assert!(!manager.status().await.active);
}

const MOCK_COLAB_WORKER_PY: &str = r#"import json, sys

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" not in msg:
        continue
    rid = msg["id"]
    method = msg["method"]
    if method == "colab.auth.status":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "authenticated": True,
            "account": "dev@example.com",
            "credentialsPath": "C:\\Users\\secret\\creds.json"
        }})
    elif method == "colab.sessions.list":
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessions": []}})
    elif method == "colab.sessions.create":
        send({"jsonrpc": "2.0", "id": rid, "result": {"session": {
            "name": msg["params"]["session"],
            "endpoint": "m-s-123",
            "hardware": "L4",
            "shape": "STANDARD",
            "variant": "GPU",
            "isTracked": True
        }}})
    elif method == "colab.drive.check":
        send({"jsonrpc": "2.0", "id": rid, "result": {"mounted": False}})
    elif method == "colab.drive.mount":
        send({"jsonrpc": "2.0", "method": "$/prompt_request", "params": {
            "requestId": rid,
            "promptId": "drive-auth-1",
            "kind": "colab_drivemount_auth",
            "prompt": "Paste auth code",
            "url": "https://accounts.google.com/o/oauth2/auth"
        }})
        reply_line = sys.stdin.readline()
        reply = json.loads(reply_line)
        ok = reply.get("method") == "$/prompt_reply" and reply["params"]["reply"] == "AUTH-CODE-42"
        send({"jsonrpc": "2.0", "id": rid, "result": {"mounted": ok}})
    elif method == "colab.sessions.usage":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "balance": 42.5,
            "rateHourly": 2.0,
            "activeAssignments": 1
        }})
    elif method == "colab.exec":
        script = msg["params"]["script"]
        assert '_CFG_B64 = "' in script, "missing _CFG_B64 in remote script"
        if "SETUP_COMPLETE" in script:
            send({"jsonrpc": "2.0", "id": rid, "result": {"exitCode": 0, "output": "SETUP_COMPLETE\n"}})
        elif "COMFYUI_READY" in script:
            send({"jsonrpc": "2.0", "id": rid, "result": {"exitCode": 0, "output": "COMFYUI_READY on 127.0.0.1:8188\n"}})
        else:
            send({"jsonrpc": "2.0", "id": rid, "result": {"exitCode": 0, "output": "OK\n"}})
    else:
        send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
"#;

#[tokio::test]
async fn colab_drivemount_waiting_input_round_trip_and_agent_approval_gate() {
    let dir = tempdir().unwrap();
    let worker_script = dir.path().join("mock_colab_worker.py");
    std::fs::write(&worker_script, MOCK_COLAB_WORKER_PY).unwrap();

    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let auth = AuthService::new(store.clone(), bus.clone());
    let jobs = JobScheduler::new(store.clone(), bus.clone());
    let network = NetworkHub::new().unwrap();
    let tunnel = SshTunnelManager::default();
    let local = LocalProvider::new(LocalComfyConfig::default(), network.clone());
    let external = ExternalComfyProvider::new(vec![], network.clone());
    let mut cfg = ColabWorkerConfig::python_module(find_python());
    cfg.args = vec![
        "-u".to_owned(),
        worker_script.to_string_lossy().into_owned(),
    ];
    let colab = ColabProvider::new(cfg, network, tunnel.clone());
    let svc = ComputeService::new(
        store.clone(),
        bus.clone(),
        jobs.clone(),
        local,
        colab.clone(),
        external,
        tunnel,
    );

    // Agent without ComputeControl is forbidden; Agent with ComputeControl enters AwaitingApproval
    let read_tok = auth
        .mint_token("Reader", vec![AgentCapability::ComputeRead], None)
        .unwrap();
    let reader = auth.verify_token(&read_tok.token).unwrap();
    let ctrl_tok = auth
        .mint_token("Operator", vec![AgentCapability::ComputeControl], None)
        .unwrap();
    let operator = auth.verify_token(&ctrl_tok.token).unwrap();

    let mut req = ColabUpRequest::new("gpu-l4", dir.path().join("id_ed25519"));
    req.open_tunnel = false;

    assert!(matches!(
        svc.colab_up(&reader, &req),
        Err(ComputeError::Auth(_))
    ));
    let snap = svc.colab_up(&operator, &req).unwrap();
    assert_eq!(snap.status, JobStatus::AwaitingApproval);

    // Auth status strips credentialsPath (no host path leaked)
    let auth_state = svc
        .colab_auth_status(&reader, CancellationToken::new())
        .await
        .unwrap();
    assert!(auth_state.authenticated);
    assert_eq!(auth_state.account.as_deref(), Some("dev@example.com"));
    let auth_json = serde_json::to_string(&auth_state).unwrap();
    assert!(!auth_json.contains("creds.json"));

    // Owner approves -> execute_colab_up_job hits WaitingInput on drivemount -> user replies -> Succeeded!
    jobs.approve(&snap.id).unwrap();
    let mut ev_rx = bus.subscribe_raw();
    let jobs_reply = jobs.clone();
    let jid_reply = snap.id.clone();
    let responder = tokio::spawn(async move {
        while let Ok(tagged) = ev_rx.recv().await {
            if let DomainEvent::JobStateChanged {
                job_id,
                status: JobStatus::WaitingInput,
                pending_prompt: Some(prompt),
                ..
            } = tagged.event
                && job_id == jid_reply
            {
                assert_eq!(prompt.prompt_id, "drive-auth-1");
                jobs_reply
                    .submit_input(
                        &job_id,
                        PromptReplyParams {
                            prompt_id: prompt.prompt_id,
                            reply: "AUTH-CODE-42".to_owned(),
                            cancelled: false,
                        },
                    )
                    .unwrap();
                break;
            }
        }
    });

    svc.execute_colab_up_job(&snap.id, &req).await.unwrap();
    responder.await.unwrap();
    assert_eq!(
        jobs.snapshot(&snap.id).unwrap().unwrap().status,
        JobStatus::Succeeded
    );

    // SavedColabTunnel round-trip in runtime_state
    let saved = SavedColabTunnel {
        session: "gpu-l4".to_owned(),
        local_port: 8189,
        remote_port: 8188,
        updated_at: Utc::now(),
    };
    save_last_colab_tunnel(&store, &saved).unwrap();
    let loaded = load_last_colab_tunnel(&store).unwrap().unwrap();
    assert_eq!(loaded.session, "gpu-l4");
    assert_eq!(loaded.local_port, 8189);

    colab.shutdown_worker().await.unwrap();
}

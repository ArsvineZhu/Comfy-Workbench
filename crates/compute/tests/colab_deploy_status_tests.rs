#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use workbench_auth::AuthService;
use workbench_compute::remote_scripts::{
    RemoteDeploySpec, build_fetch_models_script, build_link_start_script,
    build_live_sync_extract_script, build_setup_script, extract_share_url, resolve_stage_models,
};
use workbench_compute::stage_catalog::build_stage_catalog;
use workbench_compute::{
    ColabProvider, ColabRuntimeContext, ColabWorkerConfig, ComputeService, ExternalComfyProvider,
    LocalComfyConfig, LocalProvider, SshTunnelManager, SshTunnelSpec, load_last_colab_tunnel,
};
use workbench_contracts::{AgentCapability, Principal};
use workbench_platform::config::{LocalHostConfig, LocalOverrides, Manifest};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::process::SpawnConfig;
use workbench_platform::secrets::MemorySecretStore;
use workbench_platform::store::{StoreError, StudioStore, params};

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

fn decode_injected_cfg(script: &str) -> serde_json::Value {
    let prefix = "_CFG_B64 = \"";
    let start = script.rfind(prefix).expect("missing _CFG_B64") + prefix.len();
    let end = start + script[start..].find('"').expect("missing closing quote");
    let raw = BASE64_STD
        .decode(&script[start..end])
        .expect("valid base64");
    serde_json::from_slice(&raw).expect("valid json payload")
}

#[test]
fn stage_catalog_separates_required_and_optional_tiers() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let manifest = Manifest::from_file(repo_root.join("manifest.toml")).unwrap();
    let catalog = build_stage_catalog(&manifest, &LocalOverrides::default());
    let tier_of = |id: &str| {
        catalog
            .models
            .iter()
            .find(|m| m.id == id)
            .map(|m| m.tier)
            .unwrap()
    };
    assert_eq!(
        tier_of("wai"),
        workbench_contracts::StageModelTier::Required
    );
    assert_eq!(
        tier_of("si_illustrious"),
        workbench_contracts::StageModelTier::StyleLora
    );
    assert_eq!(
        tier_of("cunnystyle"),
        workbench_contracts::StageModelTier::StyleLora
    );
    assert_eq!(
        tier_of("kaltsit_esperanta"),
        workbench_contracts::StageModelTier::CharacterLora
    );
    assert_eq!(
        tier_of("lindverne_v2"),
        workbench_contracts::StageModelTier::CharacterLora
    );
    assert_eq!(
        tier_of("noobai_eps_11"),
        workbench_contracts::StageModelTier::OptionalExtra
    );
}

#[test]
fn remote_script_builders_render_manifest_payloads_and_share_urls() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let manifest = Manifest::from_file(repo_root.join("manifest.toml")).unwrap();
    let mut overrides = LocalOverrides::default();
    overrides.models.hf_endpoint = Some("https://hf-mirror.example.com".to_owned());

    let spec = RemoteDeploySpec {
        drive_root: "/content/drive/MyDrive/ComfyUI_Cloud".to_owned(),
        remote_comfy_root: "/content/ComfyUI".to_owned(),
        remote_nvme_models: "/content/models_nvme".to_owned(),
        pin_commits: true,
        stage_profile: "wai".to_owned(),
        stage_include: vec!["noobai_vpred_10".to_owned()],
        stage_drive_loras: true,
        stage_source: "auto".to_owned(),
        ephemeral_output: false,
        remote_port: 8188,
        include_stager: true,
        restart_comfyui: false,
    };

    let catalog = build_stage_catalog(&manifest, &overrides);
    assert_eq!(catalog.default_profile, "wai");
    let wai_opt = catalog.profiles.iter().find(|p| p.id == "wai").unwrap();
    assert_eq!(wai_opt.model_count, 21);
    assert!(wai_opt.model_ids.contains(&"wai".to_owned()));
    assert!(!wai_opt.model_ids.contains(&"si_illustrious".to_owned()));
    assert!(!wai_opt.model_ids.contains(&"noobai_vpred_10".to_owned()));

    let noob_opt = catalog.profiles.iter().find(|p| p.id == "noobai").unwrap();
    assert!(!noob_opt.model_ids.contains(&"wai".to_owned()));
    assert!(noob_opt.model_ids.contains(&"noobai_vpred_10".to_owned()));
    assert!(noob_opt.model_ids.contains(&"noob_tile_fp16".to_owned()));

    let invalid_err =
        resolve_stage_models(&manifest, &overrides, "wai", &["missing_model".to_owned()])
            .unwrap_err();
    assert!(invalid_err.to_string().contains("Unknown stage model"));

    let setup_cfg = decode_injected_cfg(&build_setup_script(&manifest, &overrides, &spec).unwrap());
    assert_eq!(setup_cfg["comfyui_repo"], manifest.comfyui.repo);
    assert_eq!(setup_cfg["stage_profile"], "wai");
    assert_eq!(setup_cfg["stage_drive_loras"], true);
    let stage_models = setup_cfg["stage_models"].as_array().unwrap();
    assert_eq!(stage_models.len(), 22);
    assert!(
        stage_models
            .iter()
            .filter_map(|m| m["id"].as_str())
            .any(|id| id == "noobai_vpred_10")
    );
    let first_rel = stage_models[0]["rel"].as_str().unwrap();
    assert!(!first_rel.starts_with("models/"));
    assert!(
        stage_models
            .iter()
            .filter_map(|m| m["url"].as_str())
            .any(|u| u.starts_with("https://hf-mirror.example.com/"))
    );

    let link_cfg =
        decode_injected_cfg(&build_link_start_script(&manifest, &overrides, &spec).unwrap());
    assert_eq!(link_cfg["remote_port"], 8188);
    assert_eq!(link_cfg["stage_drive_loras"], true);

    let fetch_cfg = decode_injected_cfg(
        &build_fetch_models_script(&manifest, &overrides, &spec.drive_root, true).unwrap(),
    );
    assert_eq!(fetch_cfg["verify_existing_sha256"], true);
    assert!(!fetch_cfg["hf_models"].as_array().unwrap().is_empty());

    let sync_script = build_live_sync_extract_script(
        &spec.drive_root,
        &spec.remote_comfy_root,
        &["ComfyUI-Prompt-IDE".to_owned()],
        false,
        "/tmp/_comfy_sync.tar.gz",
        &[],
        "deadbeef",
    )
    .unwrap();
    assert!(sync_script.contains("LIVE_SYNC_APPLIED"));

    assert_eq!(
        extract_share_url("log\nSHARE_URL=https://fast-owl-99.trycloudflare.com\n").as_deref(),
        Some("https://fast-owl-99.trycloudflare.com")
    );
    assert_eq!(
        extract_share_url("https://bad_host.trycloudflare.com"),
        None
    );
}

const MOCK_STATUS_WORKER_PY: &str = r#"import json, sys

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    rid = msg.get("id")
    if rid is None:
        continue
    method = msg["method"]
    if method == "colab.auth.status":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "authenticated": True,
            "account": "owner@example.com"
        }})
    elif method == "colab.sessions.usage":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "balance": 42.5,
            "rateHourly": 2.0,
            "activeAssignments": 1
        }})
    elif method == "colab.sessions.list":
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessions": [
            {"name": "comfy-l4", "endpoint": "m-l4-1", "hardware": "NVIDIA L4", "shape": "STANDARD", "variant": "GPU", "isTracked": True},
            {"name": "comfy-extra", "endpoint": "m-t4-2", "hardware": "NVIDIA T4", "shape": "STANDARD", "variant": "GPU", "isTracked": False}
        ]}})
    else:
        send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
"#;

struct StatusFixture {
    _dir: tempfile::TempDir,
    svc: ComputeService,
    auth: AuthService,
    colab: ColabProvider,
    tunnel: SshTunnelManager,
    tunnel_port: u16,
}

async fn spawn_mock_http_tunnel(tunnel: &SshTunnelManager, python: &Path) -> u16 {
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tunnel_port = probe.local_addr().unwrap().port();
    drop(probe);

    let mock_http_py = format!(
        r#"import http.server, json
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({{"devices": [{{"name": "NVIDIA L4", "type": "cuda", "vram_total": 24000000000}}]}}).encode()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
http.server.HTTPServer(("127.0.0.1", {tunnel_port}), H).serve_forever()
"#
    );

    let mut spec = SshTunnelSpec::new("comfy-l4", PathBuf::from("k"), tunnel_port);
    spec.startup_timeout = Duration::from_secs(5);
    spec.clear_stale_slots = false;
    tunnel
        .start_tunnel_with_spawn(
            &spec,
            |_| SpawnConfig::new(python).args(["-c", &mock_http_py]),
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    tunnel_port
}

async fn setup_status_fixture() -> StatusFixture {
    let dir = tempdir().unwrap();
    let comfy_dir = dir.path().join("ComfyUI");
    std::fs::create_dir_all(&comfy_dir).unwrap();
    std::fs::write(comfy_dir.join("main.py"), b"# entry").unwrap();

    let worker_script = dir.path().join("mock_status_worker.py");
    std::fs::write(&worker_script, MOCK_STATUS_WORKER_PY).unwrap();

    let tunnel = SshTunnelManager::default();
    let python = find_python();
    let tunnel_port = spawn_mock_http_tunnel(&tunnel, &python).await;

    let store = StudioStore::open_in_memory().unwrap();
    store
        .with_write(|tx| {
            for k in ["active_instance_url", "last_colab_tunnel"] {
                tx.execute(
                    "INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?1, 'null', '2026-12-08T00:00:00Z')",
                    params![k],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, StoreError>(())
        })
        .unwrap();
    assert!(load_last_colab_tunnel(&store).unwrap().is_none());

    let bus = EventBus::new(64);
    let auth = AuthService::new(store.clone(), bus.clone());
    let jobs = JobScheduler::new(store.clone(), bus.clone());
    let network = NetworkHub::new().unwrap();
    let local = LocalProvider::new(
        LocalComfyConfig {
            host: "127.0.0.1".to_owned(),
            port: tunnel_port,
            name: "Local ComfyUI".to_owned(),
            launch_config: None,
        },
        network.clone(),
    );
    let external = ExternalComfyProvider::new(vec![], network.clone());
    let mut cfg = ColabWorkerConfig::python_module(&python);
    cfg.args = vec![
        "-u".to_owned(),
        worker_script.to_string_lossy().into_owned(),
    ];
    let colab = ColabProvider::new(cfg, network, tunnel.clone());

    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let manifest = Manifest::from_file(repo_root.join("manifest.toml")).unwrap();
    let overrides = LocalOverrides {
        local: LocalHostConfig {
            comfy_root: Some(comfy_dir.to_string_lossy().into_owned()),
            port: Some(tunnel_port),
            ..Default::default()
        },
        ..Default::default()
    };

    let svc = ComputeService::new(
        store,
        bus,
        jobs,
        local,
        colab.clone(),
        external,
        tunnel.clone(),
    )
    .with_runtime_context(ColabRuntimeContext {
        manifest,
        local_overrides: overrides,
        repo_root: Some(repo_root),
        secrets: Arc::new(MemorySecretStore::new()),
    });

    StatusFixture {
        _dir: dir,
        svc,
        auth,
        colab,
        tunnel,
        tunnel_port,
    }
}

#[tokio::test]
async fn compute_status_handles_null_state_dedupes_tunnel_port_and_redacts_agent_paths() {
    let f = setup_status_fixture().await;

    let owner_status = f.svc.status(&Principal::Owner).await.unwrap();
    assert!(owner_status.tunnel.active);
    assert!(owner_status.tunnel.online);
    assert_eq!(owner_status.instances.len(), 2);
    assert!(
        owner_status
            .instances
            .iter()
            .all(|i| i.kind != workbench_contracts::InstanceKind::Local)
    );
    assert_eq!(
        owner_status
            .active
            .as_ref()
            .and_then(|a| a.session_name.as_deref()),
        Some("comfy-l4")
    );
    let usage = owner_status.colab_usage.as_ref().unwrap();
    assert_eq!(usage.estimated_hours, Some(21.3));
    assert_eq!(
        owner_status.local_config.as_ref().map(|c| c.installed),
        Some(true)
    );
    assert!(
        !owner_status
            .local_config
            .as_ref()
            .unwrap()
            .comfy_root
            .is_empty()
    );

    let tok = f
        .auth
        .mint_token("Reader", vec![AgentCapability::ComputeRead], None)
        .unwrap();
    let agent = f.auth.verify_token(&tok.token).unwrap();
    let agent_status = f.svc.status(&agent).await.unwrap();
    assert_eq!(agent_status.local_config.unwrap().comfy_root, "");

    let tunnel_url = format!("http://127.0.0.1:{}/", f.tunnel_port);
    let pinned = f
        .svc
        .set_active_instance(&Principal::Owner, &tunnel_url)
        .await
        .unwrap();
    assert_eq!(
        pinned.active.unwrap().url,
        format!("http://127.0.0.1:{}", f.tunnel_port)
    );

    let cleared = f
        .svc
        .set_active_instance(&Principal::Owner, "")
        .await
        .unwrap();
    assert!(cleared.tunnel.online);

    let _ = f.tunnel.stop_tunnel().await;
    f.colab.shutdown_worker().await.unwrap();
}

const MOCK_CANCELLED_RPC_WORKER_PY: &str = r#"import json, sys

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    rid = msg.get("id")
    if rid is None:
        continue
    method = msg["method"]
    if method == "colab.sessions.list":
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessions": []}})
    elif method == "colab.sessions.create":
        send({
            "jsonrpc": "2.0",
            "id": rid,
            "error": {
                "code": -32000,
                "message": "Colab command cancelled.",
                "data": {"errorCode": "CANCELLED"},
            },
        })
    else:
        send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
"#;

#[tokio::test]
async fn execute_colab_up_job_treats_remote_cancelled_rpc_as_cancelled_without_error() {
    let dir = tempdir().unwrap();
    let worker_py = dir.path().join("mock_cancel_worker.py");
    std::fs::write(&worker_py, MOCK_CANCELLED_RPC_WORKER_PY).unwrap();

    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(32);
    let jobs = JobScheduler::new(store.clone(), bus.clone());
    let network = NetworkHub::new().unwrap();
    let local = LocalProvider::new(
        LocalComfyConfig {
            host: "127.0.0.1".to_owned(),
            port: 18190,
            name: "Local".to_owned(),
            launch_config: None,
        },
        network.clone(),
    );
    let tunnel = SshTunnelManager::default();
    let mut cfg = ColabWorkerConfig::python_module(find_python());
    cfg.args = vec![worker_py.to_string_lossy().into_owned()];
    let colab = ColabProvider::new(cfg, network.clone(), tunnel.clone());
    let external = ExternalComfyProvider::new(Vec::new(), network);
    let svc = ComputeService::new(
        store,
        bus,
        jobs.clone(),
        local,
        colab.clone(),
        external,
        tunnel,
    );

    let mut req = workbench_compute::ColabUpRequest::new("comfy-l4", dir.path().join("k"));
    req.mount_drive = false;
    req.deploy_comfyui = false;
    req.open_tunnel = false;

    let snap = svc.colab_up(&Principal::Owner, &req).unwrap();
    let res = svc.execute_colab_up_job(&snap.id, &req).await;
    assert!(matches!(
        res,
        Err(workbench_compute::ComputeError::Cancelled)
    ));

    let final_snap = jobs.snapshot(&snap.id).unwrap().unwrap();
    assert_eq!(final_snap.status, workbench_contracts::JobStatus::Cancelled);
    assert_eq!(final_snap.error, None);
    colab.shutdown_worker().await.unwrap();
}

struct MockGpuRetryOps {
    fail_attempts: usize,
    calls: std::sync::atomic::AtomicUsize,
}

impl workbench_compute::ColabRemoteOps for MockGpuRetryOps {
    fn list_sessions(
        &self,
        _cancel: CancellationToken,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabSessionsListResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async { Ok(workbench_contracts::ColabSessionsListResult { sessions: vec![] }) })
    }

    fn create_session(
        &self,
        params: workbench_contracts::ColabSessionCreateParams,
        _opts: workbench_compute::ColabCallOptions,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabSessionCreateResult, workbench_compute::ComputeError>,
    > {
        let attempt = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        Box::pin(async move {
            if attempt <= self.fail_attempts {
                return Err(workbench_compute::ComputeError::Rpc(
                    workbench_platform::process::RpcClientError::Remote {
                        code: -32000,
                        message: "Colab returned HTTP 503; L4 is temporarily unavailable."
                            .to_owned(),
                        error: workbench_contracts::RpcError {
                            code: -32000,
                            message: "Colab returned HTTP 503; L4 is temporarily unavailable."
                                .to_owned(),
                            data: Some(workbench_contracts::RpcErrorData {
                                error_code: workbench_contracts::WorkerErrorCode::GpuUnavailable,
                                details: None,
                            }),
                        },
                    },
                ));
            }
            Ok(workbench_contracts::ColabSessionCreateResult {
                session: workbench_contracts::ColabSessionInfo {
                    name: params.session,
                    endpoint: "m-l4-retry".to_owned(),
                    hardware: "NVIDIA L4".to_owned(),
                    shape: "STANDARD".to_owned(),
                    variant: "GPU".to_owned(),
                    is_tracked: true,
                },
            })
        })
    }

    fn stop_session(
        &self,
        _params: workbench_contracts::ColabSessionStopParams,
        _cancel: CancellationToken,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabSessionStopResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async { Ok(workbench_contracts::ColabSessionStopResult { stopped: true }) })
    }

    fn check_drive(
        &self,
        _params: workbench_contracts::ColabDriveParams,
        _cancel: CancellationToken,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabDriveResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async { Ok(workbench_contracts::ColabDriveResult { mounted: true }) })
    }

    fn mount_drive(
        &self,
        _params: workbench_contracts::ColabDriveParams,
        _opts: workbench_compute::ColabCallOptions,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabDriveResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async { Ok(workbench_contracts::ColabDriveResult { mounted: true }) })
    }

    fn exec_script(
        &self,
        _params: workbench_contracts::ColabExecParams,
        _opts: workbench_compute::ColabCallOptions,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabExecResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async {
            Ok(workbench_contracts::ColabExecResult {
                exit_code: 0,
                output: String::new(),
            })
        })
    }

    fn upload_chunked(
        &self,
        _params: workbench_contracts::ColabUploadChunkedParams,
        _opts: workbench_compute::ColabCallOptions,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabUploadChunkedResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async {
            Ok(workbench_contracts::ColabUploadChunkedResult {
                part_paths: vec![],
                used_ssh_fallback: false,
            })
        })
    }

    fn list_kernels(
        &self,
        _params: workbench_contracts::ColabKernelListParams,
        _cancel: CancellationToken,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabKernelListResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async { Ok(workbench_contracts::ColabKernelListResult { kernels: vec![] }) })
    }

    fn delete_kernel(
        &self,
        _params: workbench_contracts::ColabKernelDeleteParams,
        _cancel: CancellationToken,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabKernelDeleteResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async { Ok(workbench_contracts::ColabKernelDeleteResult { deleted: true }) })
    }

    fn start_bg_kernel(
        &self,
        _params: workbench_contracts::ColabKernelStartBgParams,
        _cancel: CancellationToken,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabKernelStartBgResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async {
            Ok(workbench_contracts::ColabKernelStartBgResult {
                kernel_id: "k1".to_owned(),
                output: String::new(),
            })
        })
    }

    fn vision_batch(
        &self,
        _params: workbench_contracts::ColabVisionBatchParams,
        _opts: workbench_compute::ColabCallOptions,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabVisionBatchResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async {
            Ok(workbench_contracts::ColabVisionBatchResult {
                session: "comfy-l4".to_owned(),
                results: std::collections::BTreeMap::new(),
            })
        })
    }

    fn clear_ssh_sessions(
        &self,
        _params: workbench_contracts::ColabClearSshParams,
        _cancel: CancellationToken,
    ) -> workbench_compute::BoxFuture<
        '_,
        Result<workbench_contracts::ColabClearSshResult, workbench_compute::ComputeError>,
    > {
        Box::pin(async { Ok(workbench_contracts::ColabClearSshResult { cleared: 0 }) })
    }
}

#[tokio::test]
async fn create_session_retries_http_503_and_exhausts_cleanly() {
    let store = StudioStore::open_in_memory().unwrap();
    let jobs = JobScheduler::new(store, EventBus::new(16));
    let job = jobs
        .enqueue(workbench_platform::jobs::EnqueueJobRequest {
            kind: workbench_contracts::JobKind::ColabUp,
            label: "Test Colab".to_owned(),
            origin_principal_id: Principal::Owner.id().to_owned(),
            resource_ref: None,
            payload: workbench_contracts::JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let _ = jobs.mark_running(&job.id).unwrap();

    let mut req = workbench_compute::ColabUpRequest::new("comfy-l4", "key");
    req.gpu = Some("L4".to_owned());

    let retry_ok = MockGpuRetryOps {
        fail_attempts: 2,
        calls: std::sync::atomic::AtomicUsize::new(0),
    };
    workbench_compute::colab_ops::create_session_with_gpu_retry(
        &retry_ok,
        &jobs,
        &job.id,
        &req,
        Duration::from_millis(5),
        workbench_compute::ColabCallOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(retry_ok.calls.load(std::sync::atomic::Ordering::SeqCst), 3);

    let exhausted = MockGpuRetryOps {
        fail_attempts: 5,
        calls: std::sync::atomic::AtomicUsize::new(0),
    };
    let err = workbench_compute::colab_ops::create_session_with_gpu_retry(
        &exhausted,
        &jobs,
        &job.id,
        &req,
        Duration::from_millis(5),
        workbench_compute::ColabCallOptions::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(exhausted.calls.load(std::sync::atomic::Ordering::SeqCst), 3);
    assert!(err.to_string().contains("503"));
}

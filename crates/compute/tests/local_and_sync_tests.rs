#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::PathBuf;
use std::time::Duration;

use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use tempfile::tempdir;
use tokio::net::TcpListener;
use workbench_compute::{
    ComputeError, ComputeProvider, ExternalComfyEndpoint, ExternalComfyProvider, LocalComfyConfig,
    LocalProvider, glob_matches, install_bundled_nodes,
};
use workbench_contracts::{ErrorCode, InstanceKind, RpcError, RpcErrorData, WorkerErrorCode};
use workbench_platform::config::Manifest;
use workbench_platform::network::NetworkHub;
use workbench_platform::process::{ProcessOwnership, RpcClientError, SpawnConfig};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn find_python() -> PathBuf {
    let venv = repo_root().join(".venv/Scripts/python.exe");
    if venv.is_file() {
        return venv;
    }
    PathBuf::from("python")
}

#[tokio::test]
async fn local_provider_detects_external_comfy_and_leaves_it_untouched() {
    let app = Router::new().route(
        "/system_stats",
        get(|| async {
            Json(json!({
                "devices": [{
                    "name": "RTX 4090",
                    "type": "cuda",
                    "vram_total": 25_769_803_776_u64,
                    "vram_free": 20_000_000_000_u64
                }]
            }))
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let network = NetworkHub::new().unwrap();
    let provider = LocalProvider::new(
        LocalComfyConfig {
            host: "127.0.0.1".to_owned(),
            port,
            name: "Local ComfyUI".to_owned(),
            launch_config: None,
        },
        network.clone(),
    );

    let discovered = provider.discover_instances().await.unwrap();
    assert_eq!(discovered.len(), 1);
    assert!(discovered[0].online);
    assert!(!discovered[0].managed);
    assert_eq!(discovered[0].hardware[0].device_type, "cuda");
    assert_eq!(provider.ownership().await, ProcessOwnership::External);

    // start_local detects already-running external instance without spawning a duplicate
    let started = provider.start_local(Duration::from_secs(2)).await.unwrap();
    assert!(started.online);
    assert!(!started.managed);

    // stop_local leaves external ComfyUI untouched
    assert!(!provider.stop_local(Duration::from_secs(1)).await.unwrap());

    // ExternalComfyProvider probes the same loopback endpoint cleanly
    let ext = ExternalComfyProvider::new(
        vec![ExternalComfyEndpoint {
            id: "ext-1".to_owned(),
            name: "Manual Comfy".to_owned(),
            url: format!("http://127.0.0.1:{port}"),
        }],
        network,
    );
    assert_eq!(ext.kind(), InstanceKind::External);
    let ext_list = ext.discover_instances().await.unwrap();
    assert_eq!(ext_list.len(), 1);
    assert!(ext_list[0].online);

    server.abort();
}

#[tokio::test]
async fn local_provider_manages_spawned_child_lifecycle() {
    // Pick an ephemeral free port, drop listener, and let Python HTTP server bind it
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let dir = tempdir().unwrap();
    let script_path = dir.path().join("mock_comfy.py");
    let script_body = r#"import http.server, json

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"devices": [{"name": "CPU", "type": "cpu"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass

http.server.HTTPServer(("127.0.0.1", PORT), H).serve_forever()
"#
    .replace("PORT", &port.to_string());
    std::fs::write(&script_path, script_body).unwrap();

    let provider = LocalProvider::new(
        LocalComfyConfig {
            host: "127.0.0.1".to_owned(),
            port,
            name: "Managed Local".to_owned(),
            launch_config: Some(
                SpawnConfig::new(find_python()).args([script_path.to_string_lossy().into_owned()]),
            ),
        },
        NetworkHub::new().unwrap(),
    );

    let started = provider.start_local(Duration::from_secs(8)).await.unwrap();
    assert!(started.online);
    assert!(started.managed);
    assert_eq!(provider.ownership().await, ProcessOwnership::Managed);
    assert!(provider.is_managed_running().await);

    assert!(provider.stop_local(Duration::from_secs(2)).await.unwrap());
    assert!(!provider.is_managed_running().await);
    let after = provider.discover_instances().await.unwrap();
    assert!(!after[0].online);
}

#[test]
fn bundled_sync_excludes_color_profiles_and_preserves_target_profiles() {
    assert!(glob_matches(
        "prompt_ide/color_profiles/*.json",
        "prompt_ide/color_profiles/warm.json"
    ));
    assert!(!glob_matches(
        "prompt_ide/color_profiles/*.json",
        "prompt_ide/workflow_modes.json"
    ));

    let root = repo_root();
    let manifest = Manifest::from_file(root.join("manifest.toml")).unwrap();
    let dst_dir = tempdir().unwrap();

    // Refuse overwriting repo's own custom_nodes tree
    assert!(matches!(
        install_bundled_nodes(&manifest, &root, &root.join("custom_nodes")),
        Err(ComputeError::InvalidInput(_))
    ));

    // Pre-populate a user color profile + stale obsolete file in target
    let node_dst = dst_dir.path().join("ComfyUI-Prompt-IDE");
    let preserved_profile = node_dst.join("prompt_ide/color_profiles/user_profile.json");
    std::fs::create_dir_all(preserved_profile.parent().unwrap()).unwrap();
    std::fs::write(&preserved_profile, r#"{"keep": true}"#).unwrap();
    let stale_file = node_dst.join("prompt_ide/obsolete_file.py");
    std::fs::write(&stale_file, "# old").unwrap();

    let report = install_bundled_nodes(&manifest, &root, dst_dir.path()).unwrap();
    let synced = report.synced_nodes.get("ComfyUI-Prompt-IDE").unwrap();
    assert!(synced.iter().any(|p| p == "__init__.py"));
    assert!(
        !synced
            .iter()
            .any(|p| p.starts_with("prompt_ide/color_profiles/")),
        "color profiles must be excluded from bundled sync"
    );

    // Synced files copied, obsolete non-excluded file removed, user color profile preserved!
    assert!(node_dst.join("__init__.py").is_file());
    assert!(!stale_file.exists());
    assert!(preserved_profile.is_file());
}

#[test]
fn rpc_invalid_input_maps_to_non_retryable_bad_request() {
    let err = ComputeError::Rpc(RpcClientError::Remote {
        code: -32602,
        message: "Unknown session id".to_owned(),
        error: RpcError {
            code: -32602,
            message: "Unknown session id".to_owned(),
            data: Some(RpcErrorData {
                error_code: WorkerErrorCode::InvalidInput,
                details: None,
            }),
        },
    });
    let api_err = err.to_api_error();
    assert_eq!(api_err.code, ErrorCode::BadRequest);
    assert!(!api_err.retryable);
    assert!(api_err.message.contains("Unknown session id"));
}

#[test]
fn rpc_transient_network_remains_retryable_upstream_error() {
    let err = ComputeError::Rpc(RpcClientError::Remote {
        code: -32000,
        message: "Colab proxy reset".to_owned(),
        error: RpcError {
            code: -32000,
            message: "Colab proxy reset".to_owned(),
            data: Some(RpcErrorData {
                error_code: WorkerErrorCode::TransientNetwork,
                details: None,
            }),
        },
    });
    let api_err = err.to_api_error();
    assert_eq!(api_err.code, ErrorCode::UpstreamError);
    assert!(api_err.retryable);
}

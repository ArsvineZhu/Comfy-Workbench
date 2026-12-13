use std::error::Error;
use std::fs;
use std::net::SocketAddr;

use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use workbench_cli::client::{ConnectionConfig, DaemonClient, RUNTIME_FILENAME};
use workbench_cli::error::CliError;
use workbench_contracts::{
    AccessLevel, ApiError, ApiErrorDetails, ENV_AGENT_TOKEN, ENV_DATA_DIR, ENV_HOME, ENV_TOKEN,
    ENV_URL, ErrorCode, GrantRequiredDetails, HealthResponse, ResourceKind, RuntimeFileInfo,
    RuntimeMode,
};

type TestResult = Result<(), Box<dyn Error>>;

async fn spawn_mock_server() -> Result<(SocketAddr, tokio::task::JoinHandle<()>), Box<dyn Error>> {
    let app =
        Router::new()
            .route(
                "/health",
                get(|headers: HeaderMap| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer runtime-owner-token" && auth != "Bearer cw_ag_override" {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({
                                "code": "UNAUTHORIZED",
                                "message": "missing bearer token",
                                "retryable": false
                            })),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!(HealthResponse {
                            ok: true,
                            version: "2.0.0".to_owned(),
                            api_version: 2,
                            pid: 4242,
                        })),
                    )
                }),
            )
            .route(
                "/api/studio/collections/private-col",
                get(|headers: HeaderMap| async move {
                    let mut err = ApiError::new(
                        ErrorCode::GrantRequired,
                        "Explicit grant required for collection private-col",
                    )
                    .with_details(ApiErrorDetails::GrantRequired(GrantRequiredDetails {
                        resource_kind: ResourceKind::Collection,
                        resource_id: "private-col".to_owned(),
                        suggested_access: AccessLevel::Read,
                    }));
                    if let Some(tid) = headers.get("x-trace-id").and_then(|v| v.to_str().ok()) {
                        err = err.with_trace_id(tid);
                    }
                    (StatusCode::FORBIDDEN, Json(err))
                }),
            )
            .route(
                "/api/dictionary/lookup",
                post(|Json(body): Json<Value>| async move {
                    let count = body
                        .get("tags")
                        .and_then(Value::as_array)
                        .map_or(0, Vec::len);
                    (StatusCode::OK, Json(json!({ "items": [], "count": count })))
                }),
            );

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok((addr, handle))
}

#[tokio::test]
async fn daemon_client_resolves_runtime_file_and_formats_grant_required() -> TestResult {
    let (addr, server_handle) = spawn_mock_server().await?;
    let tmp = TempDir::new()?;

    let rt = RuntimeFileInfo {
        pid: 4242,
        port: addr.port(),
        token: "runtime-owner-token".to_owned(),
        started_at: Utc::now(),
        mode: RuntimeMode::Daemon,
        api_version: 2,
    };
    fs::write(
        tmp.path().join(RUNTIME_FILENAME),
        serde_json::to_string_pretty(&rt)?,
    )?;

    // 1. Auto-discovers URL + bearer token from .workbench.runtime.json.
    let cfg = ConnectionConfig::resolve(None, None, None, Some(tmp.path()))?;
    assert_eq!(cfg.base_url, format!("http://127.0.0.1:{}", addr.port()));
    let client = DaemonClient::new(cfg)?;
    let health: HealthResponse = client.get_json("/health", &[]).await?;
    assert!(health.ok);
    assert_eq!(health.pid, 4242);

    // 2. Explicit --agent-token overrides runtime owner token.
    let agent_cfg =
        ConnectionConfig::resolve(None, None, Some("cw_ag_override"), Some(tmp.path()))?;
    let agent_client = DaemonClient::new(agent_cfg)?;
    let agent_health: HealthResponse = agent_client.get_json("/health", &[]).await?;
    assert!(agent_health.ok);

    // 3. POST JSON round-trip works.
    let lookup_res: Value = agent_client
        .post_json(
            "/api/dictionary/lookup",
            Some(&json!({ "tags": ["1girl", "solo"] })),
        )
        .await?;
    assert_eq!(lookup_res["count"], json!(2));

    // 4. 403 GRANT_REQUIRED parses into structured CliError::Api with rich human & JSON format.
    let err = agent_client
        .get_json::<Value>("/api/studio/collections/private-col", &[])
        .await;
    let Err(cli_err) = err else {
        return Err("expected GRANT_REQUIRED error".into());
    };
    assert!(matches!(
        &cli_err,
        CliError::Api {
            status: 403,
            api_error,
        } if api_error.code == ErrorCode::GrantRequired && api_error.trace_id.is_some()
    ));
    let human = cli_err.format_human();
    assert!(human.contains("GRANT_REQUIRED"));
    assert!(human.contains("private-col"));
    assert!(human.contains("workbench agent grant"));

    let as_json = cli_err.to_json_value();
    assert_eq!(as_json["status"], json!(403));
    assert_eq!(as_json["error"]["code"], json!("GRANT_REQUIRED"));

    // 5. Explicit unrelated --url does not attach local runtime file's owner token.
    let unrelated_cfg =
        ConnectionConfig::resolve(Some("http://127.0.0.1:9"), None, None, Some(tmp.path()))?;
    assert_eq!(unrelated_cfg.bearer_token, None);

    // 6. Explicit matching --url still adopts the local runtime file's owner token when omitted.
    let matching_url = format!("http://127.0.0.1:{}", addr.port());
    let matching_cfg =
        ConnectionConfig::resolve(Some(&matching_url), None, None, Some(tmp.path()))?;
    assert_eq!(
        matching_cfg.bearer_token.as_deref(),
        Some("runtime-owner-token")
    );

    server_handle.abort();
    Ok(())
}

#[tokio::test]
async fn mcp_proxy_forwards_json_and_sse_with_session_header() -> TestResult {
    let app = Router::new()
        .route("/health", get(|| async { Json(json!({ "ok": true })) }))
        .route(
            "/mcp",
            post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if auth != "Bearer cw_ag_proxy_tok" {
                    return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
                }
                let method = body["method"].as_str().unwrap_or("");
                match method {
                    "initialize" => (
                        StatusCode::OK,
                        [
                            ("content-type", "application/json"),
                            ("mcp-session-id", "mock-sess-1"),
                        ],
                        serde_json::to_string(&json!({
                            "jsonrpc": "2.0",
                            "id": body["id"],
                            "result": { "serverInfo": { "name": "mock-mcp" } }
                        }))
                        .unwrap_or_default(),
                    )
                        .into_response(),
                    "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                    "tools/call" => {
                        let sid = headers
                            .get("mcp-session-id")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        let sse = format!(
                            "event: message\ndata: {}\n\n",
                            json!({
                                "jsonrpc": "2.0",
                                "id": body["id"],
                                "result": { "sessionEcho": sid }
                            })
                        );
                        (StatusCode::OK, [("content-type", "text/event-stream")], sse)
                            .into_response()
                    }
                    _ => StatusCode::BAD_REQUEST.into_response(),
                }
            })
            .delete(|| async { StatusCode::OK }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base_url = format!("http://{addr}");
    assert!(workbench_cli::mcp_proxy::probe_daemon(&base_url).await);

    let input = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }).to_string(),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string(),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "agent_whoami" } }).to_string(),
    ]
    .join("\n")
        + "\n";
    let mut output = Vec::new();
    workbench_cli::mcp_proxy::serve_reader_writer_proxy(
        &base_url,
        Some("cw_ag_proxy_tok"),
        tokio::io::BufReader::new(input.as_bytes()),
        &mut output,
    )
    .await?;

    let text = String::from_utf8(output)?;
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 2, "expected 2 responses, got: {text}");
    let r1: Value = serde_json::from_str(lines[0])?;
    assert_eq!(r1["result"]["serverInfo"]["name"], "mock-mcp");
    let r2: Value = serde_json::from_str(lines[1])?;
    assert_eq!(r2["result"]["sessionEcho"], "mock-sess-1");

    handle.abort();
    Ok(())
}

#[tokio::test]
async fn workbench_binary_auto_discovers_runtime_without_url_or_data_dir_flags() -> TestResult {
    let (addr, server_handle) = spawn_mock_server().await?;
    let home = TempDir::new()?;
    fs::write(home.path().join("manifest.toml"), "[versions]\n")?;
    let data_dir = home.path().join("studio_data");
    fs::create_dir_all(&data_dir)?;

    let rt = RuntimeFileInfo {
        pid: 4242,
        port: addr.port(),
        token: "runtime-owner-token".to_owned(),
        started_at: Utc::now(),
        mode: RuntimeMode::Sidecar,
        api_version: 2,
    };
    fs::write(
        data_dir.join(RUNTIME_FILENAME),
        serde_json::to_string_pretty(&rt)?,
    )?;

    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_workbench"))
        .args(["--json", "health"])
        .current_dir(home.path())
        .env(ENV_HOME, home.path())
        .env_remove(ENV_URL)
        .env_remove(ENV_TOKEN)
        .env_remove(ENV_AGENT_TOKEN)
        .env_remove(ENV_DATA_DIR)
        .output()
        .await?;

    assert!(
        output.status.success(),
        "workbench health failed: stdout={}, stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let health: HealthResponse = serde_json::from_slice(&output.stdout)?;
    assert!(health.ok);
    assert_eq!(health.pid, 4242);

    server_handle.abort();
    Ok(())
}

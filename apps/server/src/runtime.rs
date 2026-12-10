use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rand::TryRng;
use rand::rngs::SysRng;
use serde::Serialize;
use tokio::sync::oneshot;
use tracing_subscriber::EnvFilter;
use workbench_contracts::{HealthResponse, RuntimeFileInfo};
use workbench_platform::config::read_runtime_file;
use workbench_platform::network::NetworkHub;

const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const ATTACH_RETRY_WINDOW: Duration = Duration::from_secs(10);

#[derive(Debug, Serialize)]
struct ReadyEvent<'a> {
    event: &'static str,
    port: u16,
    token: &'a str,
    attached: bool,
}

pub fn init_tracing(backend_log: Option<&Path>) {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,tower_http=info"));

    if let Some(log_path) = backend_log {
        if let Some(parent) = log_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(file) = OpenOptions::new().create(true).append(true).open(log_path) {
            let _ = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_writer(Mutex::new(file))
                .with_ansi(false)
                .try_init();
            return;
        }
    }

    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(io::stderr)
        .try_init();
}

pub fn generate_owner_token() -> Result<String, String> {
    let mut raw = [0_u8; 32];
    SysRng
        .try_fill_bytes(&mut raw)
        .map_err(|err| format!("failed to generate owner token from OS entropy: {err}"))?;
    Ok(hex::encode(raw))
}

pub async fn probe_existing_instance(
    data_dir: &Path,
    host: &str,
    network: &NetworkHub,
) -> Option<RuntimeFileInfo> {
    let deadline = Instant::now() + ATTACH_RETRY_WINDOW;
    loop {
        if let Ok(Some(info)) = read_runtime_file(data_dir)
            && is_runtime_healthy(&info, host, network).await
        {
            return Some(info);
        }
        if Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

fn probe_host(host: &str) -> String {
    let trimmed = host.trim();
    match trimmed {
        "" | "0.0.0.0" => "127.0.0.1".to_owned(),
        "::" => "[::1]".to_owned(),
        h if h.contains(':') && !h.starts_with('[') => format!("[{h}]"),
        h => h.to_owned(),
    }
}

async fn is_runtime_healthy(info: &RuntimeFileInfo, host: &str, network: &NetworkHub) -> bool {
    let url = format!("http://{}:{}/health", probe_host(host), info.port);
    let Ok(resp) = network
        .loopback()
        .get(&url)
        .timeout(HEALTH_PROBE_TIMEOUT)
        .send()
        .await
    else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(health) = resp.json::<HealthResponse>().await else {
        return false;
    };
    health.ok && health.pid == info.pid
}

fn format_url_host(host: &str) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("[{trimmed}]")
    } else {
        trimmed.to_owned()
    }
}

pub fn emit_ready_line(
    json_mode: bool,
    web_mode: bool,
    host: &str,
    port: u16,
    token: &str,
    attached: bool,
) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    let url_host = format_url_host(host);
    if json_mode {
        let payload = ReadyEvent {
            event: "ready",
            port,
            token,
            attached,
        };
        let line = serde_json::to_string(&payload).map_err(io::Error::other)?;
        writeln!(stdout, "{line}")?;
    } else if web_mode {
        writeln!(stdout, "http://{url_host}:{port}")?;
    } else {
        writeln!(
            stdout,
            "Comfy Workbench server listening on http://{url_host}:{port} (attached={attached})"
        )?;
    }
    stdout.flush()
}

/// Waits for either `Ctrl+C` or (in `--desktop-sidecar` mode) stdin EOF from the parent process.
pub async fn wait_for_shutdown(desktop_sidecar: bool) {
    if !desktop_sidecar {
        let _ = tokio::signal::ctrl_c().await;
        return;
    }

    let (tx, rx) = oneshot::channel::<()>();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut buf = [0_u8; 64];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
        let _ = tx.send(());
    });

    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = rx => {}
    }
}

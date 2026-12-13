mod cli;
mod runtime;

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use chrono::Utc;
use clap::Parser;
use tokio::net::TcpListener;
use tracing::{error, info, warn};
use workbench_api::{API_VERSION, ApiConfig, build_router};
use workbench_contracts::{ENV_DATA_DIR, RuntimeFileInfo};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_platform::config::{
    InstanceLock, LocalOverrides, LockError, find_repo_root, resolve_data_dir,
};
use workbench_platform::network::NetworkHub;
use workbench_platform::telemetry::{attach_diagnostics_sink, init_early_telemetry};

use crate::cli::ServerArgs;
use crate::runtime::{
    emit_ready_line, generate_owner_token, probe_existing_instance, wait_for_shutdown,
};

#[tokio::main]
async fn main() -> ExitCode {
    let args = ServerArgs::parse();
    if let Err(err) = init_early_telemetry(args.backend_log.as_deref()) {
        eprintln!("warning: early telemetry init failed: {err}");
    }

    match run_server(args).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            error!("{msg}");
            eprintln!("error: {msg}");
            ExitCode::FAILURE
        }
    }
}

async fn run_server(args: ServerArgs) -> Result<(), String> {
    let repo_root = args.repo_root.clone().or_else(|| find_repo_root(None));
    let data_dir = resolve_cli_data_dir(&args, repo_root.as_deref());

    let lock = match InstanceLock::try_acquire(&data_dir) {
        Ok(lock) => lock,
        Err(LockError::AlreadyLocked) => {
            return handle_already_locked(&args, &data_dir).await;
        }
        Err(err) => {
            return Err(format!(
                "failed to acquire instance lock in '{}': {err}",
                data_dir.display()
            ));
        }
    };

    if let Err(err) = attach_diagnostics_sink(&data_dir) {
        warn!("failed to attach diagnostics JSONL sink: {err}");
    }

    let owner_token = match args
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(tok) => tok.to_owned(),
        None => generate_owner_token()?,
    };

    let services = AppServices::boot(&CoreBootstrapConfig {
        data_dir: data_dir.clone(),
        repo_root: repo_root.clone(),
        manifest_path: args.manifest.clone(),
        local_config_path: args.local_config.clone(),
        python_executable: args.python.clone(),
        in_memory_db: false,
        ephemeral_secrets: args.ephemeral_secrets,
    })
    .map_err(|err| format!("failed to boot AppServices: {err}"))?;

    services.startup();

    let spa_dir = resolve_spa_dir(&args, services.repo_root.as_deref());
    let router = build_router(
        Arc::clone(&services),
        ApiConfig::new(owner_token.clone()).with_spa_dist_dir(spa_dir),
    );

    let bind_host = args
        .host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    let port = args.effective_port();
    let listener = TcpListener::bind((bind_host, port))
        .await
        .map_err(|err| format!("failed to bind {}:{port}: {err}", args.host))?;
    let actual_port = listener
        .local_addr()
        .map_err(|err| format!("failed to inspect bound address: {err}"))?
        .port();

    let runtime_info = RuntimeFileInfo {
        pid: std::process::id(),
        port: actual_port,
        token: owner_token.clone(),
        started_at: Utc::now(),
        mode: args.runtime_mode(),
        api_version: API_VERSION,
    };
    lock.write_runtime_info(&runtime_info)
        .map_err(|err| format!("failed to write runtime file: {err}"))?;

    info!(
        host = %args.host,
        port = actual_port,
        mode = ?args.runtime_mode(),
        "Comfy Workbench server ready"
    );

    emit_ready_line(
        args.json_ready_mode(),
        args.web,
        &args.host,
        actual_port,
        &owner_token,
        false,
    )
    .map_err(|err| format!("failed to write ready output: {err}"))?;

    let shutdown_token = services.shutdown_token.clone();
    let serve_result = axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            wait_for_shutdown(args.desktop_sidecar).await;
            shutdown_token.cancel();
        })
        .await;

    info!("shutting down Comfy Workbench server");
    services.shutdown().await;
    if let Err(err) = lock.remove_runtime_info() {
        warn!("failed to remove runtime file on shutdown: {err}");
    }
    drop(lock);

    serve_result.map_err(|err| format!("server exited with error: {err}"))
}

async fn handle_already_locked(args: &ServerArgs, data_dir: &Path) -> Result<(), String> {
    if !args.attach_or_spawn && !args.web {
        return Err(format!(
            "another Comfy Workbench server instance already holds lock in '{}'",
            data_dir.display()
        ));
    }
    let network = NetworkHub::new().map_err(|err| format!("failed to build HTTP client: {err}"))?;
    let Some(existing) = probe_existing_instance(data_dir, &args.host, &network).await else {
        return Err(format!(
            "data_dir '{}' is locked, but existing runtime did not answer /health",
            data_dir.display()
        ));
    };
    emit_ready_line(
        args.json_ready_mode(),
        args.web,
        &args.host,
        existing.port,
        &existing.token,
        true,
    )
    .map_err(|err| format!("failed to emit attached ready output: {err}"))?;
    Ok(())
}

fn resolve_cli_data_dir(args: &ServerArgs, repo_root: Option<&Path>) -> PathBuf {
    let env_dir = std::env::var(ENV_DATA_DIR).ok();
    let local_pair = if let Some(explicit) = &args.local_config {
        LocalOverrides::from_file(explicit)
            .ok()
            .map(|ov| (ov, explicit.clone()))
    } else {
        repo_root.and_then(|root| {
            let path = root.join("local.toml");
            if !path.is_file() {
                return None;
            }
            LocalOverrides::from_file(&path).ok().map(|ov| (ov, path))
        })
    };
    let borrowed_pair = local_pair.as_ref().map(|(ov, p)| (ov, p.as_path()));
    resolve_data_dir(
        args.data_dir.as_deref(),
        env_dir.as_deref(),
        borrowed_pair,
        repo_root,
    )
}

fn resolve_spa_dir(args: &ServerArgs, repo_root: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = &args.spa_dir {
        return dir.is_dir().then(|| dir.clone());
    }
    let candidate = repo_root?.join("apps/desktop/dist");
    candidate.join("index.html").is_file().then_some(candidate)
}

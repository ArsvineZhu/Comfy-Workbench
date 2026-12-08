use std::path::PathBuf;

use clap::Parser;
use workbench_contracts::RuntimeMode;

#[derive(Debug, Clone, Parser)]
#[command(
    name = "comfy-workbench-server",
    version,
    about = "Comfy Workbench v2 unified Rust control-plane server"
)]
#[allow(clippy::struct_excessive_bools)]
pub struct ServerArgs {
    /// Override persistent data directory (SQLite DB, assets, lock, runtime file).
    #[arg(long, env = "COMFY_STUDIO_DATA_DIR")]
    pub data_dir: Option<PathBuf>,

    /// Bind host (defaults to loopback 127.0.0.1).
    #[arg(long, default_value = "127.0.0.1")]
    pub host: String,

    /// Bind port (defaults to 0 in --desktop-sidecar mode, 8199 otherwise).
    #[arg(long)]
    pub port: Option<u16>,

    /// Run as a Tauri desktop sidecar: print JSON ready line to stdout and exit on stdin EOF.
    #[arg(long)]
    pub desktop_sidecar: bool,

    /// Attach to an already-running healthy server for this data-dir, or spawn a new one.
    #[arg(long)]
    pub attach_or_spawn: bool,

    /// Run in browser web mode (serves SPA if present and prints loopback URL).
    #[arg(long)]
    pub web: bool,

    /// Optional backend log file path.
    #[arg(long)]
    pub backend_log: Option<PathBuf>,

    /// Optional compiled SPA static assets directory (with index.html fallback).
    #[arg(long)]
    pub spa_dir: Option<PathBuf>,

    /// Explicit owner bearer token (auto-generated CSPRNG token if omitted).
    #[arg(long, env = "COMFY_WORKBENCH_TOKEN")]
    pub token: Option<String>,

    /// Optional repository root override (manifest.toml / workflows / data).
    #[arg(long)]
    pub repo_root: Option<PathBuf>,
}

impl ServerArgs {
    pub fn effective_port(&self) -> u16 {
        if let Some(port) = self.port {
            return port;
        }
        if self.desktop_sidecar { 0 } else { 8199 }
    }

    pub fn runtime_mode(&self) -> RuntimeMode {
        if self.desktop_sidecar {
            RuntimeMode::Sidecar
        } else if self.web {
            RuntimeMode::Web
        } else {
            RuntimeMode::Daemon
        }
    }

    pub fn json_ready_mode(&self) -> bool {
        self.desktop_sidecar || self.attach_or_spawn
    }
}

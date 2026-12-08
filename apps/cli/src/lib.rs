pub mod client;
pub mod cmd_agent;
pub mod cmd_compute;
pub mod cmd_dict;
pub mod cmd_jobs;
pub mod cmd_models;
pub mod cmd_runs;
pub mod cmd_settings;
pub mod cmd_workflows;
pub mod error;
pub mod import_v1;
pub mod output;

use std::path::PathBuf;

use clap::{Parser, Subcommand};
use workbench_contracts::Principal;
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_mcp::WorkbenchMcpServer;

use crate::client::{ConnectionConfig, DaemonClient, default_data_dir};
use crate::cmd_agent::{AgentCmd, run_agent};
use crate::cmd_compute::{ComputeCmd, run_compute};
use crate::cmd_dict::{DictCmd, run_dict};
use crate::cmd_jobs::{JobsCmd, run_jobs};
use crate::cmd_models::{ModelsCmd, run_models};
use crate::cmd_runs::{RunsCmd, run_runs};
use crate::cmd_settings::{SettingsCmd, run_health, run_settings};
use crate::cmd_workflows::{WorkflowsCmd, run_workflows};
use crate::error::CliError;
use crate::import_v1::{format_report_human, run_import_v1};
use crate::output::print_value;

#[derive(Debug, Parser)]
#[command(name = "workbench", version, about = "Comfy Workbench v2 CLI")]
pub struct Cli {
    /// Emit machine-readable JSON output
    #[arg(long, global = true, default_value_t = false)]
    pub json: bool,

    /// Explicit Workbench server URL (overrides WORKBENCH_URL and runtime file)
    #[arg(long, global = true)]
    pub url: Option<String>,

    /// Explicit owner bearer token (overrides WORKBENCH_TOKEN and runtime file)
    #[arg(long, global = true)]
    pub token: Option<String>,

    /// Scoped agent bearer token (`cw_ag_...`, overrides WORKBENCH_AGENT_TOKEN)
    #[arg(long, global = true)]
    pub agent_token: Option<String>,

    /// Data directory containing `.workbench.runtime.json` and `studio.sqlite3`
    #[arg(long, global = true)]
    pub data_dir: Option<PathBuf>,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Check daemon health and API version
    Health,
    /// Manage portable Workbench preferences
    Settings {
        #[command(subcommand)]
        cmd: SettingsCmd,
    },
    /// Search, lookup, and lint tags in the 155k bilingual dictionary
    Dict {
        #[command(subcommand)]
        cmd: DictCmd,
    },
    /// Discover, inspect, and compile ComfyUI workflows
    Workflows {
        #[command(subcommand)]
        cmd: WorkflowsCmd,
    },
    /// List, inspect, and submit generation runs
    Runs {
        #[command(subcommand)]
        cmd: RunsCmd,
    },
    /// Inspect, verify, and download managed models
    Models {
        #[command(subcommand)]
        cmd: ModelsCmd,
    },
    /// Manage local and Colab compute backends
    Compute {
        #[command(subcommand)]
        cmd: ComputeCmd,
    },
    /// Inspect, approve, cancel, and answer interactive prompts for durable jobs
    Jobs {
        #[command(subcommand)]
        cmd: JobsCmd,
    },
    /// Manage scoped agent tokens, resource grants, staged proposals, and audit logs
    Agent {
        #[command(subcommand)]
        cmd: AgentCmd,
    },
    /// Run the official MCP server over stdio
    Mcp {
        /// Run with full Owner privileges instead of default ungranted Agent principal
        #[arg(long, default_value_t = false)]
        owner: bool,
    },
    /// Offline one-time converter from legacy v1 data directory into a clean v2 target directory
    ImportV1 {
        legacy_dir: PathBuf,
        target_dir: PathBuf,
        #[arg(long, default_value_t = false)]
        dry_run: bool,
    },
}

pub async fn execute(cli: Cli) -> Result<(), CliError> {
    let as_json = cli.json;
    match cli.command {
        Command::ImportV1 {
            legacy_dir,
            target_dir,
            dry_run,
        } => {
            let report = run_import_v1(&legacy_dir, &target_dir, dry_run)?;
            print_value(&report, as_json, format_report_human)
        }
        Command::Mcp { owner } => {
            run_mcp(cli.data_dir.as_deref(), cli.agent_token.as_deref(), owner).await
        }
        remote_cmd => {
            let resolved_dir = cli.data_dir.clone().or_else(|| {
                std::env::var("WORKBENCH_DATA_DIR")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from)
            });
            let conn_cfg = ConnectionConfig::resolve(
                cli.url.as_deref(),
                cli.token.as_deref(),
                cli.agent_token.as_deref(),
                resolved_dir.as_deref(),
            )?;
            let client = DaemonClient::new(conn_cfg)?;
            dispatch_remote(client, remote_cmd, as_json).await
        }
    }
}

async fn dispatch_remote(
    client: DaemonClient,
    cmd: Command,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        Command::Health => run_health(&client, as_json).await,
        Command::Settings { cmd } => run_settings(&client, cmd, as_json).await,
        Command::Dict { cmd } => run_dict(&client, cmd, as_json).await,
        Command::Workflows { cmd } => run_workflows(&client, cmd, as_json).await,
        Command::Runs { cmd } => run_runs(&client, cmd, as_json).await,
        Command::Models { cmd } => run_models(&client, cmd, as_json).await,
        Command::Compute { cmd } => run_compute(&client, cmd, as_json).await,
        Command::Jobs { cmd } => run_jobs(&client, cmd, as_json).await,
        Command::Agent { cmd } => run_agent(&client, cmd, as_json).await,
        Command::Mcp { .. } | Command::ImportV1 { .. } => Ok(()),
    }
}

async fn run_mcp(
    data_dir: Option<&std::path::Path>,
    agent_token_arg: Option<&str>,
    owner: bool,
) -> Result<(), CliError> {
    let resolved_data_dir = default_data_dir(data_dir);
    let env_path = |key: &str| {
        std::env::var(key)
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    let ephemeral_secrets = std::env::var("COMFY_WORKBENCH_EPHEMERAL_SECRETS")
        .is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let services = AppServices::boot(CoreBootstrapConfig {
        data_dir: resolved_data_dir,
        manifest_path: env_path("COMFY_WORKBENCH_MANIFEST"),
        local_config_path: env_path("COMFY_WORKBENCH_LOCAL_CONFIG"),
        python_executable: env_path("COMFY_WORKBENCH_PYTHON"),
        ephemeral_secrets,
        ..CoreBootstrapConfig::default()
    })?;

    let env_agent = std::env::var("WORKBENCH_AGENT_TOKEN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let token = agent_token_arg
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or(env_agent);

    let principal = if owner {
        Principal::Owner
    } else if let Some(raw_token) = token {
        services.auth.verify_token(&raw_token)?
    } else {
        WorkbenchMcpServer::ungranted_stdio_principal()
    };

    let result = workbench_mcp::serve_stdio(services.clone(), principal).await;
    services.shutdown().await;
    result?;
    Ok(())
}

pub mod client;
pub mod cmd_agent;
pub mod cmd_assets;
pub mod cmd_collections;
pub mod cmd_compute;
pub mod cmd_dict;
pub mod cmd_jobs;
pub mod cmd_lora;
pub mod cmd_models;
pub mod cmd_runs;
pub mod cmd_settings;
pub mod cmd_workflows;
pub mod error;
pub mod mcp_proxy;
pub mod output;

use std::path::PathBuf;

use clap::{Parser, Subcommand};
use workbench_contracts::{
    ENV_AGENT_TOKEN, ENV_EPHEMERAL_SECRETS, ENV_PYTHON, ENV_TOKEN, ENV_URL, Principal,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_mcp::WorkbenchMcpServer;

use crate::client::{
    ConnectionConfig, DaemonClient, default_data_dir, env_non_empty, read_runtime_info,
};
use crate::cmd_agent::{AgentCmd, run_agent};
use crate::cmd_assets::{AssetsCmd, VisionCmd, run_assets, run_vision};
use crate::cmd_collections::{CollectionsCmd, run_collections};
use crate::cmd_compute::{ComputeCmd, run_compute};
use crate::cmd_dict::{DictCmd, run_dict};
use crate::cmd_jobs::{JobsCmd, run_jobs};
use crate::cmd_lora::{LoraCmd, run_lora};
use crate::cmd_models::{ModelsCmd, run_models};
use crate::cmd_runs::{RunsCmd, run_runs};
use crate::cmd_settings::{SettingsCmd, run_health, run_settings};
use crate::cmd_workflows::{WorkflowsCmd, run_workflows};
use crate::error::CliError;

#[derive(Debug, Parser)]
#[command(name = "workbench", version, about = "Comfy Workbench v2 CLI")]
pub struct Cli {
    /// Emit machine-readable JSON output
    #[arg(long, global = true, default_value_t = false)]
    pub json: bool,

    /// Explicit Workbench server URL (overrides COMFY_WORKBENCH_URL and runtime file)
    #[arg(long, global = true)]
    pub url: Option<String>,

    /// Explicit owner bearer token (overrides COMFY_WORKBENCH_TOKEN and runtime file)
    #[arg(long, global = true)]
    pub token: Option<String>,

    /// Scoped agent bearer token (`cw_ag_...`, overrides COMFY_WORKBENCH_AGENT_TOKEN)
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
    /// Inspect and compile Prompt Studio collections and scenes
    Collections {
        #[command(subcommand)]
        cmd: CollectionsCmd,
    },
    /// List, inspect, and download managed visual assets
    Assets {
        #[command(subcommand)]
        cmd: AssetsCmd,
    },
    /// Run local/cloud vision analysis and NSFW checks on assets
    Vision {
        #[command(subcommand)]
        cmd: VisionCmd,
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
    /// Inspect, audit, download, and propose captions for LoRA projects
    Lora {
        #[command(subcommand)]
        cmd: LoraCmd,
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
}

pub async fn execute(cli: Cli) -> Result<(), CliError> {
    let as_json = cli.json;
    match cli.command {
        Command::Agent {
            cmd: AgentCmd::Guide,
        } => cmd_agent::print_guide(as_json),
        Command::Mcp { owner } => {
            run_mcp(
                cli.url.as_deref(),
                cli.token.as_deref(),
                cli.data_dir.as_deref(),
                cli.agent_token.as_deref(),
                owner,
            )
            .await
        }
        remote_cmd => {
            let resolved_dir = default_data_dir(cli.data_dir.as_deref());
            let conn_cfg = ConnectionConfig::resolve(
                cli.url.as_deref(),
                cli.token.as_deref(),
                cli.agent_token.as_deref(),
                Some(resolved_dir.as_path()),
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
        Command::Collections { cmd } => run_collections(&client, cmd, as_json).await,
        Command::Assets { cmd } => run_assets(&client, cmd, as_json).await,
        Command::Vision { cmd } => run_vision(&client, cmd, as_json).await,
        Command::Runs { cmd } => run_runs(&client, cmd, as_json).await,
        Command::Models { cmd } => run_models(&client, cmd, as_json).await,
        Command::Compute { cmd } => run_compute(&client, cmd, as_json).await,
        Command::Jobs { cmd } => run_jobs(&client, cmd, as_json).await,
        Command::Lora { cmd } => run_lora(&client, cmd, as_json).await,
        Command::Agent { cmd } => run_agent(&client, cmd, as_json).await,
        Command::Mcp { .. } => Ok(()),
    }
}

async fn run_mcp(
    url_arg: Option<&str>,
    token_arg: Option<&str>,
    data_dir: Option<&std::path::Path>,
    agent_token_arg: Option<&str>,
    owner: bool,
) -> Result<(), CliError> {
    let resolved_data_dir = default_data_dir(data_dir);
    let trim_opt = |arg: Option<&str>| {
        arg.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    };
    let explicit_url = trim_opt(url_arg)
        .or_else(|| env_non_empty(&[ENV_URL]))
        .map(|u| u.trim_end_matches('/').to_owned());
    let agent_token = trim_opt(agent_token_arg).or_else(|| env_non_empty(&[ENV_AGENT_TOKEN]));
    let owner_token = trim_opt(token_arg).or_else(|| env_non_empty(&[ENV_TOKEN]));

    if agent_token.is_some() || owner {
        if let Some(base_url) = explicit_url.as_deref() {
            if !mcp_proxy::probe_daemon(base_url).await {
                return Err(CliError::Config(format!(
                    "Workbench daemon at {base_url} is unreachable"
                )));
            }
            let bearer = if let Some(tok) = agent_token {
                Some(tok)
            } else {
                owner_token.or_else(|| {
                    let rt = read_runtime_info(&resolved_data_dir).ok().flatten()?;
                    (format!("http://127.0.0.1:{}", rt.port) == base_url && !rt.token.is_empty())
                        .then_some(rt.token)
                })
            };
            return mcp_proxy::serve_stdio_proxy(base_url, bearer.as_deref()).await;
        }
        if let Some(rt) = read_runtime_info(&resolved_data_dir).ok().flatten() {
            let base_url = format!("http://127.0.0.1:{}", rt.port);
            if mcp_proxy::probe_daemon(&base_url).await {
                let bearer = agent_token
                    .or_else(|| owner_token.or_else(|| (!rt.token.is_empty()).then_some(rt.token)));
                return mcp_proxy::serve_stdio_proxy(&base_url, bearer.as_deref()).await;
            }
        }
    } else if let Some(base_url) = explicit_url.as_deref() {
        return Err(CliError::Config(format!(
            "cannot proxy unauthenticated stdio MCP to {base_url}: pass --agent-token or --owner"
        )));
    }

    let env_path = |key: &str| {
        std::env::var(key)
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    let ephemeral_secrets = std::env::var(ENV_EPHEMERAL_SECRETS)
        .is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let services = AppServices::boot(&CoreBootstrapConfig {
        data_dir: resolved_data_dir,
        manifest_path: env_path("COMFY_WORKBENCH_MANIFEST"),
        local_config_path: env_path("COMFY_WORKBENCH_LOCAL_CONFIG"),
        python_executable: env_path(ENV_PYTHON),
        ephemeral_secrets,
        ..CoreBootstrapConfig::default()
    })?;
    services.startup();

    let principal = if owner {
        Principal::Owner
    } else if let Some(raw_token) = agent_token {
        services.auth.verify_token(&raw_token)?
    } else {
        WorkbenchMcpServer::ungranted_stdio_principal()
    };

    let result = workbench_mcp::serve_stdio(services.clone(), principal).await;
    services.shutdown().await;
    result?;
    Ok(())
}

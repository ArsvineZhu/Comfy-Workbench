use clap::Subcommand;
use workbench_contracts::{
    ActiveInstanceRequest, ColabFetchModelsPayload, ColabSessionStopResult, ColabSharePayload,
    ColabShareResponse, ColabSyncPayload, ColabTunnelPayload, ColabUpPayload,
    ComputePreflightResponse, ComputeStatusSummary, InstanceDescriptor, JobSnapshot,
    LocalStopResponse, TunnelStatus,
};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum ComputeCmd {
    /// List discovered local, Colab, and external ComfyUI instances
    Instances,
    /// Show compute summary (active instance, tunnel, Colab auth state)
    Status,
    /// Show sanitized Colab auth, SSH/worker readiness, and GPU quota preflight checks
    Preflight,
    /// Select active ComfyUI instance URL
    Select { url: String },
    /// Start managed local ComfyUI server
    LocalStart,
    /// Stop managed local ComfyUI server
    LocalStop,
    /// Sync bundled nodes into managed local ComfyUI (Owner only)
    LocalSync,
    /// Enqueue Colab GPU startup job
    ColabUp {
        #[arg(long)]
        gpu: Option<String>,
        #[arg(long)]
        session: Option<String>,
    },
    /// Stop active Colab tunnel and session
    ColabStop {
        #[arg(long)]
        session: Option<String>,
    },
    /// Establish SSH tunnel to an active Colab session
    Tunnel {
        #[arg(long)]
        session: Option<String>,
    },
    /// Sync workflows and bundled nodes to an active Colab session
    Sync {
        #[arg(long)]
        session: Option<String>,
        #[arg(long, default_value_t = false)]
        workflows_only: bool,
        #[arg(long, default_value_t = false)]
        plugins_only: bool,
        #[arg(long, default_value_t = false)]
        restart: bool,
    },
    /// Fetch managed models onto Colab runtime / Drive
    FetchModels {
        #[arg(long)]
        session: Option<String>,
        #[arg(long, default_value_t = false)]
        verify: bool,
    },
    /// Share active Colab ComfyUI via cloudflared quick tunnel
    Share {
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        remote_port: Option<u16>,
    },
}

pub async fn run_compute(
    client: &DaemonClient,
    cmd: ComputeCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        ComputeCmd::Instances => list_instances(client, as_json).await,
        ComputeCmd::Status => show_status(client, as_json).await,
        ComputeCmd::Preflight => show_preflight(client, as_json).await,
        ComputeCmd::Select { url } => select_instance(client, url, as_json).await,
        ComputeCmd::LocalStart => {
            let res: InstanceDescriptor = client
                .post_json::<(), InstanceDescriptor>("/api/compute/local/start", None)
                .await?;
            print_value(&res, as_json, |i| {
                format!("Started {} online={} url={}", i.name, i.online, i.url)
            })
        }
        ComputeCmd::LocalStop => {
            let res: LocalStopResponse = client
                .post_json::<(), LocalStopResponse>("/api/compute/local/stop", None)
                .await?;
            print_value(&res, as_json, |r| {
                format!("Local ComfyUI stopped={}", r.stopped)
            })
        }
        ComputeCmd::LocalSync => post_job(client, "/api/compute/local/sync", &(), as_json).await,
        ComputeCmd::ColabUp { gpu, session } => {
            let body = ColabUpPayload {
                gpu,
                session,
                ..ColabUpPayload::default()
            };
            post_job(client, "/api/compute/colab/up", &body, as_json).await
        }
        ComputeCmd::ColabStop { session } => colab_stop(client, session, as_json).await,
        ComputeCmd::Tunnel { session } => colab_tunnel(client, session, as_json).await,
        ComputeCmd::Sync {
            session,
            workflows_only,
            plugins_only,
            restart,
        } => {
            let body = ColabSyncPayload {
                session,
                workflows_only,
                plugins_only,
                restart,
                pre_approved: false,
            };
            post_job(client, "/api/compute/colab/sync", &body, as_json).await
        }
        ComputeCmd::FetchModels { session, verify } => {
            let body = ColabFetchModelsPayload {
                session,
                verify,
                pre_approved: false,
            };
            post_job(client, "/api/compute/colab/fetch-models", &body, as_json).await
        }
        ComputeCmd::Share {
            session,
            remote_port,
        } => colab_share(client, session, remote_port, as_json).await,
    }
}

async fn post_job<B: serde::Serialize + Sync>(
    client: &DaemonClient,
    path: &str,
    body: &B,
    as_json: bool,
) -> Result<(), CliError> {
    let job: JobSnapshot = client.post_json(path, Some(body)).await?;
    print_value(&job, as_json, |j| {
        format!("Job {} [status={:?}] {}", j.id.0, j.status, j.label)
    })
}

async fn list_instances(client: &DaemonClient, as_json: bool) -> Result<(), CliError> {
    let items: Vec<InstanceDescriptor> = client.get_json("/api/compute/instances", &[]).await?;
    print_value(&items, as_json, |list| {
        if list.is_empty() {
            return "No instances available.".to_owned();
        }
        list.iter()
            .map(|i| {
                format!(
                    "{} [{:?}] online={} managed={} url={}",
                    i.name, i.kind, i.online, i.managed, i.url
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
}

async fn show_status(client: &DaemonClient, as_json: bool) -> Result<(), CliError> {
    let status: ComputeStatusSummary = client.get_json("/api/compute/status", &[]).await?;
    print_value(&status, as_json, |s| {
        format!(
            "active={:?} instances={} tunnel_active={} colab_auth={}",
            s.active.as_ref().map(|a| a.url.as_str()),
            s.instances.len(),
            s.tunnel.active,
            s.colab_auth.authenticated
        )
    })
}

async fn show_preflight(client: &DaemonClient, as_json: bool) -> Result<(), CliError> {
    let pf: ComputePreflightResponse = client.get_json("/api/compute/preflight", &[]).await?;
    print_value(&pf, as_json, |p| {
        format!(
            "auth={} uv={} worker={} ssh={} key={} hf={}",
            p.google_auth.authenticated,
            p.uv_ready,
            p.worker_ready,
            p.ssh_client.ready,
            p.ssh_key.ready,
            p.hf_token_configured
        )
    })
}

async fn select_instance(
    client: &DaemonClient,
    url: String,
    as_json: bool,
) -> Result<(), CliError> {
    let status: ComputeStatusSummary = client
        .put_json("/api/compute/active", &ActiveInstanceRequest { url })
        .await?;
    print_value(&status, as_json, |s| {
        format!(
            "Active instance: {:?}",
            s.active.as_ref().map(|a| a.url.as_str())
        )
    })
}

async fn colab_stop(
    client: &DaemonClient,
    session: Option<String>,
    as_json: bool,
) -> Result<(), CliError> {
    let body = workbench_contracts::ColabStopPayload {
        session,
        endpoint: None,
    };
    let res: ColabSessionStopResult = client
        .post_json("/api/compute/colab/stop", Some(&body))
        .await?;
    print_value(&res, as_json, |r| {
        format!("Colab session stopped={}", r.stopped)
    })
}

async fn colab_tunnel(
    client: &DaemonClient,
    session: Option<String>,
    as_json: bool,
) -> Result<(), CliError> {
    let body = ColabTunnelPayload {
        session,
        ..ColabTunnelPayload::default()
    };
    let status: TunnelStatus = client
        .post_json("/api/compute/colab/tunnel", Some(&body))
        .await?;
    print_value(&status, as_json, |t| {
        format!(
            "Tunnel active={} online={} url={:?}",
            t.active, t.online, t.url
        )
    })
}

async fn colab_share(
    client: &DaemonClient,
    session: Option<String>,
    remote_port: Option<u16>,
    as_json: bool,
) -> Result<(), CliError> {
    let body = ColabSharePayload {
        session,
        remote_port,
    };
    let res: ColabShareResponse = client
        .post_json("/api/compute/colab/share", Some(&body))
        .await?;
    print_value(&res, as_json, |r| {
        format!(
            "Share active={} url={} status={:?}",
            r.active, r.url, r.status
        )
    })
}

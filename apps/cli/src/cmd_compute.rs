use clap::Subcommand;
use workbench_contracts::{
    ColabSessionStopResult, ColabUpPayload, ComputeStatusSummary, InstanceDescriptor, JobSnapshot,
    LocalStopResponse,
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
    /// Start managed local ComfyUI server
    LocalStart,
    /// Stop managed local ComfyUI server
    LocalStop,
    /// Enqueue Colab GPU startup job
    ColabUp {
        #[arg(long)]
        gpu: Option<String>,
    },
    /// Stop active Colab tunnel and session
    ColabStop,
}

pub async fn run_compute(
    client: &DaemonClient,
    cmd: ComputeCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        ComputeCmd::Instances => {
            let items: Vec<InstanceDescriptor> =
                client.get_json("/api/compute/instances", &[]).await?;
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
        ComputeCmd::Status => {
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
        ComputeCmd::ColabUp { gpu } => {
            let body = ColabUpPayload {
                gpu,
                ..ColabUpPayload::default()
            };
            let job: JobSnapshot = client
                .post_json("/api/compute/colab/up", Some(&body))
                .await?;
            print_value(&job, as_json, |j| {
                format!("Job {} [status={:?}] {}", j.id.0, j.status, j.label)
            })
        }
        ComputeCmd::ColabStop => {
            let res: ColabSessionStopResult = client
                .post_json::<(), ColabSessionStopResult>("/api/compute/colab/stop", None)
                .await?;
            print_value(&res, as_json, |r| {
                format!("Colab session stopped={}", r.stopped)
            })
        }
    }
}

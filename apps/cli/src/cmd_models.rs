use clap::Subcommand;
use serde_json::Value;
use workbench_contracts::{JobSnapshot, ModelEntry, ModelInventorySummary};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum ModelsCmd {
    /// List unified model inventory (checkpoints, LoRAs, vision models)
    Inventory,
    /// Verify a model's local file integrity and SHA-256 checksum
    Verify { model_id: String },
    /// Enqueue a background download job for a model
    Download { model_id: String },
}

pub async fn run_models(
    client: &DaemonClient,
    cmd: ModelsCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        ModelsCmd::Inventory => {
            let inv: ModelInventorySummary = client.get_json("/api/models", &[]).await?;
            print_value(&inv, as_json, |s| {
                let mut lines = vec![format!(
                    "Models: total={} ok={} missing={}",
                    s.total, s.ok, s.missing
                )];
                for m in &s.entries {
                    lines.push(format!(
                        "  {} [{}/{}] status={:?} expected_bytes={:?}",
                        m.id, m.kind, m.group, m.status, m.expected_bytes
                    ));
                }
                lines.join("\n")
            })
        }
        ModelsCmd::Verify { model_id } => {
            let entry: ModelEntry = client
                .post_json::<Value, ModelEntry>(&format!("/api/models/{model_id}/verify"), None)
                .await?;
            print_value(&entry, as_json, |m| {
                format!(
                    "{} [{}/{}] status={:?} actual_bytes={:?}",
                    m.id, m.kind, m.group, m.status, m.actual_bytes
                )
            })
        }
        ModelsCmd::Download { model_id } => {
            let job: JobSnapshot = client
                .post_json::<Value, JobSnapshot>(&format!("/api/models/{model_id}/download"), None)
                .await?;
            print_value(&job, as_json, |j| {
                format!("Enqueued download job {} [status={:?}]", j.id.0, j.status)
            })
        }
    }
}

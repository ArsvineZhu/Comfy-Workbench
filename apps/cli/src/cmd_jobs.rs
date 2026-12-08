use clap::Subcommand;
use serde_json::Value;
use workbench_contracts::{JobApprovePayload, JobInputPayload, JobLogEntry, JobSnapshot};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum JobsCmd {
    /// List recent durable jobs
    List {
        #[arg(long, default_value_t = 30)]
        limit: usize,
    },
    /// Show job details
    Get { job_id: String },
    /// Show log lines for a job
    Logs { job_id: String },
    /// Approve a job currently in AwaitingApproval state
    Approve {
        job_id: String,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Cancel a queued or running job
    Cancel { job_id: String },
    /// Submit interactive reply to a WaitingInput job prompt
    Input {
        job_id: String,
        #[arg(long)]
        prompt_id: String,
        #[arg(long, default_value = "")]
        reply: String,
        #[arg(long, default_value_t = false)]
        cancelled: bool,
    },
}

pub async fn run_jobs(client: &DaemonClient, cmd: JobsCmd, as_json: bool) -> Result<(), CliError> {
    match cmd {
        JobsCmd::List { limit } => {
            let jobs: Vec<JobSnapshot> = client
                .get_json("/api/jobs", &[("limit", limit.to_string())])
                .await?;
            print_value(&jobs, as_json, |list| {
                if list.is_empty() {
                    return "No jobs found.".to_owned();
                }
                list.iter()
                    .map(|j| format!("{} [{:?}] ({:?}) {}", j.id.0, j.status, j.kind, j.label))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        JobsCmd::Get { job_id } => {
            let job: JobSnapshot = client.get_json(&format!("/api/jobs/{job_id}"), &[]).await?;
            print_value(&job, as_json, |j| {
                format!(
                    "{} [{:?}] ({:?}) {}\n  origin={} error={:?}",
                    j.id.0, j.status, j.kind, j.label, j.origin_principal_id, j.error
                )
            })
        }
        JobsCmd::Logs { job_id } => {
            let logs: Vec<JobLogEntry> = client
                .get_json(&format!("/api/jobs/{job_id}/logs"), &[])
                .await?;
            print_value(&logs, as_json, |list| {
                list.iter()
                    .map(|e| format!("#{} [{}] {} {}", e.seq, e.level, e.timestamp, e.message))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        JobsCmd::Approve { job_id, reason } => {
            let body = JobApprovePayload {
                approved: true,
                reason,
            };
            let job: JobSnapshot = client
                .post_json(&format!("/api/jobs/{job_id}/approve"), Some(&body))
                .await?;
            print_value(&job, as_json, |j| {
                format!("Approved job {} -> status={:?}", j.id.0, j.status)
            })
        }
        JobsCmd::Cancel { job_id } => {
            let job: JobSnapshot = client
                .post_json::<Value, JobSnapshot>(&format!("/api/jobs/{job_id}/cancel"), None)
                .await?;
            print_value(&job, as_json, |j| {
                format!("Cancelled job {} -> status={:?}", j.id.0, j.status)
            })
        }
        JobsCmd::Input {
            job_id,
            prompt_id,
            reply,
            cancelled,
        } => {
            let body = JobInputPayload {
                prompt_id,
                reply,
                cancelled,
            };
            let res: Value = client
                .post_json(&format!("/api/jobs/{job_id}/input"), Some(&body))
                .await?;
            print_value(&res, as_json, |_| {
                format!("Delivered input to job {job_id}.")
            })
        }
    }
}

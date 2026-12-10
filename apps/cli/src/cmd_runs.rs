use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use clap::Subcommand;
use workbench_contracts::{BatchJobResponse, RunDetail, RunSummary, SubmitGenerationRequest};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum RunsCmd {
    /// List recent archived generation runs
    List {
        #[arg(long, default_value_t = 30)]
        limit: usize,
    },
    /// Show detailed run info and outputs
    Get { submission_id: String },
    /// Submit a single generation request (from JSON file or flags)
    Submit {
        #[arg(long)]
        request_file: Option<PathBuf>,
        #[arg(long)]
        workflow: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, default_value = "")]
        positive: String,
        #[arg(long, default_value = "")]
        negative: String,
    },
}

pub async fn run_runs(client: &DaemonClient, cmd: RunsCmd, as_json: bool) -> Result<(), CliError> {
    match cmd {
        RunsCmd::List { limit } => {
            let runs: Vec<RunSummary> = client
                .get_json("/api/runs", &[("limit", limit.to_string())])
                .await?;
            print_value(&runs, as_json, |list| {
                if list.is_empty() {
                    return "No runs found.".to_owned();
                }
                list.iter()
                    .map(|r| {
                        format!(
                            "{} [{}] {} ({}) outputs={}",
                            r.submission_id, r.state, r.title, r.workflow_id, r.output_count
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        RunsCmd::Get { submission_id } => {
            let detail: RunDetail = client
                .get_json(&format!("/api/runs/{submission_id}"), &[])
                .await?;
            print_value(&detail, as_json, |d| {
                format!(
                    "{} [{}] {}\n  workflow={} instance={} ({:?}) outputs={} redacted={}",
                    d.summary.submission_id,
                    d.summary.state,
                    d.summary.title,
                    d.summary.workflow_id,
                    d.summary.instance_name,
                    d.summary.instance_kind,
                    d.outputs.len(),
                    d.redacted
                )
            })
        }
        RunsCmd::Submit {
            request_file,
            workflow,
            title,
            positive,
            negative,
        } => {
            let body: SubmitGenerationRequest = if let Some(path) = request_file {
                serde_json::from_str(&fs::read_to_string(path)?)?
            } else {
                let wf = workflow.ok_or_else(|| {
                    CliError::Usage("provide either --request-file or --workflow".to_owned())
                })?;
                SubmitGenerationRequest {
                    workflow_name: wf,
                    title: Some(title.unwrap_or_else(|| "CLI Run".to_owned())),
                    positive,
                    negative,
                    collection_id: None,
                    scene_id: None,
                    overrides: BTreeMap::new(),
                    input_assets: BTreeMap::new(),
                    random_seed: true,
                    seed: None,
                    batch_size: None,
                    request_id: None,
                    instance_url: None,
                }
            };
            let res: BatchJobResponse = client
                .post_json("/api/studio/generation/submit", Some(&body))
                .await?;
            print_value(&res, as_json, |r| {
                format!(
                    "Submitted batch {} -> job {} [status={:?}]",
                    r.batch.id, r.job.id.0, r.job.status
                )
            })
        }
    }
}

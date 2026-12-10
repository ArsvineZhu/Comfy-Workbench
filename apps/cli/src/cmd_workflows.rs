use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use clap::Subcommand;
use serde_json::Value;
use workbench_contracts::{CompiledWorkflow, WorkflowCompileRequest, WorkflowSummary};
use workbench_workflows::WorkflowSchema;

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum WorkflowsCmd {
    /// List registered ComfyUI workflows
    List,
    /// Inspect control fields for a workflow
    Schema { name: String },
    /// Compile a workflow prompt from positive/negative text and optional params JSON file
    Compile {
        name: String,
        #[arg(long, default_value = "")]
        positive: String,
        #[arg(long, default_value = "")]
        negative: String,
        #[arg(long)]
        params_file: Option<PathBuf>,
        #[arg(long)]
        seed: Option<u64>,
        #[arg(long, default_value_t = false)]
        random_seed: bool,
    },
}

pub async fn run_workflows(
    client: &DaemonClient,
    cmd: WorkflowsCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        WorkflowsCmd::List => {
            let items: Vec<WorkflowSummary> = client.get_json("/api/workflows", &[]).await?;
            print_value(&items, as_json, |list| {
                if list.is_empty() {
                    return "No workflows found.".to_owned();
                }
                list.iter()
                    .map(|w| {
                        format!(
                            "{} ({}) controls={} stages={}",
                            w.name,
                            w.title,
                            w.control_count,
                            w.output_stages.len()
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        WorkflowsCmd::Schema { name } => {
            let path = format!("/api/workflows/{name}/schema");
            let schema: WorkflowSchema = client.get_json(&path, &[]).await?;
            print_value(&schema, as_json, |s| {
                s.controls
                    .iter()
                    .map(|f| format!("{} [{}] ({}) group={}", f.key, f.kind, f.label, f.group))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        WorkflowsCmd::Compile {
            name,
            positive,
            negative,
            params_file,
            seed,
            random_seed,
        } => {
            let overrides: BTreeMap<String, Value> = if let Some(p) = params_file {
                serde_json::from_str(&fs::read_to_string(p)?)?
            } else {
                BTreeMap::new()
            };
            let body = WorkflowCompileRequest {
                positive,
                negative,
                overrides,
                random_seed,
                seed,
            };
            let path = format!("/api/workflows/{name}/compile");
            let compiled: CompiledWorkflow = client.post_json(&path, Some(&body)).await?;
            print_value(&compiled, as_json, |c| {
                format!(
                    "Compiled {} prompt nodes (seed={:?})",
                    c.prompt.len(),
                    c.seed_used
                )
            })
        }
    }
}

mod ops;

use std::path::PathBuf;

use clap::Subcommand;
use workbench_contracts::{ColabTrainPayload, JobSnapshot, LoraPreset};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum LoraCmd {
    /// List LoRA projects visible to the caller
    List,
    /// Fetch project details, effective captions, and optionally download visible images
    Get {
        name: String,
        #[arg(long)]
        download_dir: Option<PathBuf>,
    },
    /// Run dataset quality audit on a LoRA project
    Audit { name: String },
    /// Batch-submit SetCaptionOverride Agent proposals from a JSON file
    ProposeCaptions {
        name: String,
        #[arg(long)]
        file: PathBuf,
        #[arg(long, default_value_t = false)]
        allow_missing_trigger: bool,
    },
    /// Exclude or re-include an item in a LoRA project (Owner only)
    Exclude {
        name: String,
        sha256: String,
        #[arg(long, default_value_t = false)]
        include: bool,
    },
    /// Compute LoRA training hyperparameter & VRAM plan
    Plan {
        name: String,
        #[arg(long)]
        preset: Option<String>,
        #[arg(long)]
        target_steps: Option<u32>,
        #[arg(long)]
        vram_gb: Option<f64>,
    },
    /// Stage dataset images/captions and project.toml for training
    Prepare {
        name: String,
        #[arg(long, default_value_t = false)]
        allow_untagged: bool,
    },
    /// Enqueue auto-tag job for a LoRA project (Owner only)
    Tag {
        name: String,
        #[arg(long, default_value_t = false)]
        force: bool,
        #[arg(long, default_value = "auto")]
        compute_mode: String,
    },
    /// Enqueue watermark scan across active LoRA project items
    WatermarkScan {
        name: String,
        #[arg(long)]
        threshold: Option<f64>,
    },
    /// Probe active Colab readiness and checkpoints for a LoRA project
    Readiness {
        name: String,
        #[arg(long)]
        session: Option<String>,
    },
    /// Start Colab LoRA training (auto-deploy by default)
    Train {
        name: String,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        gpu: Option<String>,
        #[arg(long)]
        preset: Option<String>,
        #[arg(long)]
        target_steps: Option<u32>,
        #[arg(long, default_value_t = false)]
        resume: bool,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        auto_deploy: bool,
    },
    /// Attach to a running remote Colab training session
    Attach {
        name: String,
        #[arg(long)]
        session: Option<String>,
    },
    /// Deploy a trained LoRA checkpoint from Google Drive / Colab to ComfyUI
    Deploy {
        name: String,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        checkpoint: Option<String>,
    },
}

pub fn parse_preset(preset: Option<&str>) -> Result<Option<LoraPreset>, CliError> {
    match preset.map(str::trim).filter(|s| !s.is_empty()) {
        Some("lora") => Ok(Some(LoraPreset::Lora)),
        Some("locon") => Ok(Some(LoraPreset::Locon)),
        Some(other) => Err(CliError::Usage(format!(
            "invalid preset '{other}', expected 'lora' or 'locon'"
        ))),
        None => Ok(None),
    }
}

pub async fn run_lora(client: &DaemonClient, cmd: LoraCmd, as_json: bool) -> Result<(), CliError> {
    match cmd {
        LoraCmd::List => ops::list_projects(client, as_json).await,
        LoraCmd::Get { name, download_dir } => {
            ops::get_project(client, &name, download_dir.as_deref(), as_json).await
        }
        LoraCmd::Audit { name } => ops::audit_project(client, &name, as_json).await,
        LoraCmd::ProposeCaptions {
            name,
            file,
            allow_missing_trigger,
        } => ops::propose_captions(client, &name, &file, allow_missing_trigger, as_json).await,
        LoraCmd::Exclude {
            name,
            sha256,
            include,
        } => ops::set_excluded(client, &name, &sha256, !include, as_json).await,
        LoraCmd::Plan {
            name,
            preset,
            target_steps,
            vram_gb,
        } => {
            ops::plan_project(
                client,
                &name,
                parse_preset(preset.as_deref())?,
                target_steps,
                vram_gb,
                as_json,
            )
            .await
        }
        LoraCmd::Prepare {
            name,
            allow_untagged,
        } => ops::prepare_project(client, &name, allow_untagged, as_json).await,
        LoraCmd::Tag {
            name,
            force,
            compute_mode,
        } => ops::tag_project(client, &name, force, &compute_mode, as_json).await,
        LoraCmd::WatermarkScan { name, threshold } => {
            ops::watermark_scan(client, &name, threshold, as_json).await
        }
        LoraCmd::Readiness { name, session } => {
            ops::colab_readiness(client, &name, session.as_deref(), as_json).await
        }
        LoraCmd::Train {
            name,
            session,
            gpu,
            preset,
            target_steps,
            resume,
            auto_deploy,
        } => {
            ops::colab_train(
                client,
                &name,
                session,
                gpu,
                parse_preset(preset.as_deref())?,
                target_steps,
                resume,
                auto_deploy,
                as_json,
            )
            .await
        }
        LoraCmd::Attach { name, session } => {
            enqueue_stage_cmd(client, &name, "attach", session, None, as_json).await
        }
        LoraCmd::Deploy {
            name,
            session,
            checkpoint,
        } => enqueue_stage_cmd(client, &name, "deploy", session, checkpoint, as_json).await,
    }
}

async fn enqueue_stage_cmd(
    client: &DaemonClient,
    name: &str,
    stage: &str,
    session: Option<String>,
    checkpoint_name: Option<String>,
    as_json: bool,
) -> Result<(), CliError> {
    let body = ColabTrainPayload {
        session,
        checkpoint_name,
        ..ColabTrainPayload::default()
    };
    let snap: JobSnapshot = client
        .post_json(
            &format!("/api/lora/projects/{name}/colab/{stage}"),
            Some(&body),
        )
        .await?;
    print_value(&snap, as_json, |j| {
        format!("{} [{:?}] ({:?}) {}", j.id.0, j.status, j.kind, j.label)
    })
}

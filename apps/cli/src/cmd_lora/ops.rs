use std::collections::HashMap;
use std::fs;
use std::path::Path;

use serde::Deserialize;
use workbench_contracts::{
    AgentProposalPatch, BatchCreateProposalsPayload, BatchCreateProposalsResponse,
    ColabReadinessReport, ColabTrainPayload, CreateProposalPayload, DatasetAuditReport,
    JobSnapshot, LoraPreset, LoraProjectDetail, LoraProjectItemDto, LoraProjectSummary,
    NullablePatch, PlanLoraProjectPayload, PrepareLoraProjectPayload, PrepareLoraProjectSummary,
    ResourceKind, TagProjectPayload, TrainingPlanConfig, UpdateLoraProjectItemPayload,
    UpsertLoraProjectItemResponse, WatermarkScanPayload,
};

use crate::client::DaemonClient;
use crate::cmd_assets::parse_vision_compute_mode;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptionPatchEntry {
    #[serde(default)]
    sha256: Option<String>,
    caption: String,
    #[serde(default)]
    summary: Option<String>,
}

pub(super) async fn list_projects(client: &DaemonClient, as_json: bool) -> Result<(), CliError> {
    let projects: Vec<LoraProjectSummary> = client.get_json("/api/lora/projects", &[]).await?;
    print_value(&projects, as_json, |list| {
        if list.is_empty() {
            return "No LoRA projects visible (check agent grants with `workbench agent whoami`)."
                .to_owned();
        }
        list.iter()
            .map(|p| {
                format!(
                    "{} ({:?}, trigger='{}', base={}, items={})",
                    p.name, p.preset, p.trigger_word, p.base_model, p.item_count
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
}

pub(super) async fn get_project(
    client: &DaemonClient,
    name: &str,
    download_dir: Option<&Path>,
    as_json: bool,
) -> Result<(), CliError> {
    let detail: LoraProjectDetail = client
        .get_json(&format!("/api/lora/projects/{name}"), &[])
        .await?;
    let mut downloaded = 0_usize;
    if let Some(dir) = download_dir {
        downloaded = download_project_images(client, &detail.items, dir).await?;
    }
    print_value(&detail, as_json, |d| {
        let mut lines = vec![format!(
            "{} ({:?}, trigger='{}', items={}, redacted={}, downloaded={})",
            d.summary.name,
            d.summary.preset,
            d.summary.trigger_word,
            d.items.len(),
            d.redacted,
            downloaded
        )];
        for (idx, it) in d.items.iter().enumerate() {
            lines.push(format!(
                "[{:02}] {} {}x{} grp={} ex={} | {}",
                idx + 1,
                &it.sha256[..12.min(it.sha256.len())],
                it.width,
                it.height,
                it.group_folder,
                it.excluded,
                it.effective_caption
            ));
        }
        lines.join("\n")
    })
}

async fn download_project_images(
    client: &DaemonClient,
    items: &[LoraProjectItemDto],
    dir: &Path,
) -> Result<usize, CliError> {
    fs::create_dir_all(dir)?;
    let mut downloaded = 0_usize;
    for (idx, it) in items.iter().enumerate() {
        let Some(ref media_url) = it.media_url else {
            continue;
        };
        let (bytes, ct) = client.get_bytes(media_url).await?;
        let ext = if ct.contains("jpeg") {
            "jpg"
        } else if ct.contains("webp") {
            "webp"
        } else {
            "png"
        };
        let short = &it.sha256[..12.min(it.sha256.len())];
        fs::write(dir.join(format!("{:02}_{short}.{ext}", idx + 1)), bytes)?;
        downloaded += 1;
    }
    Ok(downloaded)
}

pub(super) async fn audit_project(
    client: &DaemonClient,
    name: &str,
    as_json: bool,
) -> Result<(), CliError> {
    let report: DatasetAuditReport = client
        .post_json::<(), DatasetAuditReport>(&format!("/api/lora/projects/{name}/audit"), None)
        .await?;
    print_value(&report, as_json, |r| {
        format!(
            "Audit {}: active={}, excluded={}, tagged={}, uniqueTags={}, issues={}",
            r.project_name,
            r.summary.active_count,
            r.summary.excluded_count,
            r.summary.tagged_count,
            r.summary.unique_tag_count,
            r.issues.len()
        )
    })
}

pub(super) async fn propose_captions(
    client: &DaemonClient,
    name: &str,
    file: &Path,
    allow_missing_trigger: bool,
    as_json: bool,
) -> Result<(), CliError> {
    let detail: LoraProjectDetail = client
        .get_json(&format!("/api/lora/projects/{name}"), &[])
        .await?;
    let entries = parse_caption_entries(file)?;
    let shas: Vec<&str> = detail.items.iter().map(|i| i.sha256.as_str()).collect();
    let trigger = detail.summary.trigger_word.trim().to_ascii_lowercase();

    let mut proposals = Vec::with_capacity(entries.len());
    for (raw_id, entry) in entries {
        let full_sha = resolve_unique_sha(&shas, &raw_id)?;
        let caption = entry.caption.trim().to_owned();
        if caption.is_empty() {
            return Err(CliError::Usage(format!("empty caption for '{raw_id}'")));
        }
        let is_no_humans_scenery = caption
            .split(',')
            .any(|tag| tag.trim().eq_ignore_ascii_case("no humans"));
        if !allow_missing_trigger && !trigger.is_empty() && !is_no_humans_scenery {
            let first = caption
                .split(',')
                .next()
                .map_or("", str::trim)
                .to_ascii_lowercase();
            if first != trigger {
                return Err(CliError::Usage(format!(
                    "caption for '{raw_id}' must start with trigger '{trigger}' (or pass --allow-missing-trigger)"
                )));
            }
        }
        let summary = entry
            .summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(
                || format!("Caption review for {}", &full_sha[..12.min(full_sha.len())]),
                ToOwned::to_owned,
            );
        proposals.push(CreateProposalPayload {
            resource_kind: ResourceKind::LoraProject,
            resource_id: detail.summary.name.clone(),
            summary,
            patch: AgentProposalPatch::SetCaptionOverride {
                project_name: detail.summary.name.clone(),
                sha256: full_sha,
                caption_override: caption,
            },
        });
    }

    let resp: BatchCreateProposalsResponse = client
        .post_json(
            "/api/auth/proposals/batch",
            Some(&BatchCreateProposalsPayload { proposals }),
        )
        .await?;
    print_value(&resp, as_json, |r| {
        format!(
            "Submitted {} caption proposal(s) for '{}'.",
            r.proposals.len(),
            detail.summary.name
        )
    })
}

pub(super) async fn set_excluded(
    client: &DaemonClient,
    name: &str,
    raw_sha: &str,
    excluded: bool,
    as_json: bool,
) -> Result<(), CliError> {
    let detail: LoraProjectDetail = client
        .get_json(&format!("/api/lora/projects/{name}"), &[])
        .await?;
    let shas: Vec<&str> = detail.items.iter().map(|i| i.sha256.as_str()).collect();
    let full_sha = resolve_unique_sha(&shas, raw_sha)?;
    let resp: UpsertLoraProjectItemResponse = client
        .put_json(
            &format!("/api/lora/projects/{name}/items/{full_sha}"),
            &UpdateLoraProjectItemPayload {
                group_folder: None,
                caption_override: NullablePatch::Keep,
                excluded: Some(excluded),
                mask_rects: NullablePatch::Keep,
            },
        )
        .await?;
    print_value(&resp, as_json, |r| {
        format!(
            "{} item {} in '{}'.",
            if excluded { "Excluded" } else { "Included" },
            &r.sha256[..12.min(r.sha256.len())],
            r.project
        )
    })
}

pub(super) async fn plan_project(
    client: &DaemonClient,
    name: &str,
    preset: Option<LoraPreset>,
    target_steps: Option<u32>,
    vram_gb: Option<f64>,
    as_json: bool,
) -> Result<(), CliError> {
    let plan: TrainingPlanConfig = client
        .post_json(
            &format!("/api/lora/projects/{name}/plan"),
            Some(&PlanLoraProjectPayload {
                preset,
                target_steps,
                vram_gb,
            }),
        )
        .await?;
    print_value(&plan, as_json, |p| {
        format!(
            "Plan {} ({:?}): images={} batch={}x{} epochs={} steps={} dim={}/{} lr={}",
            p.project_name,
            p.preset,
            p.image_count,
            p.batch_size,
            p.grad_accum,
            p.epochs,
            p.max_train_steps,
            p.network_dim,
            p.network_alpha,
            p.learning_rate
        )
    })
}

pub(super) async fn prepare_project(
    client: &DaemonClient,
    name: &str,
    allow_untagged: bool,
    as_json: bool,
) -> Result<(), CliError> {
    let summary: PrepareLoraProjectSummary = client
        .post_json(
            &format!("/api/lora/projects/{name}/prepare"),
            Some(&PrepareLoraProjectPayload { allow_untagged }),
        )
        .await?;
    print_value(&summary, as_json, |s| {
        format!(
            "Prepared {} item(s) (excluded={}, corrupt={}, masked={}) dir={}",
            s.prepared_count, s.skipped_excluded, s.skipped_corrupt, s.masked_count, s.dataset_dir
        )
    })
}

pub(super) async fn tag_project(
    client: &DaemonClient,
    name: &str,
    force: bool,
    compute_mode: &str,
    as_json: bool,
) -> Result<(), CliError> {
    let payload = TagProjectPayload {
        force,
        compute_mode: parse_vision_compute_mode(compute_mode)?,
        raw_threshold: None,
    };
    let snap: JobSnapshot = client
        .post_json(&format!("/api/lora/projects/{name}/tag"), Some(&payload))
        .await?;
    print_value(&snap, as_json, |j| {
        format!("{} [{:?}] ({:?}) {}", j.id.0, j.status, j.kind, j.label)
    })
}

pub(super) async fn watermark_scan(
    client: &DaemonClient,
    name: &str,
    threshold: Option<f64>,
    as_json: bool,
) -> Result<(), CliError> {
    let snap: JobSnapshot = client
        .post_json(
            &format!("/api/lora/projects/{name}/watermark-scan"),
            Some(&WatermarkScanPayload { threshold }),
        )
        .await?;
    print_value(&snap, as_json, |j| {
        format!("{} [{:?}] ({:?}) {}", j.id.0, j.status, j.kind, j.label)
    })
}

pub(super) async fn colab_readiness(
    client: &DaemonClient,
    name: &str,
    session: Option<&str>,
    as_json: bool,
) -> Result<(), CliError> {
    let mut query = Vec::new();
    if let Some(sess) = session.map(str::trim).filter(|s| !s.is_empty()) {
        query.push(("session", sess.to_owned()));
    }
    let report: ColabReadinessReport = client
        .get_json(
            &format!("/api/lora/projects/{name}/colab/readiness"),
            &query,
        )
        .await?;
    print_value(&report, as_json, |r| {
        format!(
            "{} session={:?} drive={} venv={} sd={} base_model={} gpu={:?} train_running={} pid={:?}\n  {}",
            r.project_name,
            r.session_name,
            r.drive_mounted,
            r.venv_ready,
            r.sd_scripts_ready,
            r.base_model_ready,
            r.gpu_name,
            r.train_running,
            r.train_pid,
            r.detail
        )
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn colab_train(
    client: &DaemonClient,
    name: &str,
    session: Option<String>,
    gpu: Option<String>,
    preset: Option<LoraPreset>,
    target_steps: Option<u32>,
    resume: bool,
    auto_deploy: bool,
    as_json: bool,
) -> Result<(), CliError> {
    let path = if auto_deploy {
        format!("/api/lora/projects/{name}/colab/auto-train")
    } else {
        format!("/api/lora/projects/{name}/colab/train")
    };
    let payload = ColabTrainPayload {
        session,
        gpu,
        preset,
        resume,
        target_steps,
        auto_deploy,
        drive_root: None,
        lora_root: None,
        allow_untagged: false,
        checkpoint_name: None,
    };
    let snap: JobSnapshot = client.post_json(&path, Some(&payload)).await?;
    print_value(&snap, as_json, |j| {
        format!("{} [{:?}] ({:?}) {}", j.id.0, j.status, j.kind, j.label)
    })
}

fn parse_caption_entries(file: &Path) -> Result<Vec<(String, CaptionPatchEntry)>, CliError> {
    let raw = fs::read_to_string(file)?;
    if let Ok(list) = serde_json::from_str::<Vec<CaptionPatchEntry>>(&raw) {
        let mut out = Vec::with_capacity(list.len());
        for entry in list {
            let key = entry
                .sha256
                .clone()
                .ok_or_else(|| CliError::Usage("array entry missing 'sha256'".to_owned()))?;
            out.push((key, entry));
        }
        return Ok(out);
    }
    let map: HashMap<String, CaptionPatchEntry> = serde_json::from_str(&raw)?;
    let mut pairs: Vec<(String, CaptionPatchEntry)> = map.into_iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(pairs)
}

fn resolve_unique_sha(candidates: &[&str], raw_prefix: &str) -> Result<String, CliError> {
    let needle = raw_prefix.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return Err(CliError::Usage("empty sha256 or prefix".to_owned()));
    }
    let matches: Vec<&str> = candidates
        .iter()
        .copied()
        .filter(|sha| sha.to_ascii_lowercase().starts_with(&needle))
        .collect();
    match matches.as_slice() {
        [exact] => Ok((*exact).to_owned()),
        [] => Err(CliError::Usage(format!(
            "no project item matches sha/prefix '{raw_prefix}'"
        ))),
        _ => Err(CliError::Usage(format!(
            "ambiguous sha prefix '{raw_prefix}' matched {} items",
            matches.len()
        ))),
    }
}

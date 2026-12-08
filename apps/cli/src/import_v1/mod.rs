mod assets_transfer;
mod db_runs_lora;
mod db_transfer;
mod files_transfer;
mod normalize;

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use workbench_platform::config::find_repo_root;
use workbench_platform::store::StudioStore;

use crate::error::CliError;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportV1Report {
    pub dry_run: bool,
    pub assets: usize,
    pub blobs_copied: usize,
    pub missing_asset_blobs: usize,
    pub masks_copied: usize,
    pub vision_model_files_copied: usize,
    pub auxiliary_files_copied: usize,
    pub vision_workspace: usize,
    pub asset_tags: usize,
    pub asset_palettes: usize,
    pub asset_character_colors: usize,
    pub asset_watermark_regions: usize,
    pub asset_watermark_candidates: usize,
    pub media_nsfw_cache: usize,
    pub collections: usize,
    pub presets: usize,
    pub lint_rules_imported: bool,
    pub runs: usize,
    pub run_outputs: usize,
    pub run_outputs_linked: usize,
    pub batches: usize,
    pub batch_workflows: usize,
    pub batch_items: usize,
    pub lora_projects: usize,
    pub lora_project_items: usize,
    pub lora_masks_merged: usize,
    pub lora_exclusions_merged: usize,
    pub settings: usize,
    pub runtime_state_entries: usize,
    pub remote_model_catalogs: usize,
    pub redacted_secret_fields: Vec<String>,
    pub warnings: Vec<String>,
}

/// Convert a legacy v1 `<legacy_dir>` (`studio.sqlite3`, `assets/{blobs,masks}`, `settings.json`,
/// `lora_projects/*/project.toml` + `03_reports/{exclude.txt,watermark_masks.json}`) into a
/// clean v2 `<target_dir>` without ever mutating `<legacy_dir>`.
pub fn run_import_v1(
    legacy_dir: &Path,
    target_dir: &Path,
    dry_run: bool,
) -> Result<ImportV1Report, CliError> {
    let workflows_dir = find_repo_root(None).map(|root| root.join("workflows"));
    run_import_v1_with_workflows(legacy_dir, target_dir, workflows_dir.as_deref(), dry_run)
}

pub fn run_import_v1_with_workflows(
    legacy_dir: &Path,
    target_dir: &Path,
    workflows_dir: Option<&Path>,
    dry_run: bool,
) -> Result<ImportV1Report, CliError> {
    if !legacy_dir.is_dir() {
        return Err(CliError::Usage(format!(
            "legacy directory does not exist: {}",
            legacy_dir.display()
        )));
    }
    if legacy_dir
        .canonicalize()
        .ok()
        .zip(target_dir.canonicalize().ok())
        .is_some_and(|(a, b)| a == b)
    {
        return Err(CliError::Usage(
            "target_dir must be a separate directory from legacy_dir".to_owned(),
        ));
    }

    let mut report = ImportV1Report {
        dry_run,
        ..ImportV1Report::default()
    };

    let legacy_db_path = legacy_dir.join("studio.sqlite3");
    let legacy_conn = if legacy_db_path.is_file() {
        Some(Connection::open_with_flags(
            &legacy_db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?)
    } else {
        report
            .warnings
            .push("legacy studio.sqlite3 not found; skipping SQLite import".to_owned());
        None
    };

    let target_store = if dry_run {
        None
    } else {
        std::fs::create_dir_all(target_dir)?;
        Some(StudioStore::open(target_dir.join("studio.sqlite3"))?)
    };

    let workflows = workflows_dir
        .filter(|dir| dir.is_dir())
        .map_or_else(HashMap::new, normalize::load_workflows_map);

    let mut imported_assets = HashSet::new();
    let mut asset_sources = Vec::new();
    if let Some(ref conn) = legacy_conn {
        db_transfer::transfer_database(
            conn,
            target_store.as_ref(),
            &workflows,
            &mut imported_assets,
            &mut asset_sources,
            &mut report,
        )?;
    }

    assets_transfer::transfer_blobs_and_masks(
        legacy_dir,
        target_dir,
        &asset_sources,
        dry_run,
        &mut report,
    )?;
    assets_transfer::transfer_auxiliary_dirs(legacy_dir, target_dir, dry_run, &mut report)?;
    files_transfer::transfer_settings_json(legacy_dir, target_store.as_ref(), &mut report)?;
    files_transfer::unify_lora_projects_from_disk(
        legacy_dir,
        target_store.as_ref(),
        &imported_assets,
        &asset_sources,
        &mut report,
    )?;

    Ok(report)
}

pub fn format_report_human(report: &ImportV1Report) -> String {
    let mode = if report.dry_run {
        "DRY RUN"
    } else {
        "COMPLETED"
    };
    let mut out = format!(
        "v1 -> v2 import {mode}\n  Assets: {} (blobs: {}, missing: {}, masks: {}, vision_models: {}, aux_files: {})\n  Vision: {} tags, {} palettes, {} char-colors, {} wm-regions, {} wm-candidates, {} nsfw-cache\n  Studio: {} collections, {} presets, lint_rules={}\n  Runs/Batches: {} runs ({} outputs, {} linked), {} batches ({} items)\n  LoRA: {} projects, {} items (masks merged: {}, exclusions merged: {})\n  Config: {} settings, {} runtime_state, {} remote_catalogs",
        report.assets,
        report.blobs_copied,
        report.missing_asset_blobs,
        report.masks_copied,
        report.vision_model_files_copied,
        report.auxiliary_files_copied,
        report.asset_tags,
        report.asset_palettes,
        report.asset_character_colors,
        report.asset_watermark_regions,
        report.asset_watermark_candidates,
        report.media_nsfw_cache,
        report.collections,
        report.presets,
        report.lint_rules_imported,
        report.runs,
        report.run_outputs,
        report.run_outputs_linked,
        report.batches,
        report.batch_items,
        report.lora_projects,
        report.lora_project_items,
        report.lora_masks_merged,
        report.lora_exclusions_merged,
        report.settings,
        report.runtime_state_entries,
        report.remote_model_catalogs,
    );
    if !report.redacted_secret_fields.is_empty() {
        out.push_str("\n  Redacted secrets (not copied to SQLite): ");
        out.push_str(&report.redacted_secret_fields.join(", "));
    }
    if !report.warnings.is_empty() {
        out.push_str("\n  Warnings:\n    - ");
        out.push_str(&report.warnings.join("\n    - "));
    }
    out
}

use std::path::{Path, PathBuf};

use workbench_contracts::{
    AccessLevel, ColorCalibrationProfile, DatasetAuditSummary, Principal, ResourceKind,
    TrainingPlanConfig,
};
use workbench_platform::files::validate_safe_slug;

use crate::audit::{AuditConfig, AuditInputItem, DatasetAuditReport, run_dataset_audit};
use crate::calibration::{compute_color_calibration_profile, export_calibration_profile_json};
use crate::error::TrainingError;
use crate::prepare::{
    PrepareItemInput, PrepareSummary, export_project_toml_artifact, prepare_dataset_artifacts,
};
use crate::project::{TrainingService, to_audit_config};
use crate::store_ops::{
    StoredProjectRow, fetch_asset_tags_by_category, fetch_asset_user_tag_revisions,
    fetch_project_items, fetch_project_row, prediction_to_str, preset_to_str,
};
use crate::train_builder::{BuiltTrainPlan, TrainPlanRequest, build_train_plan_artifacts};

impl TrainingService {
    pub(crate) fn load_prepare_inputs(
        &self,
        project_name: &str,
    ) -> Result<(StoredProjectRow, Vec<PrepareItemInput>), TrainingError> {
        self.store().with_read(|conn| {
            let row = fetch_project_row(conn, project_name)?
                .ok_or_else(|| TrainingError::NotFound(project_name.to_owned()))?;
            let items = fetch_project_items(conn, project_name)?;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let (raw_general, raw_char) = fetch_asset_tags_by_category(conn, &item.sha256)?;
                let (user_added, user_removed) =
                    fetch_asset_user_tag_revisions(conn, &item.sha256)?;
                let disk_path = self.assets().blob_disk_path(&item.sha256)?;
                let short_sha = &item.sha256[..12.min(item.sha256.len())];
                out.push(PrepareItemInput {
                    audit: AuditInputItem {
                        sha256: item.sha256.clone(),
                        group_folder: item.group_folder.clone(),
                        excluded: item.excluded,
                        disk_path,
                        caption_override: item.caption_override,
                        raw_general_tags: raw_general,
                        raw_character_tags: raw_char,
                        user_added_tags: user_added,
                        user_removed_tags: user_removed,
                    },
                    stem_hint: format!("{}_{short_sha}", item.group_folder),
                    mask_rects: item.mask_rects,
                });
            }
            Ok((row, out))
        })
    }

    pub fn audit_project(
        &self,
        principal: &Principal,
        project_name: &str,
    ) -> Result<(DatasetAuditSummary, DatasetAuditReport), TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let (row, inputs) = self.load_prepare_inputs(clean_proj)?;
        let audit_items: Vec<AuditInputItem> = inputs.into_iter().map(|i| i.audit).collect();
        let cfg: AuditConfig = to_audit_config(&row);
        let report = run_dataset_audit(&audit_items, &cfg);
        Ok((report.to_contract_summary(), report))
    }

    pub fn prepare_project(
        &self,
        principal: &Principal,
        project_name: &str,
        staging_root: &Path,
        allow_untagged: bool,
    ) -> Result<PrepareSummary, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Run,
        )?;
        let (row, inputs) = self.load_prepare_inputs(clean_proj)?;
        let subset_dir = staging_root.join("02_dataset").join("1_subject");
        let manifest_path = staging_root
            .join("03_reports")
            .join("dataset_manifest.json");
        let summary = prepare_dataset_artifacts(
            &inputs,
            &to_audit_config(&row),
            &subset_dir,
            &manifest_path,
            allow_untagged,
        )?;
        let proj_toml_path = staging_root.join("project.toml");
        export_project_toml_artifact(
            &row.name,
            preset_to_str(row.preset),
            &row.base_model,
            prediction_to_str(row.prediction_type),
            &row.trigger_word,
            row.config.target_steps,
            row.config.quick_tag_groups.as_deref(),
            &proj_toml_path,
        )?;
        Ok(summary)
    }

    pub fn build_training_plan(
        &self,
        principal: &Principal,
        project_name: &str,
        gpu_vram_mib: Option<u32>,
        out_config_dir: &Path,
    ) -> Result<(TrainingPlanConfig, BuiltTrainPlan), TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let (row, inputs) = self.load_prepare_inputs(clean_proj)?;
        let active: Vec<&PrepareItemInput> = inputs.iter().filter(|i| !i.audit.excluded).collect();
        let image_count = u32::try_from(active.len()).unwrap_or(u32::MAX);
        let has_alpha_masks = active.iter().any(|i| !i.mask_rects.is_empty());
        let req = TrainPlanRequest {
            project_name: row.name.clone(),
            preset: preset_to_str(row.preset).to_owned(),
            base_model: row.base_model.clone(),
            prediction_type: prediction_to_str(row.prediction_type).to_owned(),
            trigger_word: row.trigger_word.clone(),
            image_count,
            effective_batch: row.config.effective_batch,
            target_steps: row.config.target_steps,
            max_train_steps_override: None,
            network_dim: row.config.network_dim,
            network_alpha: row.config.network_alpha,
            conv_dim: row.config.conv_dim,
            conv_alpha: row.config.conv_alpha,
            unet_lr: row.config.unet_lr,
            gpu_vram_mib,
            has_alpha_masks,
            base_model_path: None,
            runtime_subset_dir: format!("/content/lora_work/{}/dataset/1_subject", row.name),
            runtime_output_dir: format!("/content/lora_work/{}/output/checkpoints", row.name),
            runtime_logging_dir: format!("/content/lora_work/{}/output/logs", row.name),
            out_config_dir: out_config_dir.to_path_buf(),
        };
        let built = build_train_plan_artifacts(&req)?;
        Ok((built.to_plan_config(&req), built))
    }

    pub fn calibrate_project(
        &self,
        principal: &Principal,
        project_name: &str,
        profile_name: Option<&str>,
        export_json_path: Option<&Path>,
    ) -> Result<ColorCalibrationProfile, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let (_row, inputs) = self.load_prepare_inputs(clean_proj)?;
        let paths: Vec<PathBuf> = inputs
            .into_iter()
            .filter(|i| !i.audit.excluded)
            .map(|i| i.audit.disk_path)
            .collect();
        let path_refs: Vec<&Path> = paths.iter().map(PathBuf::as_path).collect();
        let profile = compute_color_calibration_profile(
            profile_name.unwrap_or(clean_proj),
            &path_refs,
            None,
        )?;
        if let Some(dest) = export_json_path {
            export_calibration_profile_json(&profile, dest)?;
        }
        Ok(profile)
    }
}

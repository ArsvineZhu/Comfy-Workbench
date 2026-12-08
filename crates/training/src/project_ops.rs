use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::Deserialize;
use workbench_auth::AuthError;
use workbench_contracts::{
    AccessLevel, AssetUserTagState, ColorCalibrationProfile, DatasetAuditSummary, LoraPreset,
    LoraProjectDetail, PredictionType, Principal, ResourceKind, TrainingPlanConfig,
};
use workbench_platform::files::{validate_safe_slug, validate_sha256};
use workbench_platform::store::{OptionalExtension, StoreError, params};

use crate::audit::{AuditConfig, AuditInputItem, DatasetAuditReport, run_dataset_audit};
use crate::calibration::{compute_color_calibration_profile, export_calibration_profile_json};
use crate::error::TrainingError;
use crate::prepare::{
    PrepareItemInput, PrepareSummary, export_project_toml_artifact, prepare_dataset_artifacts,
};
use crate::project::{TrainingService, UpdateProjectRequest};
use crate::quick_tags::QuickTagGroup;
use crate::store_mutations::to_audit_config;
use crate::store_ops::{
    StoredProjectRow, fetch_asset_tags_by_category, fetch_asset_user_tag_revisions,
    fetch_project_items, fetch_project_row, prediction_to_str, preset_to_str,
};
use crate::train_builder::{BuiltTrainPlan, TrainPlanRequest, build_train_plan_artifacts};

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchProjectRequest {
    pub preset: Option<LoraPreset>,
    pub base_model: Option<String>,
    pub prediction_type: Option<PredictionType>,
    pub trigger_word: Option<String>,
    pub target_steps: Option<u32>,
    pub effective_batch: Option<u32>,
    pub general_threshold: Option<f64>,
    pub min_short_side_warn: Option<u32>,
    pub max_long_side: Option<u32>,
    pub dhash_max_distance: Option<u32>,
    pub char_quota_warn_pct: Option<f64>,
    pub extra_blacklist: Option<Vec<String>>,
    pub keep_tags: Option<Vec<String>>,
    pub network_dim: Option<u32>,
    pub network_alpha: Option<u32>,
    pub conv_dim: Option<u32>,
    pub conv_alpha: Option<u32>,
    pub unet_lr: Option<f64>,
    pub quick_tag_groups: Option<Vec<QuickTagGroup>>,
}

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
        self.build_training_plan_with_overrides(
            principal,
            project_name,
            None,
            None,
            gpu_vram_mib,
            out_config_dir,
        )
    }

    pub fn build_training_plan_with_overrides(
        &self,
        principal: &Principal,
        project_name: &str,
        preset_override: Option<LoraPreset>,
        target_steps_override: Option<u32>,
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
        let effective_preset = preset_override.unwrap_or(row.preset);
        let effective_steps = target_steps_override.unwrap_or(row.config.target_steps);
        let req = TrainPlanRequest {
            project_name: row.name.clone(),
            preset: preset_to_str(effective_preset).to_owned(),
            base_model: row.base_model.clone(),
            prediction_type: prediction_to_str(row.prediction_type).to_owned(),
            trigger_word: row.trigger_word.clone(),
            image_count,
            effective_batch: row.config.effective_batch,
            target_steps: effective_steps,
            max_train_steps_override: target_steps_override,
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

    pub fn patch_project_config(
        &self,
        principal: &Principal,
        project_name: &str,
        patch: &PatchProjectRequest,
    ) -> Result<LoraProjectDetail, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may patch LoRA project configuration".to_owned(),
            )));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let existing = self
            .store()
            .with_read(|conn| fetch_project_row(conn, clean_proj))?
            .ok_or_else(|| TrainingError::NotFound(clean_proj.to_owned()))?;
        let mut cfg = existing.config.clone();
        if let Some(v) = patch.target_steps {
            cfg.target_steps = v;
        }
        if let Some(v) = patch.effective_batch {
            cfg.effective_batch = v;
        }
        if let Some(v) = patch.general_threshold {
            cfg.general_threshold = v;
        }
        if let Some(v) = patch.min_short_side_warn {
            cfg.min_short_side_warn = v;
        }
        if let Some(v) = patch.max_long_side {
            cfg.max_long_side = v;
        }
        if let Some(v) = patch.dhash_max_distance {
            cfg.dhash_max_distance = v;
        }
        if let Some(v) = patch.char_quota_warn_pct {
            cfg.char_quota_warn_pct = v;
        }
        if let Some(v) = &patch.extra_blacklist {
            cfg.extra_blacklist.clone_from(v);
        }
        if let Some(v) = &patch.keep_tags {
            cfg.keep_tags.clone_from(v);
        }
        if let Some(v) = patch.network_dim {
            cfg.network_dim = Some(v);
        }
        if let Some(v) = patch.network_alpha {
            cfg.network_alpha = Some(v);
        }
        if let Some(v) = patch.conv_dim {
            cfg.conv_dim = Some(v);
        }
        if let Some(v) = patch.conv_alpha {
            cfg.conv_alpha = Some(v);
        }
        if let Some(v) = patch.unet_lr {
            cfg.unet_lr = Some(v);
        }
        if let Some(v) = &patch.quick_tag_groups {
            cfg.quick_tag_groups = Some(v.clone());
        }

        let _ = self.update_project_config(
            principal,
            clean_proj,
            &UpdateProjectRequest {
                preset: patch.preset.unwrap_or(existing.preset),
                base_model: patch.base_model.clone().unwrap_or(existing.base_model),
                prediction_type: patch.prediction_type.unwrap_or(existing.prediction_type),
                trigger_word: patch.trigger_word.clone().unwrap_or(existing.trigger_word),
                config: cfg,
            },
        )?;
        self.get_project_detail(principal, clean_proj, false)
    }

    pub fn delete_items(
        &self,
        principal: &Principal,
        project_name: &str,
        sha256s: &[String],
    ) -> Result<(usize, usize), TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may remove LoRA project items".to_owned(),
            )));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let mut valid_shas = Vec::with_capacity(sha256s.len());
        for raw in sha256s {
            valid_shas.push(validate_sha256(raw.trim())?.to_owned());
        }
        self.store().with_write(|tx| {
            if fetch_project_row(tx, clean_proj)?.is_none() {
                return Err(TrainingError::NotFound(clean_proj.to_owned()));
            }
            let mut deleted = 0_usize;
            for sha in &valid_shas {
                deleted += tx
                    .execute(
                        "DELETE FROM lora_project_items WHERE project_name = ?1 AND sha256 = ?2",
                        params![clean_proj, sha],
                    )
                    .map_err(StoreError::from)?;
            }
            let remaining: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM lora_project_items WHERE project_name = ?1",
                    params![clean_proj],
                    |r| r.get(0),
                )
                .map_err(StoreError::from)?;
            Ok((deleted, usize::try_from(remaining.max(0)).unwrap_or(0)))
        })
    }

    pub fn batch_update_user_tags(
        &self,
        principal: &Principal,
        project_name: &str,
        sha256s: &[String],
        add_tags: &[String],
        remove_tags: &[String],
    ) -> Result<usize, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may batch edit LoRA tags".to_owned(),
            )));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let existing_items: Vec<String> = self.store().with_read(|conn| {
            if fetch_project_row(conn, clean_proj)?.is_none() {
                return Err(TrainingError::NotFound(clean_proj.to_owned()));
            }
            Ok(fetch_project_items(conn, clean_proj)?
                .into_iter()
                .map(|item| item.sha256)
                .collect())
        })?;
        let mut updated = 0_usize;
        for raw in sha256s {
            let sha = validate_sha256(raw.trim())?;
            if !existing_items.iter().any(|item| item == sha) {
                continue;
            }
            for tag in add_tags {
                let clean = tag.trim();
                if !clean.is_empty() {
                    let _ = self
                        .assets()
                        .set_user_tag(sha, clean, AssetUserTagState::Added)?;
                }
            }
            for tag in remove_tags {
                let clean = tag.trim();
                if !clean.is_empty() {
                    let _ = self
                        .assets()
                        .set_user_tag(sha, clean, AssetUserTagState::Removed)?;
                }
            }
            updated += 1;
        }
        Ok(updated)
    }

    pub fn save_calibration_override(
        &self,
        principal: &Principal,
        project_name: &str,
        profile: &ColorCalibrationProfile,
    ) -> Result<ColorCalibrationProfile, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may save calibration overrides".to_owned(),
            )));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let key = format!("lora_calibration:{clean_proj}");
        let encoded = serde_json::to_string(profile)?;
        let now_str = Utc::now().to_rfc3339();
        self.store().with_write(|tx| {
            if fetch_project_row(tx, clean_proj)?.is_none() {
                return Err(TrainingError::NotFound(clean_proj.to_owned()));
            }
            tx.execute(
                "INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
                params![&key, &encoded, &now_str],
            )
            .map_err(StoreError::from)?;
            Ok::<_, TrainingError>(())
        })?;
        Ok(profile.clone())
    }

    pub fn load_calibration_override(
        &self,
        principal: &Principal,
        project_name: &str,
    ) -> Result<Option<ColorCalibrationProfile>, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let key = format!("lora_calibration:{clean_proj}");
        let raw: Option<String> = self.store().with_read(|conn| {
            conn.query_row(
                "SELECT value_json FROM runtime_state WHERE key = ?1",
                params![&key],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::from)
        })?;
        match raw {
            Some(json) => Ok(Some(serde_json::from_str(&json)?)),
            None => Ok(None),
        }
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

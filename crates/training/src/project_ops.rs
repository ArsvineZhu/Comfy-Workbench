use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::PathBuf;

use chrono::Utc;
use workbench_assets::metadata;
use workbench_auth::{AuthError, AuthService, CreateProposalRequest};
use workbench_contracts::{
    AccessLevel, AgentProposal, AgentProposalPatch, AgentProposalStatus, AssetUserTagState,
    ColorCalibrationWorkspace, DatasetAuditReport, LoraConfigPatch, LoraPreset, LoraProjectDetail,
    NullablePatch, Principal, ResourceKind, TrainingPlanConfig,
};
use workbench_platform::files::{validate_safe_slug, validate_sha256};
use workbench_platform::store::{StoreError, params, runtime_state};

use crate::audit::{
    AuditConfig, AuditInputItem, build_effective_caption_tags, format_item_rel_path,
    run_dataset_audit,
};
use crate::calibration::{
    ImageColorFeatures, StoredCalibrationState, build_calibration_workspace,
    extract_features_parallel, publish_color_profile_json,
};
use crate::error::TrainingError;
use crate::prepare::{
    PrepareItemInput, PrepareSummary, export_project_toml_artifact, prepare_dataset_artifacts,
};
use crate::project::TrainingService;
use crate::quick_tags::normalize_lora_tag;
use crate::store_ops::{
    ProjectWriteRow, StoredProjectRow, categorize_asset_tags, fetch_project_items,
    fetch_project_row, prediction_to_str, preset_to_str, split_user_tag_revisions, to_audit_config,
    update_item_caption_row, update_project_row, validate_project_config,
};
use crate::train_builder::{BuiltTrainPlan, TrainPlanRequest, build_train_plan_artifacts};

pub type PatchProjectRequest = LoraConfigPatch;

impl TrainingService {
    pub(crate) fn load_prepare_inputs(
        &self,
        project_name: &str,
    ) -> Result<(StoredProjectRow, Vec<PrepareItemInput>), TrainingError> {
        self.store().with_read(|conn| {
            let row = fetch_project_row(conn, project_name)?
                .ok_or_else(|| TrainingError::NotFound(project_name.to_owned()))?;
            let items = fetch_project_items(conn, project_name)?;
            let shas: Vec<String> = items.iter().map(|i| i.sha256.clone()).collect();
            let tags_map = metadata::fetch_asset_tags_batch(conn, &shas)?;
            let user_tags_map = metadata::fetch_user_tags_batch(conn, &shas)?;

            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let cats = tags_map
                    .get(&item.sha256)
                    .map_or_else(Default::default, |t| categorize_asset_tags(t));
                let (user_added, user_removed) = user_tags_map
                    .get(&item.sha256)
                    .map_or_else(Default::default, |u| split_user_tag_revisions(u));
                let disk_path = self.assets().blob_disk_path(&item.sha256)?;
                let short_sha = &item.sha256[..12.min(item.sha256.len())];
                out.push(PrepareItemInput {
                    audit: AuditInputItem {
                        sha256: item.sha256.clone(),
                        group_folder: item.group_folder.clone(),
                        excluded: item.excluded,
                        disk_path,
                        caption_override: item.caption_override,
                        raw_general_tags: cats.general,
                        raw_character_tags: cats.character,
                        raw_style_tags: cats.style,
                        raw_rating_tags: cats.rating,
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
    ) -> Result<DatasetAuditReport, TrainingError> {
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
        if principal.is_owner() {
            let key = format!("lora_audit:{clean_proj}");
            let _ = self.store().with_write(|tx| {
                Ok::<_, TrainingError>(runtime_state::set_json(tx, &key, &report)?)
            });
        }
        Ok(report)
    }

    pub fn prepare_project(
        &self,
        principal: &Principal,
        project_name: &str,
        staging_root: &std::path::Path,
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
        out_config_dir: &std::path::Path,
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
        out_config_dir: &std::path::Path,
    ) -> Result<(TrainingPlanConfig, BuiltTrainPlan), TrainingError> {
        self.build_training_plan_for_remote(
            principal,
            project_name,
            preset_override,
            target_steps_override,
            gpu_vram_mib,
            None,
            None,
            out_config_dir,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build_training_plan_for_remote(
        &self,
        principal: &Principal,
        project_name: &str,
        preset_override: Option<LoraPreset>,
        target_steps_override: Option<u32>,
        gpu_vram_mib: Option<u32>,
        base_model_path: Option<String>,
        runtime_dataset_config_path: Option<String>,
        out_config_dir: &std::path::Path,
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
            base_model_path,
            runtime_dataset_config_path,
            runtime_subset_dir: format!("/content/lora_work/{}/dataset/1_subject", row.name),
            runtime_output_dir: format!("/content/lora_work/{}/output/checkpoints", row.name),
            runtime_logging_dir: format!("/content/lora_work/{}/output/logs", row.name),
            out_config_dir: out_config_dir.to_path_buf(),
        };
        let built = build_train_plan_artifacts(&req)?;
        let plan_cfg = built.to_plan_config(&req);
        if principal.is_owner() {
            let key = format!("lora_plan:{clean_proj}");
            let _ = self.store().with_write(|tx| {
                Ok::<_, TrainingError>(runtime_state::set_json(tx, &key, &plan_cfg)?)
            });
        }
        Ok((plan_cfg, built))
    }

    /// Atomically reads, merges, validates, and persists a `LoraConfigPatch` inside ONE write tx.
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
        let now_str = Utc::now().to_rfc3339();

        self.store().with_write(|tx| {
            let existing = fetch_project_row(tx, clean_proj)?
                .ok_or_else(|| TrainingError::NotFound(clean_proj.to_owned()))?;
            let mut cfg = existing.config.clone();
            macro_rules! patch_set {
                ($($field:ident),+ $(,)?) => { $(if let Some(v) = patch.$field { cfg.$field = v; })+ };
            }
            macro_rules! patch_some {
                ($($field:ident),+ $(,)?) => { $(if let Some(v) = patch.$field { cfg.$field = Some(v); })+ };
            }
            patch_set!(target_steps, effective_batch, general_threshold, min_short_side_warn, max_long_side, dhash_max_distance, char_quota_warn_pct);
            patch_some!(network_dim, network_alpha, conv_dim, conv_alpha, unet_lr);
            if let Some(v) = &patch.extra_blacklist { cfg.extra_blacklist.clone_from(v); }
            if let Some(v) = &patch.keep_tags { cfg.keep_tags.clone_from(v); }
            match &patch.quick_tag_groups {
                NullablePatch::Keep => {}
                NullablePatch::Clear => cfg.quick_tag_groups = None,
                NullablePatch::Set(v) => cfg.quick_tag_groups = Some(v.clone()),
            }
            validate_project_config(&cfg)?;
            let next_base = patch.base_model.clone().unwrap_or(existing.base_model);
            if next_base.trim().is_empty() {
                return Err(TrainingError::InvalidInput(
                    "baseModel must be non-empty".to_owned(),
                ));
            }
            let next_trigger = patch.trigger_word.clone().unwrap_or(existing.trigger_word);
            let cfg_json = serde_json::to_string(&cfg)?;
            update_project_row(
                tx,
                &ProjectWriteRow {
                    name: clean_proj,
                    preset: preset_to_str(patch.preset.unwrap_or(existing.preset)),
                    base_model: next_base.trim(),
                    prediction_type: prediction_to_str(
                        patch.prediction_type.unwrap_or(existing.prediction_type),
                    ),
                    trigger_word: next_trigger.trim(),
                    cfg_json: &cfg_json,
                    now_str: &now_str,
                },
            )
        })?;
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

    /// Atomically applies user tag additions/removals across all target items in ONE write tx.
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
        let mut clean_shas = Vec::with_capacity(sha256s.len());
        for raw in sha256s {
            clean_shas.push(validate_sha256(raw.trim())?.to_owned());
        }
        let clean_add: Vec<&str> = add_tags
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect();
        let clean_remove: Vec<&str> = remove_tags
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect();
        let now_str = Utc::now().to_rfc3339();

        self.store().with_write(|tx| {
            if fetch_project_row(tx, clean_proj)?.is_none() {
                return Err(TrainingError::NotFound(clean_proj.to_owned()));
            }
            let mut stmt = tx
                .prepare("SELECT sha256 FROM lora_project_items WHERE project_name = ?1")
                .map_err(StoreError::from)?;
            let existing: HashSet<String> = stmt
                .query_map(params![clean_proj], |r| r.get::<_, String>(0))
                .map_err(StoreError::from)?
                .collect::<Result<HashSet<_>, _>>()
                .map_err(StoreError::from)?;

            let mut updated = 0_usize;
            for sha in &clean_shas {
                if !existing.contains(sha) {
                    continue;
                }
                for tag in &clean_add {
                    metadata::upsert_user_tag_tx(tx, sha, tag, AssetUserTagState::Added, &now_str)?;
                }
                for tag in &clean_remove {
                    metadata::upsert_user_tag_tx(
                        tx,
                        sha,
                        tag,
                        AssetUserTagState::Removed,
                        &now_str,
                    )?;
                }
                updated += 1;
            }
            Ok(updated)
        })
    }

    /// Stage a caption edit proposal for Owner review (`AgentProposal`).
    pub fn propose_caption_edit(
        &self,
        principal: &Principal,
        project_name: &str,
        sha256: &str,
        caption_override: &str,
        summary: &str,
    ) -> Result<AgentProposal, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let sha = validate_sha256(sha256.trim())?;
        let patch = AgentProposalPatch::SetCaptionOverride {
            project_name: clean_proj.to_owned(),
            sha256: sha.to_owned(),
            caption_override: caption_override.to_owned(),
        };
        Ok(self.auth().create_proposal(
            principal,
            CreateProposalRequest {
                resource_kind: ResourceKind::LoraProject,
                resource_id: clean_proj.to_owned(),
                summary: summary.to_owned(),
                patch,
            },
        )?)
    }

    /// Atomically validate, apply a pending `SetCaptionOverride` proposal, and mark it `Applied`
    /// in a single SQLite write transaction (Owner-only).
    pub fn apply_caption_proposal(
        &self,
        principal: &Principal,
        proposal_id: &str,
    ) -> Result<AgentProposal, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may apply caption proposals".to_owned(),
            )));
        }
        let now_str = Utc::now().to_rfc3339();
        self.store().with_write(|tx| {
            let resolved =
                AuthService::resolve_proposal_tx(tx, proposal_id, AgentProposalStatus::Applied)?;
            let AgentProposalPatch::SetCaptionOverride {
                project_name,
                sha256,
                caption_override,
            } = &resolved.patch
            else {
                return Err(TrainingError::InvalidInput(
                    "proposal patch is not setCaptionOverride".to_owned(),
                ));
            };
            if resolved.resource_kind != ResourceKind::LoraProject
                || resolved.resource_id != *project_name
            {
                return Err(TrainingError::InvalidInput(format!(
                    "caption proposal bound to {:?} '{}' cannot target LoRA project '{}'",
                    resolved.resource_kind, resolved.resource_id, project_name
                )));
            }
            update_item_caption_row(tx, project_name, sha256, caption_override, &now_str)?;
            Ok(resolved)
        })
    }
}

fn build_tags_by_rel(
    inputs: &[crate::prepare::PrepareItemInput],
    cfg: &crate::audit::AuditConfig,
) -> BTreeMap<String, BTreeSet<String>> {
    let empty_blacklist = BTreeSet::new();
    let thresh = cfg.general_threshold.min(0.20);
    let mut tags_by_rel = BTreeMap::new();
    for item in inputs {
        if item.audit.excluded {
            continue;
        }
        let rel = format_item_rel_path(&item.audit.group_folder, &item.audit.sha256);
        let mut set = BTreeSet::new();
        for (tag, score) in &item.audit.raw_general_tags {
            if *score >= thresh {
                let norm = normalize_lora_tag(tag);
                if !norm.is_empty() {
                    set.insert(norm);
                }
            }
        }
        for tag in build_effective_caption_tags(&item.audit, cfg, &empty_blacklist) {
            set.insert(tag);
        }
        tags_by_rel.insert(rel, set);
    }
    tags_by_rel
}

impl TrainingService {
    pub fn load_calibration_workspace(
        &self,
        principal: &Principal,
        project_name: &str,
    ) -> Result<Option<ColorCalibrationWorkspace>, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let key = format!("lora_calibration:{clean_proj}");
        let stored: Option<StoredCalibrationState> = self
            .store()
            .with_read(|conn| runtime_state::get_json(conn, &key))?;
        Ok(stored.map(|s| s.workspace))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn calibrate_project(
        &self,
        principal: &Principal,
        project_name: &str,
        profile_name: Option<&str>,
        strategy: Option<&str>,
        cluster_count: Option<u32>,
        force: bool,
        reset_overrides: bool,
        export_dirs: &[PathBuf],
    ) -> Result<ColorCalibrationWorkspace, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let (row, inputs) = self.load_prepare_inputs(clean_proj)?;
        let active: Vec<_> = inputs.into_iter().filter(|i| !i.audit.excluded).collect();
        if active.is_empty() {
            return Err(TrainingError::InvalidInput(
                "at least one active image is required for CIELAB calibration".to_owned(),
            ));
        }

        let key = format!("lora_calibration:{clean_proj}");
        let prev_state: Option<StoredCalibrationState> = self
            .store()
            .with_read(|conn| runtime_state::get_json(conn, &key))?;
        let prev_cache: BTreeMap<String, ImageColorFeatures> = prev_state
            .as_ref()
            .map(|s| s.features_by_rel.clone())
            .unwrap_or_default();
        let overrides: BTreeMap<String, String> = if reset_overrides {
            BTreeMap::new()
        } else {
            prev_state
                .as_ref()
                .map(|s| s.overrides.clone())
                .unwrap_or_default()
        };

        let entries: Vec<(String, String, PathBuf)> = active
            .iter()
            .map(|item| {
                let rel = format_item_rel_path(&item.audit.group_folder, &item.audit.sha256);
                (rel, item.audit.sha256.clone(), item.audit.disk_path.clone())
            })
            .collect();
        let (features, next_cache) = extract_features_parallel(&entries, &prev_cache, force);
        let cfg = to_audit_config(&row);
        let tags_by_rel = build_tags_by_rel(&active, &cfg);

        let eff_strategy = strategy.unwrap_or("semantic");
        let eff_k = cluster_count.unwrap_or(3).clamp(2, 4);
        let eff_name = profile_name.unwrap_or(clean_proj);
        let mut workspace = build_calibration_workspace(
            eff_name,
            &features,
            &tags_by_rel,
            eff_strategy,
            eff_k,
            &overrides,
        )?;
        workspace.published_paths = publish_color_profile_json(&workspace.profile, export_dirs)?;

        if principal.is_owner() {
            let state = StoredCalibrationState {
                workspace: workspace.clone(),
                features_by_rel: next_cache,
                overrides,
                tags_by_rel,
            };
            self.store().with_write(|tx| {
                if fetch_project_row(tx, clean_proj)?.is_none() {
                    return Err(TrainingError::NotFound(clean_proj.to_owned()));
                }
                runtime_state::set_json(tx, &key, &state)?;
                Ok(())
            })?;
        }
        Ok(workspace)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn override_calibration_item(
        &self,
        principal: &Principal,
        project_name: &str,
        rel_path: &str,
        regime: Option<&str>,
        strategy: Option<&str>,
        cluster_count: Option<u32>,
        export_dirs: &[PathBuf],
    ) -> Result<ColorCalibrationWorkspace, TrainingError> {
        let clean_rel = rel_path.trim();
        if clean_rel.is_empty() {
            return Err(TrainingError::InvalidInput(
                "relPath must be non-empty".to_owned(),
            ));
        }
        let mut overrides = BTreeMap::new();
        overrides.insert(
            clean_rel.to_owned(),
            regime
                .map(str::trim)
                .filter(|r| !r.is_empty())
                .map(ToOwned::to_owned),
        );
        self.override_calibration_batch(
            principal,
            project_name,
            &overrides,
            strategy,
            cluster_count,
            export_dirs,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn override_calibration_batch(
        &self,
        principal: &Principal,
        project_name: &str,
        overrides: &BTreeMap<String, Option<String>>,
        strategy: Option<&str>,
        cluster_count: Option<u32>,
        export_dirs: &[PathBuf],
    ) -> Result<ColorCalibrationWorkspace, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may save calibration overrides".to_owned(),
            )));
        }
        if overrides.is_empty() {
            return Err(TrainingError::InvalidInput(
                "at least one calibration override target is required".to_owned(),
            ));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let key = format!("lora_calibration:{clean_proj}");
        let mut stored = if let Some(s) = self
            .store()
            .with_read(|conn| runtime_state::get_json::<StoredCalibrationState>(conn, &key))?
        {
            s
        } else {
            let _ = self.calibrate_project(
                principal,
                clean_proj,
                None,
                strategy,
                cluster_count,
                false,
                false,
                export_dirs,
            )?;
            self.store()
                .with_read(|conn| runtime_state::get_json::<StoredCalibrationState>(conn, &key))?
                .ok_or_else(|| TrainingError::NotFound(clean_proj.to_owned()))?
        };

        for (target_key, regime_opt) in overrides {
            let trimmed = target_key.trim();
            if trimmed.is_empty() {
                continue;
            }
            let resolved_rel = if stored.features_by_rel.contains_key(trimmed) {
                trimmed.to_owned()
            } else if let Some(found) = stored
                .workspace
                .items
                .iter()
                .find(|it| it.sha256.eq_ignore_ascii_case(trimmed))
            {
                found.rel_path.clone()
            } else {
                trimmed.to_owned()
            };
            match regime_opt
                .as_deref()
                .map(str::trim)
                .filter(|r| !r.is_empty())
            {
                Some(next_regime) => {
                    stored
                        .overrides
                        .insert(resolved_rel, next_regime.to_owned());
                }
                None => {
                    stored.overrides.remove(&resolved_rel);
                }
            }
        }

        let ordered_features: Vec<ImageColorFeatures> = stored
            .workspace
            .items
            .iter()
            .filter_map(|it| stored.features_by_rel.get(&it.rel_path).cloned())
            .collect();
        let eff_strategy = strategy.unwrap_or(&stored.workspace.profile.strategy);
        let eff_k = cluster_count
            .unwrap_or(stored.workspace.profile.cluster_count)
            .clamp(2, 4);
        let mut workspace = build_calibration_workspace(
            &stored.workspace.profile.name,
            &ordered_features,
            &stored.tags_by_rel,
            eff_strategy,
            eff_k,
            &stored.overrides,
        )?;
        workspace.published_paths = publish_color_profile_json(&workspace.profile, export_dirs)?;
        stored.workspace = workspace.clone();

        self.store().with_write(|tx| {
            if fetch_project_row(tx, clean_proj)?.is_none() {
                return Err(TrainingError::NotFound(clean_proj.to_owned()));
            }
            runtime_state::set_json(tx, &key, &stored)?;
            Ok(())
        })?;
        Ok(workspace)
    }
}

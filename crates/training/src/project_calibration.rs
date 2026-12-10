use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use workbench_auth::AuthError;
use workbench_contracts::{AccessLevel, ColorCalibrationWorkspace, Principal, ResourceKind};
use workbench_platform::files::validate_safe_slug;

use workbench_platform::store::runtime_state;

use crate::audit::build_effective_caption_tags;
use crate::audit_image::format_item_rel_path;
use crate::calibration::{
    ImageColorFeatures, StoredCalibrationState, build_calibration_workspace,
    extract_features_parallel, publish_color_profile_json,
};
use crate::error::TrainingError;
use crate::project::TrainingService;
use crate::quick_tags::normalize_lora_tag;
use crate::store_ops::{fetch_project_row, to_audit_config};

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

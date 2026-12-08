use chrono::Utc;
use serde_json::json;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, CreateProposalRequest};
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposal, AgentProposalStatus, LoraPreset,
    LoraProjectDetail, LoraProjectItemDto, LoraProjectSummary, MediaPolicy, PredictionType,
    Principal, ResourceKind, WatermarkRegionRect,
};
use workbench_platform::files::{validate_safe_slug, validate_sha256};
use workbench_platform::store::{StoreError, StudioStore, params};

use crate::audit::{AuditConfig, AuditInputItem, build_effective_caption_tags};
use crate::error::TrainingError;
use crate::prepare::validate_mask_rect;
use crate::quick_tags::{build_effective_blacklist, validate_quick_tag_groups};
use crate::store_ops::{
    LoraProjectConfig, StoredProjectRow, fetch_asset_is_nsfw, fetch_asset_tags_by_category,
    fetch_asset_user_tag_revisions, fetch_project_items, fetch_project_row, fetch_project_summary,
    prediction_to_str, preset_to_str,
};

#[derive(Debug, Clone)]
pub struct CreateProjectRequest {
    pub name: String,
    pub preset: LoraPreset,
    pub base_model: String,
    pub prediction_type: PredictionType,
    pub trigger_word: String,
    pub config: LoraProjectConfig,
}

#[derive(Debug, Clone)]
pub struct UpdateProjectRequest {
    pub preset: LoraPreset,
    pub base_model: String,
    pub prediction_type: PredictionType,
    pub trigger_word: String,
    pub config: LoraProjectConfig,
}

#[derive(Debug, Clone)]
pub struct UpsertItemRequest {
    pub sha256: String,
    pub group_folder: String,
    pub caption_override: Option<String>,
    pub excluded: bool,
    pub mask_rects: Vec<WatermarkRegionRect>,
}

#[derive(Clone)]
pub struct TrainingService {
    store: StudioStore,
    auth: AuthService,
    assets: AssetService,
}

fn validate_project_config(cfg: &LoraProjectConfig) -> Result<(), TrainingError> {
    if !(50..=50_000).contains(&cfg.target_steps) {
        return Err(TrainingError::InvalidInput(
            "targetSteps must be between 50 and 50000".to_owned(),
        ));
    }
    if !(0.05..=0.95).contains(&cfg.general_threshold) {
        return Err(TrainingError::InvalidInput(
            "generalThreshold must be between 0.05 and 0.95".to_owned(),
        ));
    }
    if let Some(groups) = &cfg.quick_tag_groups {
        let _ = validate_quick_tag_groups(groups)?;
    }
    Ok(())
}

pub(crate) fn to_audit_config(row: &StoredProjectRow) -> AuditConfig {
    AuditConfig {
        project_name: row.name.clone(),
        trigger_word: row.trigger_word.clone(),
        general_threshold: row.config.general_threshold,
        extra_blacklist: row.config.extra_blacklist.clone(),
        keep_tags: row.config.keep_tags.clone(),
        min_short_side_warn: row.config.min_short_side_warn,
        max_long_side: row.config.max_long_side,
        dhash_max_distance: row.config.dhash_max_distance,
        char_quota_warn_pct: row.config.char_quota_warn_pct,
    }
}

impl TrainingService {
    #[must_use]
    pub fn new(store: StudioStore, auth: AuthService, assets: AssetService) -> Self {
        Self {
            store,
            auth,
            assets,
        }
    }

    pub(crate) fn store(&self) -> &StudioStore {
        &self.store
    }

    pub(crate) fn auth(&self) -> &AuthService {
        &self.auth
    }

    pub(crate) fn assets(&self) -> &AssetService {
        &self.assets
    }

    pub fn list_projects(
        &self,
        principal: &Principal,
    ) -> Result<Vec<LoraProjectSummary>, TrainingError> {
        if !principal.is_owner()
            && !principal.has_capability(AgentCapability::LoraRead)
            && !principal.has_capability(AgentCapability::LoraWrite)
        {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Agent lacks LoraRead capability".to_owned(),
            )));
        }
        let allowed = self
            .auth
            .granted_resource_ids(principal, ResourceKind::LoraProject)?;

        self.store.with_read(|conn| {
            let mut stmt = conn
                .prepare("SELECT name FROM lora_projects ORDER BY updated_at DESC, name ASC")
                .map_err(StoreError::from)?;
            let names: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;

            let mut out = Vec::new();
            for name in names {
                if let Some(ref allowed_ids) = allowed
                    && !allowed_ids.contains(&name)
                {
                    continue;
                }
                if let Some(row) = fetch_project_row(conn, &name)? {
                    out.push(fetch_project_summary(conn, &row)?);
                }
            }
            Ok(out)
        })
    }

    pub fn create_project(
        &self,
        principal: &Principal,
        req: &CreateProjectRequest,
    ) -> Result<LoraProjectSummary, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may create LoRA projects".to_owned(),
            )));
        }
        let clean_name = validate_safe_slug(req.name.trim())?;
        if req.base_model.trim().is_empty() {
            return Err(TrainingError::InvalidInput(
                "baseModel must be non-empty".to_owned(),
            ));
        }
        validate_project_config(&req.config)?;
        let now_str = Utc::now().to_rfc3339();
        let cfg_json = serde_json::to_string(&req.config)?;

        self.store.with_write(|tx| {
            if fetch_project_row(tx, clean_name)?.is_some() {
                return Err(TrainingError::Conflict(format!(
                    "LoRA project '{clean_name}' already exists"
                )));
            }
            tx.execute(
                "INSERT INTO lora_projects \
                 (name, preset, base_model, prediction_type, trigger_word, config_json, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
                params![
                    clean_name,
                    preset_to_str(req.preset),
                    req.base_model.trim(),
                    prediction_to_str(req.prediction_type),
                    req.trigger_word.trim(),
                    &cfg_json,
                    &now_str,
                ],
            )
            .map_err(StoreError::from)?;
            let row = fetch_project_row(tx, clean_name)?
                .ok_or_else(|| TrainingError::NotFound(clean_name.to_owned()))?;
            fetch_project_summary(tx, &row)
        })
    }

    pub fn update_project_config(
        &self,
        principal: &Principal,
        name: &str,
        req: &UpdateProjectRequest,
    ) -> Result<LoraProjectSummary, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may modify LoRA project configuration".to_owned(),
            )));
        }
        let clean_name = validate_safe_slug(name.trim())?;
        if req.base_model.trim().is_empty() {
            return Err(TrainingError::InvalidInput(
                "baseModel must be non-empty".to_owned(),
            ));
        }
        validate_project_config(&req.config)?;
        let now_str = Utc::now().to_rfc3339();
        let cfg_json = serde_json::to_string(&req.config)?;

        self.store.with_write(|tx| {
            let updated = tx
                .execute(
                    "UPDATE lora_projects \
                     SET preset = ?1, base_model = ?2, prediction_type = ?3, trigger_word = ?4, \
                         config_json = ?5, updated_at = ?6 \
                     WHERE name = ?7",
                    params![
                        preset_to_str(req.preset),
                        req.base_model.trim(),
                        prediction_to_str(req.prediction_type),
                        req.trigger_word.trim(),
                        &cfg_json,
                        &now_str,
                        clean_name,
                    ],
                )
                .map_err(StoreError::from)?;
            if updated == 0 {
                return Err(TrainingError::NotFound(clean_name.to_owned()));
            }
            let row = fetch_project_row(tx, clean_name)?
                .ok_or_else(|| TrainingError::NotFound(clean_name.to_owned()))?;
            fetch_project_summary(tx, &row)
        })
    }

    pub fn delete_project(&self, principal: &Principal, name: &str) -> Result<(), TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may delete LoRA projects".to_owned(),
            )));
        }
        let clean_name = validate_safe_slug(name.trim())?;
        self.store.with_write(|tx| {
            tx.execute(
                "DELETE FROM lora_projects WHERE name = ?1",
                params![clean_name],
            )
            .map_err(StoreError::from)?;
            Ok(())
        })
    }

    pub fn upsert_item(
        &self,
        principal: &Principal,
        project_name: &str,
        req: &UpsertItemRequest,
    ) -> Result<(), TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may directly mutate LoRA project items; Agents must use propose_caption_edit".to_owned(),
            )));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let clean_group = validate_safe_slug(req.group_folder.trim())?;
        let sha = validate_sha256(req.sha256.trim())?;
        for rect in &req.mask_rects {
            validate_mask_rect(rect)?;
        }
        let masks_json = if req.mask_rects.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&req.mask_rects)?)
        };
        let now_str = Utc::now().to_rfc3339();

        self.store.with_write(|tx| {
            if fetch_project_row(tx, clean_proj)?.is_none() {
                return Err(TrainingError::NotFound(clean_proj.to_owned()));
            }
            tx.execute(
                "INSERT INTO lora_project_items \
                 (project_name, sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                 ON CONFLICT(project_name, sha256) DO UPDATE SET \
                   group_folder = excluded.group_folder, \
                   caption_override = excluded.caption_override, \
                   excluded = excluded.excluded, \
                   mask_rects_json = excluded.mask_rects_json, \
                   updated_at = excluded.updated_at",
                params![
                    clean_proj,
                    sha,
                    clean_group,
                    req.caption_override.as_deref(),
                    i64::from(req.excluded),
                    masks_json.as_deref(),
                    &now_str,
                ],
            )
            .map_err(StoreError::from)?;
            Ok(())
        })
    }

    pub fn get_project_detail(
        &self,
        principal: &Principal,
        project_name: &str,
        redact_images: bool,
    ) -> Result<LoraProjectDetail, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let scope = self.auth.check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let force_redact = redact_images || scope.media_policy == MediaPolicy::MetadataOnly;

        self.store.with_read(|conn| {
            let row = fetch_project_row(conn, clean_proj)?
                .ok_or_else(|| TrainingError::NotFound(clean_proj.to_owned()))?;
            let summary = fetch_project_summary(conn, &row)?;
            let audit_cfg = to_audit_config(&row);
            let blacklist =
                build_effective_blacklist(&audit_cfg.extra_blacklist, &audit_cfg.keep_tags);
            let raw_items = fetch_project_items(conn, clean_proj)?;

            let mut dtos = Vec::with_capacity(raw_items.len());
            let mut any_redacted = force_redact;
            for item in raw_items {
                let is_nsfw = fetch_asset_is_nsfw(conn, &item.sha256)?;
                let item_redacted = force_redact || !scope.can_read_image_bytes(is_nsfw);
                if item_redacted {
                    any_redacted = true;
                }
                let (raw_general, raw_char) = fetch_asset_tags_by_category(conn, &item.sha256)?;
                let (user_added, user_removed) =
                    fetch_asset_user_tag_revisions(conn, &item.sha256)?;
                let audit_in = AuditInputItem {
                    sha256: item.sha256.clone(),
                    group_folder: item.group_folder.clone(),
                    excluded: item.excluded,
                    disk_path: self.assets.blob_disk_path(&item.sha256)?,
                    caption_override: item.caption_override.clone(),
                    raw_general_tags: raw_general,
                    raw_character_tags: raw_char,
                    user_added_tags: user_added,
                    user_removed_tags: user_removed,
                };
                let effective_caption =
                    build_effective_caption_tags(&audit_in, &audit_cfg, &blacklist).join(", ");
                let (media_url, thumb_url) = if item_redacted {
                    (None, None)
                } else {
                    (
                        Some(format!("/api/assets/{}/content", item.sha256)),
                        Some(format!("/api/assets/{}/thumb", item.sha256)),
                    )
                };
                dtos.push(LoraProjectItemDto {
                    sha256: item.sha256,
                    group_folder: item.group_folder,
                    width: item.width,
                    height: item.height,
                    caption_override: item.caption_override,
                    effective_caption,
                    excluded: item.excluded,
                    mask_rects: item.mask_rects,
                    is_nsfw,
                    redacted: item_redacted,
                    media_url,
                    thumb_url,
                    updated_at: item.updated_at,
                });
            }

            Ok(LoraProjectDetail {
                summary,
                config: serde_json::to_value(&row.config)?,
                items: dtos,
                redacted: any_redacted,
            })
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
        let patch = json!({
            "op": "setCaptionOverride",
            "projectName": clean_proj,
            "sha256": sha,
            "captionOverride": caption_override,
        });
        Ok(self.auth.create_proposal(
            principal,
            CreateProposalRequest {
                resource_kind: ResourceKind::LoraProject,
                resource_id: clean_proj.to_owned(),
                summary: summary.to_owned(),
                patch,
            },
        )?)
    }

    /// Apply a pending caption edit proposal (Owner-only).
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
        let resolved = self
            .auth
            .resolve_proposal(proposal_id, AgentProposalStatus::Applied)?;
        let project_name = resolved
            .patch
            .get("projectName")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                TrainingError::InvalidInput("proposal missing projectName".to_owned())
            })?;
        let sha = resolved
            .patch
            .get("sha256")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| TrainingError::InvalidInput("proposal missing sha256".to_owned()))?;
        let caption = resolved
            .patch
            .get("captionOverride")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                TrainingError::InvalidInput("proposal missing captionOverride".to_owned())
            })?;
        let now_str = Utc::now().to_rfc3339();
        self.store.with_write(|tx| {
            tx.execute(
                "UPDATE lora_project_items SET caption_override = ?1, updated_at = ?2 \
                 WHERE project_name = ?3 AND sha256 = ?4",
                params![caption, &now_str, project_name, sha],
            )
            .map_err(StoreError::from)?;
            Ok::<_, TrainingError>(())
        })?;
        Ok(resolved)
    }
}

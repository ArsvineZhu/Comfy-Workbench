use std::time::Duration;

use chrono::Utc;
use serde_json::json;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, CreateProposalRequest, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposal, AgentProposalStatus, LoraPreset,
    LoraProjectDetail, LoraProjectItemDto, LoraProjectSummary, MediaPolicy, PredictionType,
    Principal, ResourceKind, WatermarkRegionRect,
};
use workbench_platform::files::{validate_safe_slug, validate_sha256};
use workbench_platform::store::{StoreError, StudioStore};

use crate::audit::{AuditInputItem, build_effective_caption_tags};
use crate::error::TrainingError;
use crate::prepare::validate_mask_rect;
use crate::quick_tags::build_effective_blacklist;
use crate::store_mutations::{
    delete_project_row, fetch_item_fields, insert_project_row, to_audit_config,
    update_item_caption_row, update_project_row, upsert_item_row, validate_project_config,
};
use crate::store_ops::{
    LoraProjectConfig, fetch_asset_is_nsfw, fetch_asset_tags_by_category,
    fetch_asset_user_tag_revisions, fetch_project_items, fetch_project_row, fetch_project_summary,
    prediction_to_str, preset_to_str,
};

const SIGNED_MEDIA_TTL: Duration = Duration::from_mins(15);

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

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub enum FieldPatch<T> {
    #[default]
    Keep,
    Clear,
    Set(T),
}

#[derive(Debug, Default, Clone)]
pub struct PatchItemRequest {
    pub group_folder: Option<String>,
    pub caption_override: FieldPatch<String>,
    pub excluded: Option<bool>,
    pub mask_rects: Option<Vec<WatermarkRegionRect>>,
}

#[derive(Clone)]
pub struct TrainingService {
    store: StudioStore,
    auth: AuthService,
    assets: AssetService,
    signer: MediaUrlSigner,
}

impl TrainingService {
    #[must_use]
    pub fn new(
        store: StudioStore,
        auth: AuthService,
        assets: AssetService,
        signer: MediaUrlSigner,
    ) -> Self {
        Self {
            store,
            auth,
            assets,
            signer,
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
            insert_project_row(
                tx,
                clean_name,
                preset_to_str(req.preset),
                req.base_model.trim(),
                prediction_to_str(req.prediction_type),
                req.trigger_word.trim(),
                &cfg_json,
                &now_str,
            )?;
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
            update_project_row(
                tx,
                clean_name,
                preset_to_str(req.preset),
                req.base_model.trim(),
                prediction_to_str(req.prediction_type),
                req.trigger_word.trim(),
                &cfg_json,
                &now_str,
            )?;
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
        self.store
            .with_write(|tx| delete_project_row(tx, clean_name))
    }

    pub fn upsert_item(
        &self,
        principal: &Principal,
        project_name: &str,
        req: &UpsertItemRequest,
    ) -> Result<(), TrainingError> {
        self.patch_item(
            principal,
            project_name,
            &req.sha256,
            &PatchItemRequest {
                group_folder: Some(req.group_folder.clone()),
                caption_override: req
                    .caption_override
                    .clone()
                    .map_or(FieldPatch::Clear, FieldPatch::Set),
                excluded: Some(req.excluded),
                mask_rects: Some(req.mask_rects.clone()),
            },
        )
    }

    pub fn patch_item(
        &self,
        principal: &Principal,
        project_name: &str,
        sha256: &str,
        req: &PatchItemRequest,
    ) -> Result<(), TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may directly mutate LoRA project items; Agents must use propose_caption_edit".to_owned(),
            )));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let sha = validate_sha256(sha256.trim())?;
        let clean_group = req
            .group_folder
            .as_deref()
            .map(|g| validate_safe_slug(g.trim()))
            .transpose()?
            .map(str::to_owned);
        if let Some(rects) = &req.mask_rects {
            for rect in rects {
                validate_mask_rect(rect)?;
            }
        }
        let next_masks_json = req
            .mask_rects
            .as_ref()
            .map(|rects| {
                if rects.is_empty() {
                    Ok(None)
                } else {
                    serde_json::to_string(rects).map(Some)
                }
            })
            .transpose()?;
        let now_str = Utc::now().to_rfc3339();

        self.store.with_write(|tx| {
            let existing = fetch_item_fields(tx, clean_proj, sha)?;
            let group_folder = clean_group
                .or_else(|| existing.as_ref().map(|e| e.group_folder.clone()))
                .unwrap_or_else(|| "default".to_owned());
            let caption_override = match &req.caption_override {
                FieldPatch::Keep => existing.as_ref().and_then(|e| e.caption_override.clone()),
                FieldPatch::Clear => None,
                FieldPatch::Set(val) => Some(val.clone()),
            };
            let excluded = req
                .excluded
                .unwrap_or_else(|| existing.as_ref().is_some_and(|e| e.excluded));
            let masks_json = match &next_masks_json {
                Some(opt) => opt.clone(),
                None => existing.as_ref().and_then(|e| e.mask_rects_json.clone()),
            };
            upsert_item_row(
                tx,
                clean_proj,
                sha,
                &group_folder,
                caption_override.as_deref(),
                excluded,
                masks_json.as_deref(),
                &now_str,
            )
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
                    let clean = item.sha256.to_ascii_lowercase();
                    (
                        Some(self.signer.sign_media_path(
                            &format!("/api/media/blob/{clean}"),
                            &clean,
                            scope.media_policy,
                            SIGNED_MEDIA_TTL,
                        )?),
                        Some(self.signer.sign_media_path(
                            &format!("/api/media/thumb/{clean}"),
                            &clean,
                            scope.media_policy,
                            SIGNED_MEDIA_TTL,
                        )?),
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
        self.store
            .with_write(|tx| update_item_caption_row(tx, project_name, sha, caption, &now_str))?;
        Ok(resolved)
    }
}

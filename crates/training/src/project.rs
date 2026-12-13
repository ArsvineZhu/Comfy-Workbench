use std::collections::HashSet;
use std::fs;
use std::time::Duration;

use chrono::Utc;
use workbench_assets::{AssetService, metadata};
use workbench_auth::{AuthError, AuthService, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, BatchUpsertLoraItemEntry, ColorCalibrationWorkspace,
    DatasetAuditReport, LoraPreset, LoraProjectDetail, LoraProjectItemDto, LoraProjectPaths,
    LoraProjectSummary, MediaPolicy, NullablePatch, PredictionType, Principal, ResourceKind,
    TrainingPlanConfig, WatermarkRegionRect,
};
use workbench_platform::files::{validate_safe_slug, validate_sha256};
use workbench_platform::store::{StoreError, StudioStore, Transaction, params, runtime_state};

use crate::audit::{
    AuditInputItem, build_auto_caption_tags, build_effective_caption_tags, infer_top_rating,
};
use crate::calibration::StoredCalibrationState;
use crate::error::TrainingError;
use crate::prepare::validate_mask_rect;
use crate::quick_tags::build_effective_blacklist;
use crate::store_ops::{
    ItemWriteRow, LoraProjectConfig, ProjectWriteRow, StoredProjectRow, categorize_asset_tags,
    count_pending_watermark_candidates, delete_project_and_state_tx, fetch_item_fields,
    fetch_project_items, fetch_project_row, fetch_project_summary, insert_project_row,
    list_project_summaries, prediction_to_str, preset_to_str, split_user_tag_revisions,
    to_audit_config, update_project_row, upsert_item_row, validate_project_config,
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

#[derive(Debug, Default, Clone)]
pub struct PatchItemRequest {
    pub group_folder: Option<String>,
    pub caption_override: NullablePatch<String>,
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

    pub(crate) fn load_project_row(
        &self,
        project_name: &str,
    ) -> Result<StoredProjectRow, TrainingError> {
        self.store
            .with_read(|conn| fetch_project_row(conn, project_name))?
            .ok_or_else(|| TrainingError::NotFound(project_name.to_owned()))
    }

    pub(crate) fn load_project_row_with_counts(
        &self,
        project_name: &str,
    ) -> Result<(StoredProjectRow, u32, u32), TrainingError> {
        self.store.with_read(|conn| {
            let row = fetch_project_row(conn, project_name)?
                .ok_or_else(|| TrainingError::NotFound(project_name.to_owned()))?;
            let summary = fetch_project_summary(conn, &row)?;
            let active = summary.item_count.saturating_sub(summary.excluded_count);
            Ok((row, summary.item_count, active))
        })
    }

    /// Lightweight query returning only active (non-excluded) item SHA-256 digests for a project.
    pub fn active_item_shas(
        &self,
        principal: &Principal,
        project_name: &str,
    ) -> Result<Vec<String>, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.auth.check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        self.store.with_read(|conn| {
            if fetch_project_row(conn, clean_proj)?.is_none() {
                return Err(TrainingError::NotFound(clean_proj.to_owned()));
            }
            let mut stmt = conn
                .prepare(
                    "SELECT sha256 FROM lora_project_items \
                     WHERE project_name = ?1 AND excluded = 0 \
                     ORDER BY group_folder ASC, sha256 ASC",
                )
                .map_err(StoreError::from)?;
            let shas = stmt
                .query_map(params![clean_proj], |r| r.get::<_, String>(0))
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;
            Ok(shas)
        })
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
        let allowed: Option<HashSet<String>> = self
            .auth
            .granted_resource_ids(principal, ResourceKind::LoraProject)?
            .map(|ids| ids.into_iter().collect());

        self.store
            .with_read(|conn| list_project_summaries(conn, allowed.as_ref()))
    }

    fn write_project_and_summary(
        &self,
        principal: &Principal,
        name: &str,
        req: &UpdateProjectRequest,
        insert: bool,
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
            let row_in = ProjectWriteRow {
                name: clean_name,
                preset: preset_to_str(req.preset),
                base_model: req.base_model.trim(),
                prediction_type: prediction_to_str(req.prediction_type),
                trigger_word: req.trigger_word.trim(),
                cfg_json: &cfg_json,
                now_str: &now_str,
            };
            if insert {
                insert_project_row(tx, &row_in)?;
            } else {
                update_project_row(tx, &row_in)?;
            }
            let row = fetch_project_row(tx, clean_name)?
                .ok_or_else(|| TrainingError::NotFound(clean_name.to_owned()))?;
            fetch_project_summary(tx, &row)
        })
    }

    pub fn create_project(
        &self,
        principal: &Principal,
        req: &CreateProjectRequest,
    ) -> Result<LoraProjectSummary, TrainingError> {
        let up = UpdateProjectRequest {
            preset: req.preset,
            base_model: req.base_model.clone(),
            prediction_type: req.prediction_type,
            trigger_word: req.trigger_word.clone(),
            config: req.config.clone(),
        };
        self.write_project_and_summary(principal, &req.name, &up, true)
    }

    pub fn update_project_config(
        &self,
        principal: &Principal,
        name: &str,
        req: &UpdateProjectRequest,
    ) -> Result<LoraProjectSummary, TrainingError> {
        self.write_project_and_summary(principal, name, req, false)
    }

    pub fn delete_project(&self, principal: &Principal, name: &str) -> Result<(), TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may delete LoRA projects".to_owned(),
            )));
        }
        let clean_name = validate_safe_slug(name.trim())?;
        self.store
            .with_write(|tx| delete_project_and_state_tx(tx, clean_name))?;
        let staging_dir = self.assets.data_dir().join("lora_staging").join(clean_name);
        if staging_dir.is_dir() {
            let _ = fs::remove_dir_all(staging_dir);
        }
        Ok(())
    }

    #[allow(clippy::too_many_lines)]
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

            let shas: Vec<String> = raw_items.iter().map(|i| i.sha256.clone()).collect();
            let nsfw_map = metadata::fetch_nsfw_verdicts_batch(conn, &shas)?;
            let tags_map = metadata::fetch_asset_tags_batch(conn, &shas)?;
            let user_tags_map = metadata::fetch_user_tags_batch(conn, &shas)?;
            let candidates_map = metadata::fetch_watermark_candidates_batch(conn, &shas)?;

            let mut dtos = Vec::with_capacity(raw_items.len());
            let mut any_redacted = force_redact;
            for item in raw_items {
                let is_nsfw = nsfw_map.get(&item.sha256).is_some_and(|v| v.is_nsfw);
                let item_redacted = force_redact || !scope.can_read_image_bytes(is_nsfw);
                if item_redacted {
                    any_redacted = true;
                }
                let cats = tags_map
                    .get(&item.sha256)
                    .map_or_else(Default::default, |t| categorize_asset_tags(t));
                let (user_added, user_removed) = user_tags_map
                    .get(&item.sha256)
                    .map_or_else(Default::default, |u| split_user_tag_revisions(u));
                let watermark_candidates = candidates_map.get(&item.sha256).map_or(0, |cands| {
                    count_pending_watermark_candidates(cands, &item.mask_rects)
                });
                let rating = infer_top_rating(&cats.rating);
                let auto_tags = build_auto_caption_tags(&cats.general, &audit_cfg, &blacklist);
                let audit_in = AuditInputItem {
                    sha256: item.sha256.clone(),
                    group_folder: item.group_folder.clone(),
                    excluded: item.excluded,
                    disk_path: self.assets.blob_disk_path(&item.sha256)?,
                    caption_override: item.caption_override.clone(),
                    raw_general_tags: cats.general,
                    raw_character_tags: cats.character,
                    raw_style_tags: cats.style,
                    raw_rating_tags: cats.rating,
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
                    auto_tags,
                    rating,
                    watermark_candidates,
                    excluded: item.excluded,
                    mask_rects: item.mask_rects,
                    is_nsfw,
                    redacted: item_redacted,
                    media_url,
                    thumb_url,
                    updated_at: item.updated_at,
                });
            }

            let audit_data: Option<DatasetAuditReport> =
                runtime_state::get_json(conn, &format!("lora_audit:{clean_proj}"))?;
            let plan_summary: Option<TrainingPlanConfig> =
                runtime_state::get_json(conn, &format!("lora_plan:{clean_proj}"))?;
            let calibration: Option<ColorCalibrationWorkspace> =
                runtime_state::get_json::<StoredCalibrationState>(
                    conn,
                    &format!("lora_calibration:{clean_proj}"),
                )
                .ok()
                .flatten()
                .map(|s| s.workspace);

            let paths = if principal.is_owner() {
                let root = self.assets.data_dir().join("lora_staging").join(clean_proj);
                let existing = |path: std::path::PathBuf| {
                    path.is_dir().then(|| path.to_string_lossy().into_owned())
                };
                LoraProjectPaths {
                    staging_dir: existing(root.clone()),
                    dataset_dir: existing(root.join("02_dataset")),
                    reports_dir: existing(root.join("03_reports")),
                }
            } else {
                LoraProjectPaths::default()
            };

            Ok(LoraProjectDetail {
                summary,
                config: row.config,
                paths,
                items: dtos,
                redacted: any_redacted,
                audit_data,
                plan_summary,
                calibration,
            })
        })
    }
}

struct ValidatedPatchItem {
    sha256: String,
    group_folder: Option<String>,
    caption_override: NullablePatch<String>,
    excluded: Option<bool>,
    masks_json: NullablePatch<String>,
}

fn validate_patch_item_input(
    sha256: &str,
    req: &PatchItemRequest,
) -> Result<ValidatedPatchItem, TrainingError> {
    let sha = validate_sha256(sha256.trim())?.to_owned();
    let group_folder = req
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
    let masks_json = match req.mask_rects.as_ref() {
        None => NullablePatch::Keep,
        Some(rects) if rects.is_empty() => NullablePatch::Clear,
        Some(rects) => NullablePatch::Set(serde_json::to_string(rects)?),
    };
    Ok(ValidatedPatchItem {
        sha256: sha,
        group_folder,
        caption_override: req.caption_override.clone(),
        excluded: req.excluded,
        masks_json,
    })
}

fn apply_patch_item_tx(
    tx: &Transaction<'_>,
    project_name: &str,
    item: &ValidatedPatchItem,
    now_str: &str,
) -> Result<(), TrainingError> {
    let existing = fetch_item_fields(tx, project_name, &item.sha256)?;
    let group_folder = item
        .group_folder
        .clone()
        .or_else(|| existing.as_ref().map(|e| e.group_folder.clone()))
        .unwrap_or_else(|| "default".to_owned());
    let caption_override = match &item.caption_override {
        NullablePatch::Keep => existing.as_ref().and_then(|e| e.caption_override.clone()),
        NullablePatch::Clear => None,
        NullablePatch::Set(val) => Some(val.clone()),
    };
    let excluded = item
        .excluded
        .unwrap_or_else(|| existing.as_ref().is_some_and(|e| e.excluded));
    let masks_json = match &item.masks_json {
        NullablePatch::Keep => existing.as_ref().and_then(|e| e.mask_rects_json.clone()),
        NullablePatch::Clear => None,
        NullablePatch::Set(val) => Some(val.clone()),
    };
    upsert_item_row(
        tx,
        &ItemWriteRow {
            project_name,
            sha256: &item.sha256,
            group_folder: &group_folder,
            caption_override: caption_override.as_deref(),
            excluded,
            masks_json: masks_json.as_deref(),
            now_str,
        },
    )
}

impl TrainingService {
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
                    .map_or(NullablePatch::Clear, NullablePatch::Set),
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
        let validated = validate_patch_item_input(sha256, req)?;
        let now_str = Utc::now().to_rfc3339();
        self.store()
            .with_write(|tx| apply_patch_item_tx(tx, clean_proj, &validated, &now_str))
    }

    pub fn batch_upsert_items(
        &self,
        principal: &Principal,
        project_name: &str,
        items: &[BatchUpsertLoraItemEntry],
    ) -> Result<usize, TrainingError> {
        if !principal.is_owner() {
            return Err(TrainingError::Auth(AuthError::Forbidden(
                "Only Owner may directly mutate LoRA project items; Agents must use propose_caption_edit".to_owned(),
            )));
        }
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _ = self.load_project_row(clean_proj)?;
        if items.is_empty() {
            return Ok(0);
        }
        let mut prepared = Vec::with_capacity(items.len());
        for entry in items {
            let mask_rects = match &entry.mask_rects {
                NullablePatch::Keep => None,
                NullablePatch::Clear => Some(Vec::new()),
                NullablePatch::Set(rects) => Some(rects.clone()),
            };
            let req = PatchItemRequest {
                group_folder: entry.group_folder.clone(),
                caption_override: entry.caption_override.clone(),
                excluded: entry.excluded,
                mask_rects,
            };
            prepared.push(validate_patch_item_input(&entry.sha256, &req)?);
        }
        let now_str = Utc::now().to_rfc3339();
        self.store().with_write(|tx| {
            for item in &prepared {
                apply_patch_item_tx(tx, clean_proj, item, &now_str)?;
            }
            Ok(prepared.len())
        })
    }
}

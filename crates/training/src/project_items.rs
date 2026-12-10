use chrono::Utc;
use workbench_auth::AuthError;
use workbench_contracts::{BatchUpsertLoraItemEntry, NullablePatch, Principal};
use workbench_platform::files::{validate_safe_slug, validate_sha256};
use workbench_platform::store::Transaction;

use crate::error::TrainingError;
use crate::prepare::validate_mask_rect;
use crate::project::{PatchItemRequest, TrainingService, UpsertItemRequest};
use crate::store_ops::{ItemWriteRow, fetch_item_fields, upsert_item_row};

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

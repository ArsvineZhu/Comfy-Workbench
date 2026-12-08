use workbench_platform::store::{Connection, OptionalExtension, StoreError, Transaction, params};

use crate::audit::AuditConfig;
use crate::error::TrainingError;
use crate::quick_tags::validate_quick_tag_groups;
use crate::store_ops::{LoraProjectConfig, StoredProjectRow, fetch_project_row};

#[derive(Debug, Clone)]
pub(crate) struct StoredItemFields {
    pub group_folder: String,
    pub caption_override: Option<String>,
    pub excluded: bool,
    pub mask_rects_json: Option<String>,
}

pub(crate) fn validate_project_config(cfg: &LoraProjectConfig) -> Result<(), TrainingError> {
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

pub(crate) fn fetch_item_fields(
    conn: &Connection,
    project_name: &str,
    sha256: &str,
) -> Result<Option<StoredItemFields>, TrainingError> {
    let row = conn
        .query_row(
            "SELECT group_folder, caption_override, excluded, mask_rects_json \
             FROM lora_project_items WHERE project_name = ?1 AND sha256 = ?2",
            params![project_name, sha256],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()
        .map_err(StoreError::from)?;
    Ok(row.map(
        |(group_folder, caption_override, excluded, mask_rects_json)| StoredItemFields {
            group_folder,
            caption_override,
            excluded: excluded != 0,
            mask_rects_json,
        },
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn upsert_item_row(
    tx: &Transaction<'_>,
    project_name: &str,
    sha256: &str,
    group_folder: &str,
    caption_override: Option<&str>,
    excluded: bool,
    masks_json: Option<&str>,
    now_str: &str,
) -> Result<(), TrainingError> {
    if fetch_project_row(tx, project_name)?.is_none() {
        return Err(TrainingError::NotFound(project_name.to_owned()));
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
            project_name,
            sha256,
            group_folder,
            caption_override,
            i64::from(excluded),
            masks_json,
            now_str,
        ],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

pub(crate) fn update_item_caption_row(
    tx: &Transaction<'_>,
    project_name: &str,
    sha256: &str,
    caption_override: &str,
    now_str: &str,
) -> Result<(), TrainingError> {
    tx.execute(
        "UPDATE lora_project_items SET caption_override = ?1, updated_at = ?2 \
         WHERE project_name = ?3 AND sha256 = ?4",
        params![caption_override, now_str, project_name, sha256],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_project_row(
    tx: &Transaction<'_>,
    name: &str,
    preset: &str,
    base_model: &str,
    prediction_type: &str,
    trigger_word: &str,
    cfg_json: &str,
    now_str: &str,
) -> Result<(), TrainingError> {
    if fetch_project_row(tx, name)?.is_some() {
        return Err(TrainingError::Conflict(format!(
            "LoRA project '{name}' already exists"
        )));
    }
    tx.execute(
        "INSERT INTO lora_projects \
         (name, preset, base_model, prediction_type, trigger_word, config_json, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![
            name,
            preset,
            base_model,
            prediction_type,
            trigger_word,
            cfg_json,
            now_str,
        ],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn update_project_row(
    tx: &Transaction<'_>,
    name: &str,
    preset: &str,
    base_model: &str,
    prediction_type: &str,
    trigger_word: &str,
    cfg_json: &str,
    now_str: &str,
) -> Result<(), TrainingError> {
    let updated = tx
        .execute(
            "UPDATE lora_projects \
             SET preset = ?1, base_model = ?2, prediction_type = ?3, trigger_word = ?4, \
                 config_json = ?5, updated_at = ?6 \
             WHERE name = ?7",
            params![
                preset,
                base_model,
                prediction_type,
                trigger_word,
                cfg_json,
                now_str,
                name,
            ],
        )
        .map_err(StoreError::from)?;
    if updated == 0 {
        return Err(TrainingError::NotFound(name.to_owned()));
    }
    Ok(())
}

pub(crate) fn delete_project_row(tx: &Transaction<'_>, name: &str) -> Result<(), TrainingError> {
    tx.execute("DELETE FROM lora_projects WHERE name = ?1", params![name])
        .map_err(StoreError::from)?;
    Ok(())
}

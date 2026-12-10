use std::collections::{BTreeMap, BTreeSet, HashSet};

use chrono::{DateTime, Utc};
use workbench_assets::metadata;
pub use workbench_contracts::LoraProjectConfig;
use workbench_contracts::{
    AssetTag, AssetUserTag, AssetUserTagState, LoraPreset, LoraProjectSummary, PredictionType,
    WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_platform::store::{
    Connection, OptionalExtension, StoreError, Transaction, params, parse_rfc3339_utc,
    runtime_state,
};

use crate::audit::AuditConfig;
use crate::error::TrainingError;
use crate::quick_tags::validate_quick_tag_groups;

#[derive(Debug, Clone)]
pub(crate) struct StoredProjectRow {
    pub name: String,
    pub preset: LoraPreset,
    pub base_model: String,
    pub prediction_type: PredictionType,
    pub trigger_word: String,
    pub config: LoraProjectConfig,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredItemRow {
    pub sha256: String,
    pub group_folder: String,
    pub width: u32,
    pub height: u32,
    pub caption_override: Option<String>,
    pub excluded: bool,
    pub mask_rects: Vec<WatermarkRegionRect>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredItemFields {
    pub group_folder: String,
    pub caption_override: Option<String>,
    pub excluded: bool,
    pub mask_rects_json: Option<String>,
}

pub(crate) struct ProjectWriteRow<'a> {
    pub name: &'a str,
    pub preset: &'a str,
    pub base_model: &'a str,
    pub prediction_type: &'a str,
    pub trigger_word: &'a str,
    pub cfg_json: &'a str,
    pub now_str: &'a str,
}

pub(crate) struct ItemWriteRow<'a> {
    pub project_name: &'a str,
    pub sha256: &'a str,
    pub group_folder: &'a str,
    pub caption_override: Option<&'a str>,
    pub excluded: bool,
    pub masks_json: Option<&'a str>,
    pub now_str: &'a str,
}

#[derive(Debug, Clone, Default)]
pub struct AssetTagCategories {
    pub general: BTreeMap<String, f64>,
    pub character: BTreeMap<String, f64>,
    pub style: BTreeMap<String, f64>,
    pub rating: BTreeMap<String, f64>,
}

pub(crate) fn categorize_asset_tags(tags: &[AssetTag]) -> AssetTagCategories {
    let mut cats = AssetTagCategories::default();
    for tag in tags {
        match tag.category.as_str() {
            "general" => {
                cats.general.insert(tag.tag.clone(), tag.score);
            }
            "character" => {
                cats.character.insert(tag.tag.clone(), tag.score);
            }
            "style" => {
                cats.style.insert(tag.tag.clone(), tag.score);
            }
            "rating" => {
                cats.rating.insert(tag.tag.clone(), tag.score);
            }
            _ => {}
        }
    }
    cats
}

pub(crate) fn split_user_tag_revisions(tags: &[AssetUserTag]) -> (Vec<String>, BTreeSet<String>) {
    let mut added = Vec::new();
    let mut removed = BTreeSet::new();
    for entry in tags {
        match entry.state {
            AssetUserTagState::Added => added.push(entry.tag.clone()),
            AssetUserTagState::Removed => {
                removed.insert(entry.tag.clone());
            }
        }
    }
    (added, removed)
}

pub(crate) fn preset_to_str(preset: LoraPreset) -> &'static str {
    match preset {
        LoraPreset::Lora => "lora",
        LoraPreset::Locon => "locon",
    }
}

pub(crate) fn parse_preset(raw: &str) -> LoraPreset {
    if raw.eq_ignore_ascii_case("lora") {
        LoraPreset::Lora
    } else {
        LoraPreset::Locon
    }
}

pub(crate) fn prediction_to_str(pred: PredictionType) -> &'static str {
    match pred {
        PredictionType::Eps => "eps",
        PredictionType::Vpred => "v_prediction",
    }
}

pub(crate) fn parse_prediction(raw: &str) -> PredictionType {
    if raw.eq_ignore_ascii_case("v_prediction") || raw.eq_ignore_ascii_case("vpred") {
        PredictionType::Vpred
    } else {
        PredictionType::Eps
    }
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

pub(crate) fn list_project_summaries(
    conn: &Connection,
    allowed_names: Option<&HashSet<String>>,
) -> Result<Vec<LoraProjectSummary>, TrainingError> {
    let mut stmt = conn
        .prepare(
            "SELECT p.name, p.preset, p.base_model, p.prediction_type, p.trigger_word, \
                    p.created_at, p.updated_at, \
                    COUNT(i.sha256) AS item_count, \
                    COALESCE(SUM(CASE WHEN i.excluded != 0 THEN 1 ELSE 0 END), 0) AS excluded_count \
             FROM lora_projects p \
             LEFT JOIN lora_project_items i ON i.project_name = p.name \
             GROUP BY p.name \
             ORDER BY p.updated_at DESC, p.name ASC",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, i64>(8)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;

    let mut out = Vec::with_capacity(rows.len());
    for (name, preset, base_model, pred, trigger_word, created, updated, total, excluded) in rows {
        if let Some(allowed) = allowed_names
            && !allowed.contains(&name)
        {
            continue;
        }
        out.push(LoraProjectSummary {
            name,
            preset: parse_preset(&preset),
            base_model,
            prediction_type: parse_prediction(&pred),
            trigger_word,
            item_count: u32::try_from(total.max(0)).unwrap_or(u32::MAX),
            excluded_count: u32::try_from(excluded.max(0)).unwrap_or(u32::MAX),
            created_at: parse_rfc3339_utc(&created)?,
            updated_at: parse_rfc3339_utc(&updated)?,
        });
    }
    Ok(out)
}

pub(crate) fn fetch_project_row(
    conn: &Connection,
    name: &str,
) -> Result<Option<StoredProjectRow>, TrainingError> {
    let row = conn
        .query_row(
            "SELECT name, preset, base_model, prediction_type, trigger_word, config_json, created_at, updated_at \
             FROM lora_projects WHERE name = ?1",
            params![name],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            },
        )
        .optional()
        .map_err(StoreError::from)?;
    let Some((name, preset, base_model, pred, trigger_word, cfg_json, created, updated)) = row
    else {
        return Ok(None);
    };
    let config: LoraProjectConfig = if cfg_json.trim().is_empty() || cfg_json.trim() == "{}" {
        LoraProjectConfig::default()
    } else {
        serde_json::from_str::<LoraProjectConfig>(&cfg_json).map_err(|err| {
            TrainingError::Store(StoreError::InvalidData(format!(
                "lora_projects.config_json for '{name}': {err}"
            )))
        })?
    };
    Ok(Some(StoredProjectRow {
        name,
        preset: parse_preset(&preset),
        base_model,
        prediction_type: parse_prediction(&pred),
        trigger_word,
        config,
        created_at: parse_rfc3339_utc(&created)?,
        updated_at: parse_rfc3339_utc(&updated)?,
    }))
}

pub(crate) fn fetch_project_summary(
    conn: &Connection,
    row: &StoredProjectRow,
) -> Result<LoraProjectSummary, TrainingError> {
    let (total, excluded): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN excluded != 0 THEN 1 ELSE 0 END), 0) \
             FROM lora_project_items WHERE project_name = ?1",
            params![&row.name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(StoreError::from)?;
    Ok(LoraProjectSummary {
        name: row.name.clone(),
        preset: row.preset,
        base_model: row.base_model.clone(),
        prediction_type: row.prediction_type,
        trigger_word: row.trigger_word.clone(),
        item_count: u32::try_from(total.max(0)).unwrap_or(u32::MAX),
        excluded_count: u32::try_from(excluded.max(0)).unwrap_or(u32::MAX),
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

pub(crate) fn fetch_project_items(
    conn: &Connection,
    project_name: &str,
) -> Result<Vec<StoredItemRow>, TrainingError> {
    let mut stmt = conn
        .prepare(
            "SELECT i.sha256, i.group_folder, a.width, a.height, i.caption_override, \
                    i.excluded, i.mask_rects_json, i.updated_at \
             FROM lora_project_items i \
             JOIN assets a ON a.sha256 = i.sha256 \
             WHERE i.project_name = ?1 \
             ORDER BY i.group_folder ASC, i.sha256 ASC",
        )
        .map_err(StoreError::from)?;
    let raw_rows = stmt
        .query_map(params![project_name], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;

    let shas: Vec<String> = raw_rows.iter().map(|r| r.0.clone()).collect();
    let mut asset_masks_map = metadata::fetch_watermark_regions_batch(conn, &shas)?;

    let mut out = Vec::with_capacity(raw_rows.len());
    for (sha256, group_folder, w, h, caption_override, excluded, masks_json, updated_raw) in
        raw_rows
    {
        let item_masks: Vec<WatermarkRegionRect> = match masks_json {
            Some(ref s) if !s.trim().is_empty() => serde_json::from_str(s)?,
            _ => Vec::new(),
        };
        let mut combined_masks = asset_masks_map.remove(&sha256).unwrap_or_default();
        for rect in item_masks {
            if !combined_masks.contains(&rect) {
                combined_masks.push(rect);
            }
        }
        out.push(StoredItemRow {
            sha256,
            group_folder,
            width: u32::try_from(w.max(0)).unwrap_or(0),
            height: u32::try_from(h.max(0)).unwrap_or(0),
            caption_override,
            excluded: excluded != 0,
            mask_rects: combined_masks,
            updated_at: parse_rfc3339_utc(&updated_raw)?,
        });
    }
    Ok(out)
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

pub(crate) fn upsert_item_row(
    tx: &Transaction<'_>,
    item: &ItemWriteRow<'_>,
) -> Result<(), TrainingError> {
    if fetch_project_row(tx, item.project_name)?.is_none() {
        return Err(TrainingError::NotFound(item.project_name.to_owned()));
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
            item.project_name,
            item.sha256,
            item.group_folder,
            item.caption_override,
            i64::from(item.excluded),
            item.masks_json,
            item.now_str,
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
    let updated = tx
        .execute(
            "UPDATE lora_project_items SET caption_override = ?1, updated_at = ?2 \
             WHERE project_name = ?3 AND sha256 = ?4",
            params![caption_override, now_str, project_name, sha256],
        )
        .map_err(StoreError::from)?;
    if updated == 0 {
        return Err(TrainingError::NotFound(format!(
            "item '{sha256}' in LoRA project '{project_name}'"
        )));
    }
    Ok(())
}

pub(crate) fn insert_project_row(
    tx: &Transaction<'_>,
    row: &ProjectWriteRow<'_>,
) -> Result<(), TrainingError> {
    if fetch_project_row(tx, row.name)?.is_some() {
        return Err(TrainingError::Conflict(format!(
            "LoRA project '{}' already exists",
            row.name
        )));
    }
    tx.execute(
        "INSERT INTO lora_projects \
         (name, preset, base_model, prediction_type, trigger_word, config_json, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![
            row.name,
            row.preset,
            row.base_model,
            row.prediction_type,
            row.trigger_word,
            row.cfg_json,
            row.now_str,
        ],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

pub(crate) fn update_project_row(
    tx: &Transaction<'_>,
    row: &ProjectWriteRow<'_>,
) -> Result<(), TrainingError> {
    let updated = tx
        .execute(
            "UPDATE lora_projects \
             SET preset = ?1, base_model = ?2, prediction_type = ?3, trigger_word = ?4, \
                 config_json = ?5, updated_at = ?6 \
             WHERE name = ?7",
            params![
                row.preset,
                row.base_model,
                row.prediction_type,
                row.trigger_word,
                row.cfg_json,
                row.now_str,
                row.name,
            ],
        )
        .map_err(StoreError::from)?;
    if updated == 0 {
        return Err(TrainingError::NotFound(row.name.to_owned()));
    }
    Ok(())
}

pub(crate) fn delete_project_and_state_tx(
    tx: &Transaction<'_>,
    name: &str,
) -> Result<(), TrainingError> {
    tx.execute("DELETE FROM lora_projects WHERE name = ?1", params![name])
        .map_err(StoreError::from)?;
    for prefix in ["lora_audit:", "lora_plan:", "lora_calibration:"] {
        let _ = runtime_state::delete(tx, &format!("{prefix}{name}"))?;
    }
    Ok(())
}

fn rect_iou(cand: &WatermarkCandidateDto, mask: &WatermarkRegionRect) -> f64 {
    let x1 = cand.x.max(mask.x);
    let y1 = cand.y.max(mask.y);
    let x2 = (cand.x + cand.w).min(mask.x + mask.w);
    let y2 = (cand.y + cand.h).min(mask.y + mask.h);
    let inter = (x2 - x1).max(0.0) * (y2 - y1).max(0.0);
    if inter <= 0.0 {
        return 0.0;
    }
    let union = (cand.w.max(0.0) * cand.h.max(0.0)) + (mask.w.max(0.0) * mask.h.max(0.0)) - inter;
    if union <= 1e-9 { 0.0 } else { inter / union }
}

pub(crate) fn count_pending_watermark_candidates(
    candidates: &[WatermarkCandidateDto],
    saved_masks: &[WatermarkRegionRect],
) -> u32 {
    let count = candidates
        .iter()
        .filter(|cand| saved_masks.iter().all(|mask| rect_iou(cand, mask) < 0.45))
        .count();
    u32::try_from(count).unwrap_or(u32::MAX)
}

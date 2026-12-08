use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use workbench_contracts::{LoraPreset, LoraProjectSummary, PredictionType, WatermarkRegionRect};
use workbench_platform::store::{Connection, OptionalExtension, StoreError, params};

use crate::error::TrainingError;
use crate::quick_tags::QuickTagGroup;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectConfig {
    #[serde(default = "default_target_steps")]
    pub target_steps: u32,
    #[serde(default = "default_effective_batch")]
    pub effective_batch: u32,
    #[serde(default = "default_general_threshold")]
    pub general_threshold: f64,
    #[serde(default = "default_min_short_side_warn")]
    pub min_short_side_warn: u32,
    #[serde(default = "default_max_long_side")]
    pub max_long_side: u32,
    #[serde(default = "default_dhash_max_distance")]
    pub dhash_max_distance: u32,
    #[serde(default = "default_char_quota_warn_pct")]
    pub char_quota_warn_pct: f64,
    #[serde(default)]
    pub extra_blacklist: Vec<String>,
    #[serde(default)]
    pub keep_tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_dim: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_alpha: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_dim: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_alpha: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unet_lr: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quick_tag_groups: Option<Vec<QuickTagGroup>>,
}

const fn default_target_steps() -> u32 {
    1800
}
const fn default_effective_batch() -> u32 {
    4
}
const fn default_general_threshold() -> f64 {
    0.35
}
const fn default_min_short_side_warn() -> u32 {
    512
}
const fn default_max_long_side() -> u32 {
    1536
}
const fn default_dhash_max_distance() -> u32 {
    6
}
const fn default_char_quota_warn_pct() -> f64 {
    25.0
}

impl Default for LoraProjectConfig {
    fn default() -> Self {
        Self {
            target_steps: default_target_steps(),
            effective_batch: default_effective_batch(),
            general_threshold: default_general_threshold(),
            min_short_side_warn: default_min_short_side_warn(),
            max_long_side: default_max_long_side(),
            dhash_max_distance: default_dhash_max_distance(),
            char_quota_warn_pct: default_char_quota_warn_pct(),
            extra_blacklist: Vec::new(),
            keep_tags: Vec::new(),
            network_dim: None,
            network_alpha: None,
            conv_dim: None,
            conv_alpha: None,
            unet_lr: None,
            quick_tag_groups: None,
        }
    }
}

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

pub(crate) fn parse_ts(raw: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(raw).map_or_else(|_| Utc::now(), |dt| dt.with_timezone(&Utc))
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
        serde_json::from_str(&cfg_json)?
    };
    Ok(Some(StoredProjectRow {
        name,
        preset: parse_preset(&preset),
        base_model,
        prediction_type: parse_prediction(&pred),
        trigger_word,
        config,
        created_at: parse_ts(&created),
        updated_at: parse_ts(&updated),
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
    let rows = stmt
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
        .map_err(StoreError::from)?;

    let mut out = Vec::new();
    for row in rows {
        let (sha256, group_folder, w, h, caption_override, excluded, masks_json, updated_raw) =
            row.map_err(StoreError::from)?;
        let item_masks: Vec<WatermarkRegionRect> = match masks_json {
            Some(ref s) if !s.trim().is_empty() => serde_json::from_str(s)?,
            _ => Vec::new(),
        };
        let asset_masks = fetch_asset_watermark_regions(conn, &sha256)?;
        let mut combined_masks = asset_masks;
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
            updated_at: parse_ts(&updated_raw),
        });
    }
    Ok(out)
}

pub(crate) fn fetch_asset_watermark_regions(
    conn: &Connection,
    sha256: &str,
) -> Result<Vec<WatermarkRegionRect>, TrainingError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT rects_json FROM asset_watermark_regions WHERE sha256 = ?1",
            params![sha256],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)?;
    match raw {
        Some(ref json) if !json.trim().is_empty() => Ok(serde_json::from_str(json)?),
        _ => Ok(Vec::new()),
    }
}

pub(crate) type CategorizedAssetTags = (BTreeMap<String, f64>, BTreeMap<String, f64>);

pub(crate) fn fetch_asset_tags_by_category(
    conn: &Connection,
    sha256: &str,
) -> Result<CategorizedAssetTags, TrainingError> {
    let mut stmt = conn
        .prepare("SELECT category, tag, score FROM asset_tags WHERE sha256 = ?1")
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![sha256], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, f64>(2)?,
            ))
        })
        .map_err(StoreError::from)?;

    let mut general = BTreeMap::new();
    let mut character = BTreeMap::new();
    for row in rows {
        let (cat, tag, score) = row.map_err(StoreError::from)?;
        if cat == "general" {
            general.insert(tag, score);
        } else if cat == "character" {
            character.insert(tag, score);
        }
    }
    Ok((general, character))
}

pub(crate) fn fetch_asset_user_tag_revisions(
    conn: &Connection,
    sha256: &str,
) -> Result<(Vec<String>, BTreeSet<String>), TrainingError> {
    let mut stmt = conn
        .prepare("SELECT tag, state FROM asset_user_tags WHERE sha256 = ?1 ORDER BY updated_at ASC")
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![sha256], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(StoreError::from)?;
    let mut added = Vec::new();
    let mut removed = BTreeSet::new();
    for row in rows {
        let (tag, state) = row.map_err(StoreError::from)?;
        if state == "added" {
            added.push(tag);
        } else if state == "removed" {
            removed.insert(tag);
        }
    }
    Ok((added, removed))
}

pub(crate) fn fetch_asset_is_nsfw(conn: &Connection, sha256: &str) -> Result<bool, TrainingError> {
    let flag: Option<i64> = conn
        .query_row(
            "SELECT is_nsfw FROM media_nsfw_cache WHERE cache_key = ?1",
            params![sha256],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)?;
    Ok(flag.is_some_and(|v| v != 0))
}

use chrono::{DateTime, Utc};
use workbench_contracts::{
    AssetNsfwVerdict, AssetPalette, AssetSummary, AssetTag, AssetUserTag, AssetUserTagState,
    PaletteSwatchDto, VisionOklabResult, WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_platform::store::{
    Connection, OptionalExtension, StoreError, Transaction, params, parse_rfc3339_utc,
};

use crate::error::AssetError;

pub(crate) type RawAssetSummaryRow = (
    String,
    i64,
    i64,
    String,
    i64,
    String,
    String,
    bool,
    Option<i64>,
    Option<String>,
    Option<f64>,
    Option<String>,
    Option<String>,
);

pub fn user_tag_state_to_str(state: AssetUserTagState) -> &'static str {
    match state {
        AssetUserTagState::Added => "added",
        AssetUserTagState::Removed => "removed",
    }
}

pub fn parse_user_tag_state(raw: &str) -> Result<AssetUserTagState, AssetError> {
    match raw {
        "added" => Ok(AssetUserTagState::Added),
        "removed" => Ok(AssetUserTagState::Removed),
        other => Err(AssetError::Store(StoreError::InvalidData(format!(
            "unknown asset_user_tags state '{other}'"
        )))),
    }
}

pub fn ensure_asset_exists(conn: &Connection, sha256: &str) -> Result<(), AssetError> {
    let exists: Option<String> = conn
        .query_row(
            "SELECT sha256 FROM assets WHERE sha256 = ?1",
            params![sha256],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)?;
    if exists.is_none() {
        return Err(AssetError::NotFound(sha256.to_owned()));
    }
    Ok(())
}

pub fn fetch_nsfw_verdict(
    conn: &Connection,
    sha256: &str,
) -> Result<Option<AssetNsfwVerdict>, AssetError> {
    let row: Option<(i64, String, f64, String, String)> = conn
        .query_row(
            "SELECT is_nsfw, level, score, source, updated_at FROM media_nsfw_cache WHERE cache_key = ?1",
            params![sha256],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(StoreError::from)?;
    let Some((is_nsfw, level, score, source, updated_raw)) = row else {
        return Ok(None);
    };
    Ok(Some(AssetNsfwVerdict {
        is_nsfw: is_nsfw != 0,
        level,
        score,
        source,
        updated_at: parse_rfc3339_utc(&updated_raw)?,
    }))
}

pub(crate) fn decode_joined_asset_summary(
    raw: RawAssetSummaryRow,
) -> Result<AssetSummary, AssetError> {
    let (
        sha256,
        width,
        height,
        mime_type,
        size_bytes,
        created_raw,
        updated_raw,
        in_vision,
        nsfw_flag,
        nsfw_level,
        nsfw_score,
        nsfw_source,
        nsfw_updated,
    ) = raw;
    let nsfw = match (nsfw_flag, nsfw_level, nsfw_score, nsfw_source, nsfw_updated) {
        (Some(flag), Some(level), Some(score), Some(source), Some(updated)) => {
            Some(AssetNsfwVerdict {
                is_nsfw: flag != 0,
                level,
                score,
                source,
                updated_at: parse_rfc3339_utc(&updated)?,
            })
        }
        _ => None,
    };
    Ok(AssetSummary {
        sha256,
        width: u32::try_from(width.max(0)).unwrap_or(0),
        height: u32::try_from(height.max(0)).unwrap_or(0),
        mime_type,
        size_bytes: u64::try_from(size_bytes.max(0)).unwrap_or(0),
        created_at: parse_rfc3339_utc(&created_raw)?,
        updated_at: parse_rfc3339_utc(&updated_raw)?,
        in_vision_workspace: in_vision,
        nsfw,
    })
}

pub fn fetch_asset_summary(
    conn: &Connection,
    sha256: &str,
) -> Result<Option<AssetSummary>, AssetError> {
    let raw: Option<RawAssetSummaryRow> = conn
        .query_row(
            "SELECT a.sha256, a.width, a.height, a.mime_type, a.size_bytes, a.created_at, a.updated_at, \
             EXISTS(SELECT 1 FROM vision_workspace w WHERE w.sha256 = a.sha256), \
             m.is_nsfw, m.level, m.score, m.source, m.updated_at \
             FROM assets a \
             LEFT JOIN media_nsfw_cache m ON m.cache_key = a.sha256 \
             WHERE a.sha256 = ?1",
            params![sha256],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get::<_, i64>(7)? != 0,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                    r.get(12)?,
                ))
            },
        )
        .optional()
        .map_err(StoreError::from)?;
    raw.map(decode_joined_asset_summary).transpose()
}

pub fn fetch_asset_tags(conn: &Connection, sha256: &str) -> Result<Vec<AssetTag>, AssetError> {
    let mut stmt = conn
        .prepare(
            "SELECT category, tag, score FROM asset_tags \
             WHERE sha256 = ?1 ORDER BY score DESC, tag ASC",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![sha256], |r| {
            Ok(AssetTag {
                category: r.get(0)?,
                tag: r.get(1)?,
                score: r.get(2)?,
            })
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    Ok(rows)
}

pub fn fetch_user_tags(conn: &Connection, sha256: &str) -> Result<Vec<AssetUserTag>, AssetError> {
    let mut stmt = conn
        .prepare(
            "SELECT tag, state, updated_at FROM asset_user_tags \
             WHERE sha256 = ?1 ORDER BY updated_at ASC, tag ASC",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![sha256], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    rows.into_iter()
        .map(|(tag, state_raw, updated_raw)| {
            Ok(AssetUserTag {
                tag,
                state: parse_user_tag_state(&state_raw)?,
                updated_at: parse_rfc3339_utc(&updated_raw)?,
            })
        })
        .collect()
}

pub fn fetch_palettes(conn: &Connection, sha256: &str) -> Result<Vec<AssetPalette>, AssetError> {
    let mut stmt = conn
        .prepare(
            "SELECT is_subject, coverage, average_hex, selected_average_hex, swatches_json, updated_at \
             FROM asset_palettes WHERE sha256 = ?1 ORDER BY is_subject DESC",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![sha256], |r| {
            Ok((
                r.get::<_, i64>(0)? != 0,
                r.get::<_, f64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    rows.into_iter()
        .map(
            |(
                is_subject,
                coverage,
                average_hex,
                selected_average_hex,
                swatches_raw,
                updated_raw,
            )| {
                let swatches: Vec<PaletteSwatchDto> = serde_json::from_str(&swatches_raw)?;
                Ok(AssetPalette {
                    is_subject,
                    coverage,
                    average_hex,
                    selected_average_hex,
                    swatches,
                    updated_at: parse_rfc3339_utc(&updated_raw)?,
                })
            },
        )
        .collect()
}

pub fn fetch_character_colors_opt(
    conn: &Connection,
    sha256: &str,
) -> Result<Option<Vec<String>>, AssetError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT colors_json FROM asset_character_colors WHERE sha256 = ?1",
            params![sha256],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)?;
    raw.map(|json| serde_json::from_str(&json))
        .transpose()
        .map_err(AssetError::from)
}

pub fn fetch_character_colors(conn: &Connection, sha256: &str) -> Result<Vec<String>, AssetError> {
    Ok(fetch_character_colors_opt(conn, sha256)?.unwrap_or_default())
}

pub fn fetch_watermark_regions(
    conn: &Connection,
    sha256: &str,
) -> Result<Vec<WatermarkRegionRect>, AssetError> {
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

pub fn fetch_watermark_candidates(
    conn: &Connection,
    sha256: &str,
) -> Result<Vec<WatermarkCandidateDto>, AssetError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT candidates_json FROM asset_watermark_candidates WHERE sha256 = ?1",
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

pub fn replace_asset_tags_tx(
    tx: &Transaction<'_>,
    sha256: &str,
    tags: &[(String, String, f64)],
) -> Result<(), AssetError> {
    tx.execute("DELETE FROM asset_tags WHERE sha256 = ?1", params![sha256])
        .map_err(StoreError::from)?;
    let mut stmt = tx
        .prepare(
            "INSERT INTO asset_tags (sha256, category, tag, score) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT (sha256, category, tag) DO UPDATE SET score = excluded.score",
        )
        .map_err(StoreError::from)?;
    for (category, tag, score) in tags {
        stmt.execute(params![sha256, category, tag, score])
            .map_err(StoreError::from)?;
    }
    Ok(())
}

pub fn upsert_user_tag_tx(
    tx: &Transaction<'_>,
    sha256: &str,
    tag: &str,
    state: AssetUserTagState,
    now_str: &str,
) -> Result<(), AssetError> {
    tx.execute(
        "INSERT INTO asset_user_tags (sha256, tag, state, updated_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT (sha256, tag) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
        params![sha256, tag, user_tag_state_to_str(state), now_str],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

pub struct NsfwVerdictWrite<'a> {
    pub sha256: &'a str,
    pub mtime_ns: i64,
    pub size_bytes: i64,
    pub is_nsfw: bool,
    pub level: &'a str,
    pub score: f64,
    pub source: &'a str,
    pub now: DateTime<Utc>,
}

/// Upserts a row in `media_nsfw_cache` inside an existing write transaction.
/// Returns `(effective_verdict, updated)` where `updated == false` when a weaker
/// verdict preserves a stronger existing one (`manual` > authoritative > `fast_visual`).
pub fn upsert_nsfw_verdict_tx(
    tx: &Transaction<'_>,
    input: &NsfwVerdictWrite<'_>,
) -> Result<(AssetNsfwVerdict, bool), AssetError> {
    let now_str = input.now.to_rfc3339();
    if input.source == "fast_visual" {
        let changed = tx
            .execute(
                "INSERT INTO media_nsfw_cache (cache_key, mtime_ns, size_bytes, is_nsfw, level, score, source, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                 ON CONFLICT (cache_key) DO UPDATE SET mtime_ns = excluded.mtime_ns, size_bytes = excluded.size_bytes, \
                     is_nsfw = excluded.is_nsfw, level = excluded.level, score = excluded.score, \
                     source = excluded.source, updated_at = excluded.updated_at \
                 WHERE media_nsfw_cache.source = 'fast_visual'",
                params![
                    input.sha256,
                    input.mtime_ns,
                    input.size_bytes,
                    i64::from(input.is_nsfw),
                    input.level,
                    input.score,
                    input.source,
                    &now_str
                ],
            )
            .map_err(StoreError::from)?;
        if changed == 0
            && let Some(existing) = fetch_nsfw_verdict(tx, input.sha256)?
        {
            return Ok((existing, false));
        }
    } else if input.source != "manual" {
        let changed = tx
            .execute(
                "INSERT INTO media_nsfw_cache (cache_key, mtime_ns, size_bytes, is_nsfw, level, score, source, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                 ON CONFLICT (cache_key) DO UPDATE SET mtime_ns = excluded.mtime_ns, size_bytes = excluded.size_bytes, \
                     is_nsfw = excluded.is_nsfw, level = excluded.level, score = excluded.score, \
                     source = excluded.source, updated_at = excluded.updated_at \
                 WHERE media_nsfw_cache.source != 'manual'",
                params![
                    input.sha256,
                    input.mtime_ns,
                    input.size_bytes,
                    i64::from(input.is_nsfw),
                    input.level,
                    input.score,
                    input.source,
                    &now_str
                ],
            )
            .map_err(StoreError::from)?;
        if changed == 0
            && let Some(existing) = fetch_nsfw_verdict(tx, input.sha256)?
        {
            return Ok((existing, false));
        }
    } else {
        tx.execute(
            "INSERT INTO media_nsfw_cache (cache_key, mtime_ns, size_bytes, is_nsfw, level, score, source, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
             ON CONFLICT (cache_key) DO UPDATE SET mtime_ns = excluded.mtime_ns, size_bytes = excluded.size_bytes, \
                 is_nsfw = excluded.is_nsfw, level = excluded.level, score = excluded.score, \
                 source = excluded.source, updated_at = excluded.updated_at",
            params![
                input.sha256,
                input.mtime_ns,
                input.size_bytes,
                i64::from(input.is_nsfw),
                input.level,
                input.score,
                input.source,
                &now_str
            ],
        )
        .map_err(StoreError::from)?;
    }

    Ok((
        AssetNsfwVerdict {
            is_nsfw: input.is_nsfw,
            level: input.level.to_owned(),
            score: input.score,
            source: input.source.to_owned(),
            updated_at: input.now,
        },
        true,
    ))
}

pub fn upsert_asset_palette_tx(
    tx: &Transaction<'_>,
    sha256: &str,
    palette: &VisionOklabResult,
) -> Result<AssetPalette, AssetError> {
    let now = Utc::now();
    let now_str = now.to_rfc3339();
    let swatches_json = serde_json::to_string(&palette.swatches)?;
    tx.execute(
        "INSERT INTO asset_palettes \
         (sha256, is_subject, coverage, average_hex, selected_average_hex, swatches_json, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT (sha256, is_subject) DO UPDATE SET \
           coverage = excluded.coverage, \
           average_hex = excluded.average_hex, \
           selected_average_hex = excluded.selected_average_hex, \
           swatches_json = excluded.swatches_json, \
           updated_at = excluded.updated_at",
        params![
            sha256,
            i64::from(palette.is_subject),
            palette.coverage,
            &palette.average_hex,
            &palette.selected_average_hex,
            &swatches_json,
            &now_str,
        ],
    )
    .map_err(StoreError::from)?;
    Ok(AssetPalette {
        is_subject: palette.is_subject,
        coverage: palette.coverage,
        average_hex: palette.average_hex.clone(),
        selected_average_hex: palette.selected_average_hex.clone(),
        swatches: palette.swatches.clone(),
        updated_at: now,
    })
}

pub fn save_character_colors_tx(
    tx: &Transaction<'_>,
    sha256: &str,
    colors: &[String],
) -> Result<(), AssetError> {
    let now_str = Utc::now().to_rfc3339();
    let colors_json = serde_json::to_string(colors)?;
    tx.execute(
        "INSERT INTO asset_character_colors (sha256, colors_json, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT (sha256) DO UPDATE SET colors_json = excluded.colors_json, updated_at = excluded.updated_at",
        params![sha256, &colors_json, &now_str],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

pub fn save_watermark_candidates_tx(
    tx: &Transaction<'_>,
    sha256: &str,
    candidates: &[WatermarkCandidateDto],
) -> Result<(), AssetError> {
    let now_str = Utc::now().to_rfc3339();
    let json_str = serde_json::to_string(candidates)?;
    tx.execute(
        "INSERT INTO asset_watermark_candidates (sha256, candidates_json, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT (sha256) DO UPDATE SET candidates_json = excluded.candidates_json, updated_at = excluded.updated_at",
        params![sha256, &json_str, &now_str],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

pub fn dismiss_watermark_candidates_tx(
    tx: &Transaction<'_>,
    sha256: &str,
) -> Result<(), AssetError> {
    tx.execute(
        "DELETE FROM asset_watermark_candidates WHERE sha256 = ?1",
        params![sha256],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

pub fn save_watermark_regions_tx(
    tx: &Transaction<'_>,
    sha256: &str,
    regions: &[WatermarkRegionRect],
) -> Result<(), AssetError> {
    let now_str = Utc::now().to_rfc3339();
    let json_str = serde_json::to_string(regions)?;
    tx.execute(
        "INSERT INTO asset_watermark_regions (sha256, rects_json, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT (sha256) DO UPDATE SET rects_json = excluded.rects_json, updated_at = excluded.updated_at",
        params![sha256, &json_str, &now_str],
    )
    .map_err(StoreError::from)?;
    Ok(())
}

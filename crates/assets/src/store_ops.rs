use chrono::{DateTime, Utc};
use workbench_contracts::{
    AssetNsfwVerdict, AssetPalette, AssetSummary, AssetTag, AssetUserTag, AssetUserTagState,
    PaletteSwatchDto,
};
use workbench_platform::store::{Connection, OptionalExtension, StoreError, params};

use crate::error::AssetError;

pub(crate) type RawAssetRow = (String, i64, i64, String, i64, String, String, bool);

pub(crate) fn parse_timestamp(raw: &str) -> Result<DateTime<Utc>, AssetError> {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|err| {
            AssetError::Store(StoreError::InvalidData(format!(
                "invalid timestamp '{raw}': {err}"
            )))
        })
}

pub(crate) fn user_tag_state_to_str(state: AssetUserTagState) -> &'static str {
    match state {
        AssetUserTagState::Added => "added",
        AssetUserTagState::Removed => "removed",
    }
}

pub(crate) fn parse_user_tag_state(raw: &str) -> Result<AssetUserTagState, AssetError> {
    match raw {
        "added" => Ok(AssetUserTagState::Added),
        "removed" => Ok(AssetUserTagState::Removed),
        other => Err(AssetError::Store(StoreError::InvalidData(format!(
            "unknown asset_user_tags state '{other}'"
        )))),
    }
}

pub(crate) fn fetch_nsfw_verdict(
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
        updated_at: parse_timestamp(&updated_raw)?,
    }))
}

pub(crate) fn decode_asset_summary(
    conn: &Connection,
    raw: RawAssetRow,
) -> Result<AssetSummary, AssetError> {
    let (sha256, width, height, mime_type, size_bytes, created_raw, updated_raw, in_vision) = raw;
    let nsfw = fetch_nsfw_verdict(conn, &sha256)?;
    Ok(AssetSummary {
        sha256,
        width: u32::try_from(width.max(0)).unwrap_or(0),
        height: u32::try_from(height.max(0)).unwrap_or(0),
        mime_type,
        size_bytes: u64::try_from(size_bytes.max(0)).unwrap_or(0),
        created_at: parse_timestamp(&created_raw)?,
        updated_at: parse_timestamp(&updated_raw)?,
        in_vision_workspace: in_vision,
        nsfw,
    })
}

pub(crate) fn fetch_asset_summary(
    conn: &Connection,
    sha256: &str,
) -> Result<Option<AssetSummary>, AssetError> {
    let raw: Option<RawAssetRow> = conn
        .query_row(
            "SELECT a.sha256, a.width, a.height, a.mime_type, a.size_bytes, a.created_at, a.updated_at, \
             EXISTS(SELECT 1 FROM vision_workspace w WHERE w.sha256 = a.sha256) \
             FROM assets a WHERE a.sha256 = ?1",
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
                ))
            },
        )
        .optional()
        .map_err(StoreError::from)?;
    raw.map(|r| decode_asset_summary(conn, r)).transpose()
}

pub(crate) fn fetch_asset_tags(
    conn: &Connection,
    sha256: &str,
) -> Result<Vec<AssetTag>, AssetError> {
    let mut stmt = conn
        .prepare(
            "SELECT category, tag, score FROM asset_tags \
             WHERE sha256 = ?1 ORDER BY score DESC, tag ASC",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![sha256], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, f64>(2)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    Ok(rows
        .into_iter()
        .map(|(category, tag, score)| AssetTag {
            category,
            tag,
            score,
        })
        .collect())
}

pub(crate) fn fetch_user_tags(
    conn: &Connection,
    sha256: &str,
) -> Result<Vec<AssetUserTag>, AssetError> {
    let mut stmt = conn
        .prepare(
            "SELECT tag, state, updated_at FROM asset_user_tags \
             WHERE sha256 = ?1 ORDER BY updated_at DESC, tag ASC",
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
                updated_at: parse_timestamp(&updated_raw)?,
            })
        })
        .collect()
}

pub(crate) fn fetch_palettes(
    conn: &Connection,
    sha256: &str,
) -> Result<Vec<AssetPalette>, AssetError> {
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
                    updated_at: parse_timestamp(&updated_raw)?,
                })
            },
        )
        .collect()
}

pub(crate) fn fetch_character_colors(
    conn: &Connection,
    sha256: &str,
) -> Result<Vec<String>, AssetError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT colors_json FROM asset_character_colors WHERE sha256 = ?1",
            params![sha256],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)?;
    raw.map(|json| serde_json::from_str(&json))
        .transpose()?
        .map_or_else(|| Ok(Vec::new()), Ok)
}

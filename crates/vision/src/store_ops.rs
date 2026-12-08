use chrono::{DateTime, Utc};
use workbench_contracts::{
    AssetNsfwVerdict, AssetPalette, AssetTag, AssetUserTagState, CharacterColorDto,
    PaletteSwatchDto, VisionOklabResult, WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_platform::store::{OptionalExtension, StoreError, StudioStore, params};

use crate::error::VisionError;

pub fn ensure_asset_exists(store: &StudioStore, sha256: &str) -> Result<(), VisionError> {
    let exists: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT sha256 FROM assets WHERE sha256 = ?1",
            params![sha256],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    if exists.is_none() {
        return Err(VisionError::NotFound(sha256.to_owned()));
    }
    Ok(())
}

pub fn replace_asset_tags(
    store: &StudioStore,
    sha256: &str,
    tags: &[(String, String, f64)],
) -> Result<(), VisionError> {
    store.with_write(|tx| {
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
        Ok::<(), VisionError>(())
    })
}

pub fn upsert_asset_palette(
    store: &StudioStore,
    sha256: &str,
    palette: &VisionOklabResult,
) -> Result<AssetPalette, VisionError> {
    let now = Utc::now();
    let now_str = now.to_rfc3339();
    let swatches_json = serde_json::to_string(&palette.swatches)?;
    store.with_write(|tx| {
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
        Ok::<(), VisionError>(())
    })?;

    Ok(AssetPalette {
        is_subject: palette.is_subject,
        coverage: palette.coverage,
        average_hex: palette.average_hex.clone(),
        selected_average_hex: palette.selected_average_hex.clone(),
        swatches: palette.swatches.clone(),
        updated_at: now,
    })
}

pub fn save_character_colors(
    store: &StudioStore,
    sha256: &str,
    colors: &[String],
) -> Result<Vec<CharacterColorDto>, VisionError> {
    let now_str = Utc::now().to_rfc3339();
    let colors_json = serde_json::to_string(colors)?;
    store.with_write(|tx| {
        tx.execute(
            "INSERT INTO asset_character_colors (sha256, colors_json, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (sha256) DO UPDATE SET colors_json = excluded.colors_json, updated_at = excluded.updated_at",
            params![sha256, &colors_json, &now_str],
        )
        .map_err(StoreError::from)?;
        Ok::<(), VisionError>(())
    })?;
    Ok(colors
        .iter()
        .map(|hex| CharacterColorDto {
            hex: hex.clone(),
            label: None,
        })
        .collect())
}

pub fn load_character_colors(
    store: &StudioStore,
    sha256: &str,
) -> Result<Option<Vec<CharacterColorDto>>, VisionError> {
    let raw: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT colors_json FROM asset_character_colors WHERE sha256 = ?1",
            params![sha256],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    let Some(json_str) = raw else {
        return Ok(None);
    };
    let hexes: Vec<String> = serde_json::from_str(&json_str)?;
    Ok(Some(
        hexes
            .into_iter()
            .map(|hex| CharacterColorDto { hex, label: None })
            .collect(),
    ))
}

pub fn save_watermark_candidates(
    store: &StudioStore,
    sha256: &str,
    candidates: &[WatermarkCandidateDto],
) -> Result<(), VisionError> {
    let now_str = Utc::now().to_rfc3339();
    let json_str = serde_json::to_string(candidates)?;
    store.with_write(|tx| {
        tx.execute(
            "INSERT INTO asset_watermark_candidates (sha256, candidates_json, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (sha256) DO UPDATE SET candidates_json = excluded.candidates_json, updated_at = excluded.updated_at",
            params![sha256, &json_str, &now_str],
        )
        .map_err(StoreError::from)?;
        Ok::<(), VisionError>(())
    })
}

pub fn load_watermark_candidates(
    store: &StudioStore,
    sha256: &str,
) -> Result<Vec<WatermarkCandidateDto>, VisionError> {
    let raw: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT candidates_json FROM asset_watermark_candidates WHERE sha256 = ?1",
            params![sha256],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    let Some(json_str) = raw else {
        return Ok(Vec::new());
    };
    Ok(serde_json::from_str(&json_str)?)
}

pub fn dismiss_watermark_candidates(store: &StudioStore, sha256: &str) -> Result<(), VisionError> {
    store.with_write(|tx| {
        tx.execute(
            "DELETE FROM asset_watermark_candidates WHERE sha256 = ?1",
            params![sha256],
        )
        .map_err(StoreError::from)?;
        Ok::<(), VisionError>(())
    })
}

pub fn save_watermark_regions(
    store: &StudioStore,
    sha256: &str,
    regions: &[WatermarkRegionRect],
) -> Result<(), VisionError> {
    let now_str = Utc::now().to_rfc3339();
    let json_str = serde_json::to_string(regions)?;
    store.with_write(|tx| {
        tx.execute(
            "INSERT INTO asset_watermark_regions (sha256, rects_json, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (sha256) DO UPDATE SET rects_json = excluded.rects_json, updated_at = excluded.updated_at",
            params![sha256, &json_str, &now_str],
        )
        .map_err(StoreError::from)?;
        Ok::<(), VisionError>(())
    })
}

pub fn load_watermark_regions(
    store: &StudioStore,
    sha256: &str,
) -> Result<Vec<WatermarkRegionRect>, VisionError> {
    let raw: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT rects_json FROM asset_watermark_regions WHERE sha256 = ?1",
            params![sha256],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    let Some(json_str) = raw else {
        return Ok(Vec::new());
    };
    Ok(serde_json::from_str(&json_str)?)
}

pub fn load_asset_tags(store: &StudioStore, sha256: &str) -> Result<Vec<AssetTag>, VisionError> {
    store.with_read(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT category, tag, score FROM asset_tags \
                 WHERE sha256 = ?1 ORDER BY score DESC, tag ASC",
            )
            .map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params![sha256], |row| {
                Ok(AssetTag {
                    category: row.get(0)?,
                    tag: row.get(1)?,
                    score: row.get(2)?,
                })
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        Ok(rows)
    })
}

pub fn load_user_tags(
    store: &StudioStore,
    sha256: &str,
) -> Result<Vec<(String, AssetUserTagState)>, VisionError> {
    store.with_read(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT tag, state FROM asset_user_tags \
                 WHERE sha256 = ?1 ORDER BY updated_at ASC, tag ASC",
            )
            .map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params![sha256], |row| {
                let tag: String = row.get(0)?;
                let state: String = row.get(1)?;
                Ok((tag, state))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        let mut out = Vec::with_capacity(rows.len());
        for (tag, state_str) in rows {
            let state = match state_str.as_str() {
                "removed" => AssetUserTagState::Removed,
                _ => AssetUserTagState::Added,
            };
            out.push((tag, state));
        }
        Ok(out)
    })
}

pub fn load_palettes(store: &StudioStore, sha256: &str) -> Result<Vec<AssetPalette>, VisionError> {
    store.with_read(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT is_subject, coverage, average_hex, selected_average_hex, swatches_json, updated_at \
                 FROM asset_palettes WHERE sha256 = ?1 ORDER BY is_subject DESC",
            )
            .map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params![sha256], |row| {
                Ok((
                    row.get::<_, i64>(0)? != 0,
                    row.get::<_, f64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;

        let mut out = Vec::with_capacity(rows.len());
        for (is_subject, coverage, average_hex, selected_average_hex, swatches_json, updated_str) in
            rows
        {
            let swatches: Vec<PaletteSwatchDto> =
                serde_json::from_str(&swatches_json).unwrap_or_default();
            let updated_at = DateTime::parse_from_rfc3339(&updated_str)
                .map_or_else(|_| Utc::now(), |dt| dt.with_timezone(&Utc));
            out.push(AssetPalette {
                is_subject,
                coverage,
                average_hex,
                selected_average_hex,
                swatches,
                updated_at,
            });
        }
        Ok(out)
    })
}

pub fn load_nsfw_verdict(
    store: &StudioStore,
    sha256: &str,
) -> Result<Option<AssetNsfwVerdict>, VisionError> {
    store.with_read(|conn| {
        let row: Option<(i64, String, f64, String, String)> = conn
            .query_row(
                "SELECT is_nsfw, level, score, source, updated_at \
                 FROM media_nsfw_cache WHERE cache_key = ?1",
                params![sha256],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .map_err(StoreError::from)?;
        Ok(row.map(|(is_nsfw, level, score, source, updated_str)| {
            let updated_at = DateTime::parse_from_rfc3339(&updated_str)
                .map_or_else(|_| Utc::now(), |dt| dt.with_timezone(&Utc));
            AssetNsfwVerdict {
                is_nsfw: is_nsfw != 0,
                level,
                score,
                source,
                updated_at,
            }
        }))
    })
}

const MAX_WATERMARK_REGIONS: usize = 32;

pub fn validate_watermark_regions(regions: &[WatermarkRegionRect]) -> Result<(), VisionError> {
    if regions.len() > MAX_WATERMARK_REGIONS {
        return Err(VisionError::InvalidInput(format!(
            "at most {MAX_WATERMARK_REGIONS} watermark regions are allowed"
        )));
    }
    for rect in regions {
        if !rect.x.is_finite()
            || !rect.y.is_finite()
            || !rect.w.is_finite()
            || !rect.h.is_finite()
            || rect.w <= 0.0
            || rect.h <= 0.0
        {
            return Err(VisionError::InvalidInput(
                "watermark region dimensions must be finite positive numbers".to_owned(),
            ));
        }
    }
    Ok(())
}

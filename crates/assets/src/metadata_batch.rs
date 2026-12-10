use std::collections::{HashMap, HashSet};

use workbench_contracts::{
    AssetNsfwVerdict, AssetTag, AssetUserTag, WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_platform::store::{Connection, StoreError, params_from_iter, parse_rfc3339_utc};

use crate::error::AssetError;
use crate::store_ops::parse_user_tag_state;

const BATCH_CHUNK_SIZE: usize = 400;

fn unique_shas(shas: &[String]) -> Vec<&str> {
    let mut seen = HashSet::with_capacity(shas.len());
    let mut out = Vec::with_capacity(shas.len());
    for sha in shas {
        if seen.insert(sha.as_str()) {
            out.push(sha.as_str());
        }
    }
    out
}

fn placeholders(count: usize) -> String {
    let mut out = String::with_capacity(count.saturating_mul(2));
    for i in 0..count {
        if i > 0 {
            out.push(',');
        }
        out.push('?');
    }
    out
}

pub fn fetch_nsfw_verdicts_batch(
    conn: &Connection,
    shas: &[String],
) -> Result<HashMap<String, AssetNsfwVerdict>, AssetError> {
    let unique = unique_shas(shas);
    let mut out = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(BATCH_CHUNK_SIZE) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT cache_key, is_nsfw, level, score, source, updated_at \
             FROM media_nsfw_cache WHERE cache_key IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)? != 0,
                    r.get::<_, String>(2)?,
                    r.get::<_, f64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        for (key, is_nsfw, level, score, source, updated_raw) in rows {
            out.insert(
                key,
                AssetNsfwVerdict {
                    is_nsfw,
                    level,
                    score,
                    source,
                    updated_at: parse_rfc3339_utc(&updated_raw)?,
                },
            );
        }
    }
    Ok(out)
}

pub fn fetch_asset_tags_batch(
    conn: &Connection,
    shas: &[String],
) -> Result<HashMap<String, Vec<AssetTag>>, AssetError> {
    let unique = unique_shas(shas);
    let mut out: HashMap<String, Vec<AssetTag>> = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(BATCH_CHUNK_SIZE) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT sha256, category, tag, score FROM asset_tags \
             WHERE sha256 IN ({}) ORDER BY score DESC, tag ASC",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    AssetTag {
                        category: r.get(1)?,
                        tag: r.get(2)?,
                        score: r.get(3)?,
                    },
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        for (sha, tag) in rows {
            out.entry(sha).or_default().push(tag);
        }
    }
    Ok(out)
}

pub fn fetch_user_tags_batch(
    conn: &Connection,
    shas: &[String],
) -> Result<HashMap<String, Vec<AssetUserTag>>, AssetError> {
    let unique = unique_shas(shas);
    let mut out: HashMap<String, Vec<AssetUserTag>> = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(BATCH_CHUNK_SIZE) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT sha256, tag, state, updated_at FROM asset_user_tags \
             WHERE sha256 IN ({}) ORDER BY updated_at ASC, tag ASC",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        for (sha, tag, state_raw, updated_raw) in rows {
            out.entry(sha).or_default().push(AssetUserTag {
                tag,
                state: parse_user_tag_state(&state_raw)?,
                updated_at: parse_rfc3339_utc(&updated_raw)?,
            });
        }
    }
    Ok(out)
}

pub fn fetch_watermark_regions_batch(
    conn: &Connection,
    shas: &[String],
) -> Result<HashMap<String, Vec<WatermarkRegionRect>>, AssetError> {
    let unique = unique_shas(shas);
    let mut out = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(BATCH_CHUNK_SIZE) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT sha256, rects_json FROM asset_watermark_regions WHERE sha256 IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        for (sha, json) in rows {
            if !json.trim().is_empty() {
                out.insert(sha, serde_json::from_str(&json)?);
            }
        }
    }
    Ok(out)
}

pub fn fetch_watermark_candidates_batch(
    conn: &Connection,
    shas: &[String],
) -> Result<HashMap<String, Vec<WatermarkCandidateDto>>, AssetError> {
    let unique = unique_shas(shas);
    let mut out = HashMap::with_capacity(unique.len());
    for chunk in unique.chunks(BATCH_CHUNK_SIZE) {
        if chunk.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT sha256, candidates_json FROM asset_watermark_candidates WHERE sha256 IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        for (sha, json) in rows {
            if !json.trim().is_empty() {
                out.insert(sha, serde_json::from_str(&json)?);
            }
        }
    }
    Ok(out)
}

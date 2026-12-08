use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, Transaction, params};
use serde_json::Value;
use workbench_contracts::SavedColabTunnel;
use workbench_platform::files::blob_rel_path;
use workbench_platform::store::{StoreError, StudioStore};

use crate::error::CliError;
use crate::import_v1::ImportV1Report;
use crate::import_v1::db_runs_lora::{transfer_lora_tables, transfer_runs_and_batches};
use crate::import_v1::normalize::{
    extract_collection_indexes, normalize_palette_swatches_json, normalize_sha, strip_llm_secrets,
};

pub(crate) fn table_exists(conn: &Connection, table: &str) -> Result<bool, CliError> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(1) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![table],
        |r| r.get(0),
    )?;
    Ok(found > 0)
}

pub(crate) fn transfer_database(
    src: &Connection,
    dst: Option<&StudioStore>,
    workflows: &HashMap<String, Value>,
    imported_assets: &mut HashSet<String>,
    asset_sources: &mut Vec<(String, String)>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if let Some(store) = dst {
        store.with_write(|tx| {
            transfer_all_tables(
                src,
                Some(tx),
                workflows,
                imported_assets,
                asset_sources,
                report,
            )
            .map_err(|err| StoreError::InvalidData(err.to_string()))
        })?;
    } else {
        transfer_all_tables(src, None, workflows, imported_assets, asset_sources, report)?;
    }
    Ok(())
}

fn transfer_all_tables(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    workflows: &HashMap<String, Value>,
    imported_assets: &mut HashSet<String>,
    asset_sources: &mut Vec<(String, String)>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    transfer_assets(src, tx, imported_assets, asset_sources, report)?;
    transfer_vision_tables(src, tx, imported_assets, report)?;
    transfer_studio_tables(src, tx, report)?;
    transfer_runs_and_batches(src, tx, imported_assets, workflows, report)?;
    transfer_lora_tables(src, tx, imported_assets, report)?;
    Ok(())
}

fn transfer_assets(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    imported_assets: &mut HashSet<String>,
    asset_sources: &mut Vec<(String, String)>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if !table_exists(src, "assets")? {
        return Ok(());
    }
    let mut stmt = src.prepare(
        "SELECT sha256, source_path, width, height, mime_type, size_bytes, created_at, updated_at FROM assets",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            r.get::<_, i64>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
        ))
    })?;
    for row in rows {
        let (sha, source_path, w, h, mime, size, created, updated) = row?;
        let Some(valid_sha) = normalize_sha(&sha) else {
            report
                .warnings
                .push(format!("skipped invalid asset sha '{sha}'"));
            continue;
        };
        let rel = blob_rel_path(&valid_sha)?;
        imported_assets.insert(valid_sha.clone());
        asset_sources.push((valid_sha.clone(), source_path));
        if let Some(t) = tx {
            t.execute(
                "INSERT OR REPLACE INTO assets (sha256, rel_path, width, height, mime_type, size_bytes, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![valid_sha, rel, w, h, mime, size, created, updated],
            )?;
        }
        report.assets += 1;
    }
    Ok(())
}

fn transfer_vision_tables(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    imported_assets: &HashSet<String>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    transfer_simple_asset_table(
        src,
        tx,
        imported_assets,
        "vision_workspace",
        "SELECT sha256, added_at FROM vision_workspace",
        "INSERT OR REPLACE INTO vision_workspace (sha256, added_at) VALUES (?1, ?2)",
        &mut report.vision_workspace,
    )?;
    transfer_simple_asset_table(
        src,
        tx,
        imported_assets,
        "asset_character_colors",
        "SELECT sha256, colors_json, updated_at FROM asset_character_colors",
        "INSERT OR REPLACE INTO asset_character_colors (sha256, colors_json, updated_at) VALUES (?1, ?2, ?3)",
        &mut report.asset_character_colors,
    )?;
    transfer_simple_asset_table(
        src,
        tx,
        imported_assets,
        "asset_watermark_regions",
        "SELECT sha256, rects_json, updated_at FROM asset_watermark_regions",
        "INSERT OR REPLACE INTO asset_watermark_regions (sha256, rects_json, updated_at) VALUES (?1, ?2, ?3)",
        &mut report.asset_watermark_regions,
    )?;
    transfer_simple_asset_table(
        src,
        tx,
        imported_assets,
        "asset_watermark_candidates",
        "SELECT sha256, candidates_json, updated_at FROM asset_watermark_candidates",
        "INSERT OR REPLACE INTO asset_watermark_candidates (sha256, candidates_json, updated_at) VALUES (?1, ?2, ?3)",
        &mut report.asset_watermark_candidates,
    )?;
    transfer_tags_palettes_nsfw(src, tx, imported_assets, report)
}

fn transfer_tags_palettes_nsfw(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    imported_assets: &HashSet<String>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if table_exists(src, "asset_tags")? {
        let mut stmt = src.prepare("SELECT sha256, category, tag, score FROM asset_tags")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, f64>(3)?,
            ))
        })?;
        for row in rows {
            let (raw_sha, cat, tag, score) = row?;
            let Some(sha) = normalize_sha(&raw_sha) else {
                continue;
            };
            if !imported_assets.contains(&sha) {
                continue;
            }
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO asset_tags (sha256, category, tag, score) VALUES (?1, ?2, ?3, ?4)",
                    params![sha, cat, tag, score],
                )?;
            }
            report.asset_tags += 1;
        }
    }

    if table_exists(src, "asset_palettes")? {
        let mut stmt = src.prepare(
            "SELECT sha256, is_subject, coverage, average_hex, selected_average_hex, swatches, updated_at FROM asset_palettes",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, f64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
            ))
        })?;
        for row in rows {
            let (raw_sha, is_subj, cov, avg, sel_avg, swatches, updated) = row?;
            let Some(sha) = normalize_sha(&raw_sha) else {
                continue;
            };
            if !imported_assets.contains(&sha) {
                continue;
            }
            let norm_swatches = normalize_palette_swatches_json(&swatches);
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO asset_palettes \
                     (sha256, is_subject, coverage, average_hex, selected_average_hex, swatches_json, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![sha, is_subj, cov, avg, sel_avg, norm_swatches, updated],
                )?;
            }
            report.asset_palettes += 1;
        }
    }

    if table_exists(src, "media_nsfw_cache")? {
        let mut stmt = src.prepare(
            "SELECT cache_key, mtime_ns, size_bytes, is_nsfw, level, score, source, updated_at \
             FROM media_nsfw_cache ORDER BY updated_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, f64>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
            ))
        })?;
        for row in rows {
            let (raw_key, mtime, size, nsfw, level, score, source, updated) = row?;
            let key = normalize_nsfw_cache_key(&raw_key);
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO media_nsfw_cache \
                     (cache_key, mtime_ns, size_bytes, is_nsfw, level, score, source, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![key, mtime, size, nsfw, level, score, source, updated],
                )?;
            }
            report.media_nsfw_cache += 1;
        }
    }
    Ok(())
}

fn normalize_nsfw_cache_key(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix("asset:").unwrap_or(trimmed);
    normalize_sha(stripped).unwrap_or_else(|| trimmed.to_owned())
}

fn transfer_simple_asset_table(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    imported_assets: &HashSet<String>,
    table: &str,
    select_sql: &str,
    insert_sql: &str,
    counter: &mut usize,
) -> Result<(), CliError> {
    if !table_exists(src, table)? {
        return Ok(());
    }
    let mut stmt = src.prepare(select_sql)?;
    let col_count = stmt.column_count();
    let rows = stmt.query_map([], |r| {
        if col_count == 2 {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, None))
        } else {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                Some(r.get::<_, String>(2)?),
            ))
        }
    })?;
    for row in rows {
        let (raw_sha, col1, col2) = row?;
        let Some(sha) = normalize_sha(&raw_sha) else {
            continue;
        };
        if !imported_assets.contains(&sha) {
            continue;
        }
        if let Some(t) = tx {
            if let Some(c2) = col2 {
                t.execute(insert_sql, params![sha, col1, c2])?;
            } else {
                t.execute(insert_sql, params![sha, col1])?;
            }
        }
        *counter += 1;
    }
    Ok(())
}

fn transfer_studio_tables(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if table_exists(src, "studio_collections")? {
        let mut stmt = src.prepare(
            "SELECT id, title, active_scene_id, schema_version, revision, payload_json, created_at, updated_at FROM studio_collections",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
            ))
        })?;
        for row in rows {
            let (id, title, active_scene, ver, rev, payload_json, created, updated) = row?;
            let (wf_name, scene_count, char_lora) = extract_collection_indexes(&payload_json);
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO studio_collections \
                     (id, title, active_scene_id, workflow_name, scene_count, character_lora, schema_version, revision, payload_json, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![id, title, active_scene, wf_name, scene_count, char_lora, ver, rev, payload_json, created, updated],
                )?;
            }
            report.collections += 1;
        }
    }

    if table_exists(src, "studio_presets")? {
        let mut stmt = src.prepare(
            "SELECT id, name, kind, revision, payload_json, created_at, updated_at FROM studio_presets",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
            ))
        })?;
        for row in rows {
            let (id, name, kind, rev, payload, created, updated) = row?;
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO studio_presets \
                     (id, name, kind, revision, payload_json, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![id, name, kind, rev, payload, created, updated],
                )?;
            }
            report.presets += 1;
        }
    }

    if table_exists(src, "studio_kv")? {
        let mut stmt = src.prepare("SELECT key, value_json, updated_at FROM studio_kv")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (key, value_json, updated) = row?;
            import_studio_kv_row(tx, &key, &value_json, &updated, report)?;
        }
    }
    Ok(())
}

fn import_studio_kv_row(
    tx: Option<&Transaction<'_>>,
    key: &str,
    value_json: &str,
    updated: &str,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if key == "lint_rules" {
        if let Some(t) = tx {
            t.execute(
                "INSERT OR REPLACE INTO studio_lint_rules (id, payload_json, updated_at) VALUES (1, ?1, ?2)",
                params![value_json, updated],
            )?;
        }
        report.lint_rules_imported = true;
        return Ok(());
    }
    if let Some(rest) = key.strip_prefix("remote_model_catalog:") {
        let mut parts = rest.splitn(2, ':');
        let kind = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");
        if let Some(t) = tx {
            t.execute(
                "INSERT OR REPLACE INTO remote_model_catalogs (kind, target, payload_json, updated_at) VALUES (?1, ?2, ?3, ?4)",
                params![kind, target, value_json, updated],
            )?;
        }
        report.remote_model_catalogs += 1;
        return Ok(());
    }
    if key == "active_instance_url" {
        let valid_url = serde_json::from_str::<Option<String>>(value_json)
            .ok()
            .flatten()
            .is_some_and(|u| !u.trim().is_empty());
        if !valid_url {
            return Ok(());
        }
    }
    if key == "last_colab_tunnel"
        && serde_json::from_str::<Option<SavedColabTunnel>>(value_json)
            .ok()
            .flatten()
            .is_none()
    {
        return Ok(());
    }
    let (target_key, clean_json) = if matches!(key, "llm_settings" | "studio_llm_settings") {
        ("studio_llm_settings", strip_llm_secrets(value_json, report))
    } else {
        (key, value_json.to_owned())
    };
    if let Some(t) = tx {
        t.execute(
            "INSERT OR REPLACE INTO runtime_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)",
            params![target_key, clean_json, updated],
        )?;
    }
    report.runtime_state_entries += 1;
    Ok(())
}

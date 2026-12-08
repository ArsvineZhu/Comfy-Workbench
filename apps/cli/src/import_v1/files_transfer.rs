use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

use chrono::Utc;
use rusqlite::params;
use serde_json::{Map, Value};
use walkdir::WalkDir;
use workbench_platform::files::{blob_path, mask_path, validate_safe_slug, validate_sha256};
use workbench_platform::store::{StoreError, StudioStore};

use crate::error::CliError;
use crate::import_v1::ImportV1Report;

pub(crate) fn transfer_blobs_and_masks(
    legacy_dir: &Path,
    target_dir: &Path,
    dry_run: bool,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    let blobs_root = legacy_dir.join("assets").join("blobs");
    if blobs_root.is_dir() {
        for entry in WalkDir::new(&blobs_root).follow_links(false) {
            let entry = entry.map_err(|err| CliError::Io(std::io::Error::other(err)))?;
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str() else {
                continue;
            };
            let Ok(valid_sha) = validate_sha256(name) else {
                continue;
            };
            if !dry_run {
                let dest = blob_path(target_dir, valid_sha)?;
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent)?;
                }
                if !dest.exists() {
                    fs::copy(entry.path(), &dest)?;
                }
            }
            report.blobs_copied += 1;
        }
    }

    let masks_root = legacy_dir.join("assets").join("masks");
    if masks_root.is_dir() {
        for entry in WalkDir::new(&masks_root).max_depth(1).follow_links(false) {
            let entry = entry.map_err(|err| CliError::Io(std::io::Error::other(err)))?;
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str() else {
                continue;
            };
            let Some(stem) = name.strip_suffix(".png") else {
                continue;
            };
            let Ok(valid_sha) = validate_sha256(stem) else {
                continue;
            };
            if !dry_run {
                let dest = mask_path(target_dir, valid_sha)?;
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent)?;
                }
                if !dest.exists() {
                    fs::copy(entry.path(), &dest)?;
                }
            }
            report.masks_copied += 1;
        }
    }
    Ok(())
}

pub(crate) fn transfer_settings_json(
    legacy_dir: &Path,
    target_store: Option<&StudioStore>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    let settings_path = legacy_dir.join("settings.json");
    if !settings_path.is_file() {
        return Ok(());
    }
    let raw = fs::read_to_string(&settings_path)?;
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else {
        report
            .warnings
            .push("legacy settings.json is not a JSON object; skipped".to_owned());
        return Ok(());
    };

    let now = Utc::now().to_rfc3339();
    let mut clean_entries = Vec::new();
    for (key, value) in map {
        let lower = key.to_ascii_lowercase();
        if lower.contains("apikey")
            || lower.contains("api_key")
            || lower.contains("secret")
            || lower.contains("token")
        {
            report
                .redacted_secret_fields
                .push(format!("settings.json.{key}"));
            continue;
        }
        if let Some(text) = value.as_str() {
            clean_entries.push((key, text.trim().to_owned()));
        }
    }

    if let Some(store) = target_store {
        store.with_write(|tx| {
            for (k, v) in &clean_entries {
                tx.execute(
                    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
                    params![k, v, &now],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, StoreError>(())
        })?;
    }
    report.settings += clean_entries.len();
    Ok(())
}

pub(crate) fn unify_lora_projects_from_disk(
    legacy_dir: &Path,
    target_store: Option<&StudioStore>,
    imported_assets: &HashSet<String>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    let lora_root = legacy_dir.join("lora_projects");
    if !lora_root.is_dir() {
        return Ok(());
    }
    let now = Utc::now().to_rfc3339();

    for entry in fs::read_dir(&lora_root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let Some(dir_name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if validate_safe_slug(&dir_name).is_err() {
            report
                .warnings
                .push(format!("skipped unsafe lora_projects folder '{dir_name}'"));
            continue;
        }
        unify_single_lora_project(
            &dir_name,
            &entry.path(),
            &now,
            target_store,
            imported_assets,
            report,
        )?;
    }
    Ok(())
}

fn unify_single_lora_project(
    dir_name: &str,
    proj_dir: &Path,
    now: &str,
    target_store: Option<&StudioStore>,
    imported_assets: &HashSet<String>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    let toml_path = proj_dir.join("project.toml");
    let parsed_toml = if toml_path.is_file() {
        parse_flat_toml(&fs::read_to_string(&toml_path)?)
    } else {
        BTreeMap::new()
    };

    let preset = parsed_toml
        .get("preset")
        .and_then(Value::as_str)
        .unwrap_or("locon")
        .to_owned();
    let base_model = parsed_toml
        .get("base_model")
        .and_then(Value::as_str)
        .unwrap_or("waiIllustriousSDXL_v170.safetensors")
        .to_owned();
    let prediction_type = parsed_toml
        .get("prediction_type")
        .and_then(Value::as_str)
        .unwrap_or("eps")
        .to_owned();
    let trigger_word = parsed_toml
        .get("trigger_word")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let config_map: Map<String, Value> = parsed_toml.into_iter().collect();
    let config_json = serde_json::to_string(&Value::Object(config_map))?;

    let masks =
        load_watermark_masks_file(&proj_dir.join("03_reports").join("watermark_masks.json"));
    let exclusions = load_exclude_file(&proj_dir.join("03_reports").join("exclude.txt"));

    let Some(store) = target_store else {
        report.lora_masks_merged += masks
            .keys()
            .filter(|s| imported_assets.contains(*s))
            .count();
        report.lora_exclusions_merged += exclusions.len();
        return Ok(());
    };

    let mut merged_masks = 0_usize;
    let mut merged_exclusions = 0_usize;
    let mut created_project = false;
    store.with_write(|tx| {
        let existed: i64 = tx
            .query_row(
                "SELECT COUNT(1) FROM lora_projects WHERE name = ?1",
                params![dir_name],
                |r| r.get(0),
            )
            .map_err(StoreError::from)?;
        if existed == 0 {
            tx.execute(
                "INSERT INTO lora_projects \
                 (name, preset, base_model, prediction_type, trigger_word, config_json, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
                params![dir_name, &preset, &base_model, &prediction_type, &trigger_word, &config_json, now],
            )
            .map_err(StoreError::from)?;
            created_project = true;
        } else {
            tx.execute(
                "UPDATE lora_projects SET prediction_type = ?2, config_json = ?3, updated_at = ?4 WHERE name = ?1",
                params![dir_name, &prediction_type, &config_json, now],
            )
            .map_err(StoreError::from)?;
        }
        merged_masks = apply_lora_masks(tx, dir_name, now, &masks, imported_assets)?;
        merged_exclusions = apply_lora_exclusions(tx, dir_name, now, &exclusions)?;
        Ok::<_, StoreError>(())
    })?;
    if created_project {
        report.lora_projects += 1;
    }
    report.lora_masks_merged += merged_masks;
    report.lora_exclusions_merged += merged_exclusions;
    Ok(())
}

fn apply_lora_masks(
    tx: &rusqlite::Transaction<'_>,
    project_name: &str,
    now: &str,
    masks: &BTreeMap<String, String>,
    imported_assets: &HashSet<String>,
) -> Result<usize, StoreError> {
    let mut merged = 0_usize;
    for (sha, rects_json) in masks {
        if !imported_assets.contains(sha) {
            continue;
        }
        let updated = tx
            .execute(
                "UPDATE lora_project_items SET mask_rects_json = ?3, updated_at = ?4 \
                 WHERE project_name = ?1 AND sha256 = ?2",
                params![project_name, sha, rects_json, now],
            )
            .map_err(StoreError::from)?;
        if updated > 0 {
            merged += 1;
        }
    }
    Ok(merged)
}

fn apply_lora_exclusions(
    tx: &rusqlite::Transaction<'_>,
    project_name: &str,
    now: &str,
    exclusions: &[String],
) -> Result<usize, StoreError> {
    let mut merged = 0_usize;
    for excl in exclusions {
        if let Ok(valid_sha) = validate_sha256(excl) {
            merged += tx
                .execute(
                    "UPDATE lora_project_items SET excluded = 1, updated_at = ?3 \
                     WHERE project_name = ?1 AND sha256 = ?2",
                    params![project_name, valid_sha, now],
                )
                .map_err(StoreError::from)?;
        } else if let Some(group) = excl.split('/').next().filter(|s| !s.is_empty()) {
            merged += tx
                .execute(
                    "UPDATE lora_project_items SET excluded = 1, updated_at = ?3 \
                     WHERE project_name = ?1 AND (group_folder = ?2 OR sha256 = ?2)",
                    params![project_name, group, now],
                )
                .map_err(StoreError::from)?;
        }
    }
    Ok(merged)
}

fn load_watermark_masks_file(path: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(raw) = fs::read_to_string(path) else {
        return out;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return out;
    };
    let Some(masks) = val.get("masks").and_then(Value::as_object) else {
        return out;
    };
    for (sha, rects) in masks {
        if validate_sha256(sha).is_ok()
            && rects.as_array().is_some_and(|a| !a.is_empty())
            && let Ok(encoded) = serde_json::to_string(rects)
        {
            out.insert(sha.clone(), encoded);
        }
    }
    out
}

fn load_exclude_file(path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    raw.lines()
        .map(|line| line.split('#').next().unwrap_or("").trim())
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// Minimal flat TOML parser for legacy `project.toml` key/value pairs (strings, numbers, bools, string arrays).
fn parse_flat_toml(raw: &str) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('[') {
            continue;
        }
        let Some((raw_key, raw_val)) = trimmed.split_once('=') else {
            continue;
        };
        let key = raw_key.trim().trim_matches('"');
        let val_str = strip_inline_comment(raw_val).trim();
        if key.is_empty() || val_str.is_empty() {
            continue;
        }
        let parsed =
            if let Some(inner) = val_str.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                Value::String(inner.replace("\\\"", "\"").replace("\\\\", "\\"))
            } else if let Some(inner) = val_str
                .strip_prefix('\'')
                .and_then(|s| s.strip_suffix('\''))
            {
                Value::String(inner.to_owned())
            } else if val_str == "true" {
                Value::Bool(true)
            } else if val_str == "false" {
                Value::Bool(false)
            } else if let Ok(i) = val_str.parse::<i64>() {
                Value::from(i)
            } else if let Ok(f) = val_str.parse::<f64>() {
                Value::from(f)
            } else if val_str.starts_with('[') && val_str.ends_with(']') {
                serde_json::from_str::<Value>(val_str)
                    .unwrap_or_else(|_| Value::String(val_str.to_owned()))
            } else {
                Value::String(val_str.to_owned())
            };
        out.insert(key.to_owned(), parsed);
    }
    out
}

fn strip_inline_comment(raw: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in raw.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_double => escaped = true,
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            '#' if !in_double && !in_single => return &raw[..idx],
            _ => {}
        }
    }
    raw
}

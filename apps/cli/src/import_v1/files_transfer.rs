use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::Path;

use chrono::Utc;
use rusqlite::params;
use serde_json::{Map, Value};
use walkdir::WalkDir;
use workbench_platform::files::{sha256_file, validate_safe_slug};
use workbench_platform::store::{StoreError, StudioStore};

use crate::error::CliError;
use crate::import_v1::ImportV1Report;
use crate::import_v1::normalize::{normalize_sha, snake_to_camel, snake_to_camel_value};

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
    asset_sources: &[(String, String)],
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
            asset_sources,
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
    asset_sources: &[(String, String)],
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    let toml_path = proj_dir.join("project.toml");
    let parsed_toml = if toml_path.is_file() {
        parse_project_toml(&fs::read_to_string(&toml_path)?)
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
    let config_map: Map<String, Value> = parsed_toml
        .into_iter()
        .filter(|(k, _)| {
            !matches!(
                k.as_str(),
                "name" | "preset" | "base_model" | "prediction_type" | "trigger_word"
            )
        })
        .map(|(k, v)| (snake_to_camel(&k), snake_to_camel_value(v)))
        .collect();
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
        let (relpath_to_sha, filename_to_shas) = if exclusions.is_empty() {
            (HashMap::new(), HashMap::new())
        } else {
            build_project_raw_lookup(dir_name, proj_dir, asset_sources)
        };
        merged_exclusions = apply_lora_exclusions(
            tx,
            dir_name,
            now,
            &exclusions,
            &relpath_to_sha,
            &filename_to_shas,
        )?;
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

fn build_project_raw_lookup(
    project_name: &str,
    proj_dir: &Path,
    asset_sources: &[(String, String)],
) -> (HashMap<String, String>, HashMap<String, Vec<String>>) {
    let mut relpath_to_sha = HashMap::new();
    let mut filename_to_shas: HashMap<String, Vec<String>> = HashMap::new();

    let mut register = |rel_norm: &str, sha: String| {
        let clean = rel_norm.trim_start_matches('/').to_ascii_lowercase();
        if clean.is_empty() {
            return;
        }
        relpath_to_sha
            .entry(clean.clone())
            .or_insert_with(|| sha.clone());
        if let Some(name) = clean.rsplit('/').next().filter(|s| !s.is_empty()) {
            let list = filename_to_shas.entry(name.to_owned()).or_default();
            if !list.contains(&sha) {
                list.push(sha);
            }
        }
    };

    let marker = format!(
        "lora_projects/{}/01_raw/",
        project_name.to_ascii_lowercase()
    );
    let marker_slash = format!("/{marker}");
    for (sha, raw_source) in asset_sources {
        let norm = raw_source.trim().replace('\\', "/").to_ascii_lowercase();
        let rel = norm.strip_prefix(&marker).or_else(|| {
            norm.find(&marker_slash)
                .map(|idx| &norm[idx + marker_slash.len()..])
        });
        if let Some(rel_part) = rel {
            register(rel_part, sha.clone());
        }
    }

    let raw_dir = proj_dir.join("01_raw");
    if raw_dir.is_dir() {
        for entry in WalkDir::new(&raw_dir)
            .follow_links(false)
            .into_iter()
            .flatten()
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let Ok(rel) = entry.path().strip_prefix(&raw_dir) else {
                continue;
            };
            if let Ok(sha) = sha256_file(entry.path()) {
                let rel_norm = rel.to_string_lossy().replace('\\', "/");
                register(&rel_norm, sha);
            }
        }
    }

    (relpath_to_sha, filename_to_shas)
}

fn apply_lora_exclusions(
    tx: &rusqlite::Transaction<'_>,
    project_name: &str,
    now: &str,
    exclusions: &[String],
    relpath_to_sha: &HashMap<String, String>,
    filename_to_shas: &HashMap<String, Vec<String>>,
) -> Result<usize, StoreError> {
    let mut matched_shas = BTreeSet::new();
    for excl in exclusions {
        if let Some(valid_sha) = normalize_sha(excl) {
            matched_shas.insert(valid_sha);
            continue;
        }
        let mut norm = excl.trim().replace('\\', "/").to_ascii_lowercase();
        while let Some(stripped) = norm.strip_prefix("./") {
            norm = stripped.to_owned();
        }
        norm = norm.trim_start_matches('/').to_owned();
        if let Some(stripped) = norm.strip_prefix("01_raw/") {
            norm = stripped.to_owned();
        }
        if let Some(sha) = relpath_to_sha.get(&norm) {
            matched_shas.insert(sha.clone());
        } else if !norm.contains('/')
            && let Some(shas) = filename_to_shas.get(&norm)
        {
            for sha in shas {
                matched_shas.insert(sha.clone());
            }
        }
    }
    let mut merged = 0_usize;
    for sha in matched_shas {
        merged += tx
            .execute(
                "UPDATE lora_project_items SET excluded = 1, updated_at = ?3 \
                 WHERE project_name = ?1 AND sha256 = ?2",
                params![project_name, sha, now],
            )
            .map_err(StoreError::from)?;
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
        if let Some(valid_sha) = normalize_sha(sha)
            && rects.as_array().is_some_and(|a| !a.is_empty())
            && let Ok(encoded) = serde_json::to_string(rects)
        {
            out.insert(valid_sha, encoded);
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

/// Parse legacy `project.toml` into JSON values, supporting multi-line arrays and `[[quick_tag_groups]]`.
fn parse_project_toml(raw: &str) -> BTreeMap<String, Value> {
    let Ok(table) = toml::from_str::<toml::Table>(raw) else {
        return BTreeMap::new();
    };
    table
        .into_iter()
        .filter_map(|(key, val)| serde_json::to_value(val).ok().map(|json| (key, json)))
        .collect()
}

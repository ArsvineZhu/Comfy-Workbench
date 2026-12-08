use std::collections::{HashMap, HashSet};

use chrono::Utc;
use rusqlite::{Connection, Transaction, params};
use serde_json::Value;

use crate::error::CliError;
use crate::import_v1::ImportV1Report;
use crate::import_v1::db_transfer::table_exists;
use crate::import_v1::normalize::{
    normalize_batch_item_status, normalize_run_state, normalize_sha, resolve_imported_stage,
};

pub(crate) fn transfer_runs_and_batches(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    imported_assets: &HashSet<String>,
    workflows: &HashMap<String, Value>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    transfer_runs(src, tx, imported_assets, workflows, report)?;
    transfer_batches(src, tx, report)?;
    transfer_batch_items(src, tx, report)?;
    Ok(())
}

fn transfer_runs(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    imported_assets: &HashSet<String>,
    workflows: &HashMap<String, Value>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if !table_exists(src, "archived_runs")? {
        return Ok(());
    }
    let mut stmt = src.prepare(
        "SELECT submission_id, instance_kind, instance_name, workflow_id, state, created_at, updated_at, \
         title, positive, negative, documents_json, outputs_json, raw_json, params_json FROM archived_runs",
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
            r.get::<_, String>(7)?,
            r.get::<_, String>(8)?,
            r.get::<_, String>(9)?,
            r.get::<_, String>(10)?,
            r.get::<_, String>(11)?,
            r.get::<_, String>(12)?,
            r.get::<_, String>(13)?,
        ))
    })?;
    for row in rows {
        let (
            id,
            kind,
            name,
            wf,
            state,
            created,
            updated,
            title,
            pos,
            neg,
            docs,
            outputs_json,
            raw,
            params_json,
        ) = row?;
        let inst_url = extract_instance_url(&raw);
        let norm_state = normalize_run_state(&state);
        if let Some(t) = tx {
            t.execute(
                "INSERT OR REPLACE INTO runs \
                 (submission_id, instance_kind, instance_name, instance_url, workflow_id, state, title, positive, negative, documents_json, params_json, raw_json, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                params![id, kind, name, inst_url, wf, norm_state, title, pos, neg, docs, params_json, raw, created, updated],
            )?;
        }
        report.runs += 1;
        normalize_run_outputs(
            tx,
            &id,
            &wf,
            &inst_url,
            &outputs_json,
            imported_assets,
            workflows,
            report,
        )?;
    }
    Ok(())
}

fn transfer_batches(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if table_exists(src, "studio_batches")? {
        let mut batch_item_shapes: HashMap<String, (usize, String)> = HashMap::new();
        if table_exists(src, "studio_batch_items")? {
            let mut item_stmt = src.prepare("SELECT batch_id, id FROM studio_batch_items")?;
            let item_rows = item_stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for item_row in item_rows {
                let (batch_id, item_id) = item_row?;
                batch_item_shapes
                    .entry(batch_id)
                    .and_modify(|(count, _)| *count += 1)
                    .or_insert((1, item_id));
            }
        }
        let mut stmt = src.prepare(
            "SELECT id, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at FROM studio_batches",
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
                r.get::<_, String>(7)?,
            ))
        })?;
        for row in rows {
            let (id, coll_id, title, kind, name, url, created, updated) = row?;
            let is_single = coll_id.trim().is_empty()
                || batch_item_shapes
                    .get(&id)
                    .is_some_and(|(count, item_id)| *count == 1 && item_id == &id);
            let batch_kind = if is_single { "single" } else { "collection" };
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO batches \
                     (id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![id, batch_kind, coll_id, title, kind, name, url, created, updated],
                )?;
            }
            report.batches += 1;
        }
    }

    if table_exists(src, "studio_batch_workflows")? {
        let mut stmt =
            src.prepare("SELECT batch_id, name, workflow_json FROM studio_batch_workflows")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (batch_id, name, wf_json) = row?;
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO batch_workflows (batch_id, name, workflow_json) VALUES (?1, ?2, ?3)",
                    params![batch_id, name, wf_json],
                )?;
            }
            report.batch_workflows += 1;
        }
    }
    Ok(())
}

fn transfer_batch_items(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if !table_exists(src, "studio_batch_items")? {
        return Ok(());
    }
    let mut stmt = src.prepare(
        "SELECT id, batch_id, position, scene_id, title, workflow_name, request_json, seed, status, error, \
         expected_json, archived, attempts, next_at, missing_since, armed, cancel_requested FROM studio_batch_items",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, Option<i64>>(7)?,
            r.get::<_, String>(8)?,
            r.get::<_, String>(9)?,
            r.get::<_, Option<String>>(10)?,
            r.get::<_, i64>(11)?,
            r.get::<_, i64>(12)?,
            r.get::<_, f64>(13)?,
            r.get::<_, Option<f64>>(14)?,
            r.get::<_, i64>(15)?,
            r.get::<_, i64>(16)?,
        ))
    })?;
    for row in rows {
        let (
            id,
            batch_id,
            pos,
            scene_id,
            title,
            wf,
            req,
            seed,
            status,
            err,
            expected,
            archived,
            attempts,
            next_at,
            missing,
            armed,
            cancel_req,
        ) = row?;
        #[allow(clippy::cast_possible_truncation)]
        let next_ms = (next_at * 1000.0) as i64;
        #[allow(clippy::cast_possible_truncation)]
        let missing_ms = missing.map(|v| (v * 1000.0) as i64);
        let (norm_status, norm_err) = normalize_batch_item_status(&status, &err);
        if let Some(t) = tx {
            t.execute(
                "INSERT OR REPLACE INTO batch_items \
                 (id, batch_id, position, scene_id, title, workflow_name, request_json, seed, status, error, \
                  expected_json, archived, attempts, next_retry_at_ms, missing_since_ms, armed, cancel_requested) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
                params![id, batch_id, pos, scene_id, title, wf, req, seed, norm_status, norm_err, expected, archived, attempts, next_ms, missing_ms, armed, cancel_req],
            )?;
        }
        report.batch_items += 1;
    }
    Ok(())
}

fn extract_instance_url(raw_json: &str) -> String {
    serde_json::from_str::<Value>(raw_json)
        .ok()
        .and_then(|v| {
            v.get("instanceUrl")
                .or_else(|| v.get("instance_url"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .unwrap_or_default()
}

#[allow(clippy::too_many_arguments)]
fn normalize_run_outputs(
    tx: Option<&Transaction<'_>>,
    run_id: &str,
    workflow_id: &str,
    default_instance_url: &str,
    outputs_json: &str,
    imported_assets: &HashSet<String>,
    workflows: &HashMap<String, Value>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(outputs_json) else {
        return Ok(());
    };
    for (idx, item) in items.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let filename = obj
            .get("filename")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if filename.is_empty() {
            continue;
        }
        let node_id = obj
            .get("nodeExecutionId")
            .or_else(|| obj.get("node_execution_id"))
            .or_else(|| obj.get("node_id"))
            .or_else(|| obj.get("nodeId"))
            .and_then(|v| {
                v.as_str()
                    .map(ToOwned::to_owned)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            })
            .unwrap_or_else(|| "0".to_owned());
        let image_type = obj
            .get("type")
            .or_else(|| obj.get("imageType"))
            .or_else(|| obj.get("image_type"))
            .and_then(Value::as_str)
            .unwrap_or("output")
            .to_owned();
        let subfolder = obj
            .get("subfolder")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let stage = resolve_imported_stage(
            workflows,
            workflow_id,
            obj.get("stage").and_then(Value::as_str),
            &node_id,
            &image_type,
        );
        let asset_sha = obj
            .get("assetSha256")
            .or_else(|| obj.get("localSha256"))
            .or_else(|| obj.get("sha256"))
            .and_then(Value::as_str)
            .and_then(normalize_sha)
            .filter(|sha| imported_assets.contains(sha));
        if asset_sha.is_some() {
            report.run_outputs_linked += 1;
        }
        let inst_url = obj
            .get("instanceUrl")
            .and_then(Value::as_str)
            .unwrap_or(default_instance_url)
            .to_owned();

        let pos = i64::try_from(idx).unwrap_or(0);
        if let Some(t) = tx {
            t.execute(
                "INSERT OR REPLACE INTO run_outputs \
                 (run_id, position, node_execution_id, image_type, filename, subfolder, stage, asset_sha256, instance_url) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![run_id, pos, node_id, image_type, filename, subfolder, stage, asset_sha, inst_url],
            )?;
        }
        report.run_outputs += 1;
    }
    Ok(())
}

pub(crate) fn transfer_lora_tables(
    src: &Connection,
    tx: Option<&Transaction<'_>>,
    imported_assets: &HashSet<String>,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    if table_exists(src, "lora_projects")? {
        let mut stmt = src.prepare(
            "SELECT name, preset, base_model, trigger_word, created_at, updated_at FROM lora_projects",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })?;
        for row in rows {
            let (name, preset, base_model, trigger, created, updated) = row?;
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO lora_projects \
                     (name, preset, base_model, prediction_type, trigger_word, config_json, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, 'eps', ?4, '{}', ?5, ?6)",
                    params![name, preset, base_model, trigger, created, updated],
                )?;
            }
            report.lora_projects += 1;
        }
    }

    if table_exists(src, "lora_project_items")? {
        let mut stmt = src.prepare(
            "SELECT project_name, sha256, group_folder, caption_override, excluded, updated_at FROM lora_project_items",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
            ))
        })?;
        let now = Utc::now().to_rfc3339();
        for row in rows {
            let (proj, raw_sha, group, caption, excluded, updated) = row?;
            let Some(sha) = normalize_sha(&raw_sha) else {
                continue;
            };
            if !imported_assets.contains(&sha) {
                continue;
            }
            let ts = if updated.is_empty() {
                now.clone()
            } else {
                updated
            };
            if let Some(t) = tx {
                t.execute(
                    "INSERT OR REPLACE INTO lora_project_items \
                     (project_name, sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6)",
                    params![proj, sha, group, caption, excluded, ts],
                )?;
            }
            report.lora_project_items += 1;
        }
    }
    Ok(())
}

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::http::header::IF_MATCH;
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::Value;
use workbench_contracts::{
    CollectionSummary, DeleteResourceResponse, DomainEvent, ErrorCode, ExportCollectionsPayload,
    ImportCollectionsPayload, ResourceKind, ResourceRef, Sensitivity, WorkflowCompileRequest,
    WorkflowSummary,
};
use workbench_core::AppServices;
use workbench_platform::files::validate_safe_slug;
use workbench_workflows::{
    CollectionBundle, CompileOptions, CompiledScenePrompt, CompiledWorkflow, ImportBundleResult,
    ImportCollisionStrategy, PresetSummary, PromptBasePreset, PromptCollection, StoredCollection,
    StoredPreset, WorkflowSchema, build_workflow_schema_with_profiles, compile_workflow,
    summarize_workflow,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_meta_read};
use crate::routes_generation::resolve_target;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevisionQuery {
    expected_revision: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowSchemaQuery {
    instance: Option<String>,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/workflows", get(list_workflows))
        .route("/api/workflows/{name}/schema", get(workflow_schema))
        .route(
            "/api/workflows/{name}/compile",
            post(compile_workflow_route),
        )
        .route(
            "/api/studio/collections",
            get(list_collections).post(create_collection),
        )
        .route("/api/studio/collections/export", post(export_collections))
        .route("/api/studio/collections/import", post(import_collections))
        .route(
            "/api/studio/collections/{id}",
            get(get_collection)
                .put(update_collection)
                .delete(delete_collection),
        )
        .route(
            "/api/studio/collections/{id}/scenes/{scene_id}/compile",
            post(compile_scene_route),
        )
        .route("/api/studio/presets", get(list_presets).post(create_preset))
        .route(
            "/api/studio/presets/{id}",
            get(get_preset).put(update_preset).delete(delete_preset),
        )
}

pub(crate) fn discover_workflow_files(services: &AppServices) -> BTreeMap<String, PathBuf> {
    let mut found = BTreeMap::new();
    let Some(repo_root) = services.repo_root.as_ref() else {
        return found;
    };
    for rel in &services.manifest.sync.workflows {
        let path = repo_root.join(rel);
        if path.is_file()
            && let Some(name) = path.file_name().and_then(|s| s.to_str())
        {
            found.insert(name.to_owned(), path);
        }
    }
    if let Some(dir) = services.workflows_dir()
        && let Ok(entries) = fs::read_dir(dir)
    {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && path.extension().is_some_and(|e| e == "json")
                && let Some(name) = path.file_name().and_then(|s| s.to_str())
            {
                found.entry(name.to_owned()).or_insert(path);
            }
        }
    }
    found
}

pub(crate) fn load_workflow_json(services: &AppServices, name: &str) -> ApiResult<(String, Value)> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ApiResponseError::bad_request(
            "workflow name must not be empty",
        ));
    }
    let stem = trimmed.strip_suffix(".json").unwrap_or(trimmed);
    let _ = validate_safe_slug(stem)?;
    let canonical = if std::path::Path::new(trimmed)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("json"))
    {
        trimmed.to_owned()
    } else {
        format!("{trimmed}.json")
    };
    let files = discover_workflow_files(services);
    let path = files
        .get(&canonical)
        .or_else(|| files.get(trimmed))
        .ok_or_else(|| ApiResponseError::not_found(format!("workflow '{trimmed}'")))?;
    let raw = fs::read_to_string(path).map_err(|err| {
        ApiResponseError::new(
            ErrorCode::InternalError,
            format!("failed to read workflow '{canonical}': {err}"),
        )
    })?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
        ApiResponseError::new(
            ErrorCode::InternalError,
            format!("invalid workflow JSON '{canonical}': {err}"),
        )
    })?;
    Ok((canonical, parsed))
}

async fn list_workflows(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<WorkflowSummary>>> {
    require_meta_read(&principal)?;
    let mut out = Vec::new();
    for (name, path) in discover_workflow_files(&state.services) {
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Ok(summary) = summarize_workflow(&name, &parsed, None) {
            out.push(summary);
        }
    }
    Ok(Json(out))
}

fn discover_calibration_profiles(services: &AppServices) -> Vec<String> {
    let mut dirs = vec![services.data_dir.join("color_profiles")];
    if let Some(root) = services.repo_root.as_ref() {
        dirs.push(
            root.join("custom_nodes")
                .join("ComfyUI-Prompt-IDE")
                .join("prompt_ide")
                .join("color_profiles"),
        );
    }
    let mut names = BTreeSet::new();
    for dir in dirs {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file()
                    && path.extension().is_some_and(|e| e == "json")
                    && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
                {
                    let trimmed = stem.trim();
                    if !trimmed.is_empty() {
                        names.insert(trimmed.to_owned());
                    }
                }
            }
        }
    }
    names.into_iter().collect()
}

async fn workflow_schema(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Query(query): Query<WorkflowSchemaQuery>,
) -> ApiResult<Json<WorkflowSchema>> {
    require_meta_read(&principal)?;
    let (canonical, wf) = load_workflow_json(&state.services, &name)?;
    let empty_state = BTreeMap::new();
    let profiles = discover_calibration_profiles(&state.services);
    let target = resolve_target(&state, &principal, query.instance.as_deref()).await;
    let object_info = state
        .services
        .generation
        .comfy_client()
        .object_info_with_timeout(&target.url, Duration::from_secs(2))
        .await
        .ok();
    Ok(Json(build_workflow_schema_with_profiles(
        &canonical,
        &wf,
        &empty_state,
        None,
        object_info.as_ref(),
        Some(&profiles),
    )?))
}

async fn compile_workflow_route(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(req): Json<WorkflowCompileRequest>,
) -> ApiResult<Json<CompiledWorkflow>> {
    require_meta_read(&principal)?;
    let (_, wf) = load_workflow_json(&state.services, &name)?;
    let compiled = compile_workflow(
        &wf,
        &CompileOptions {
            positive: req.positive,
            negative: req.negative,
            overrides: req.overrides,
            random_seed: req.random_seed,
            random_seed_value: req.seed,
            normalize: true,
        },
        None,
    )?;
    Ok(Json(compiled))
}

async fn list_collections(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<CollectionSummary>>> {
    Ok(Json(state.services.workflows.list_collections(&principal)?))
}

async fn create_collection(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(collection): Json<PromptCollection>,
) -> ApiResult<Json<StoredCollection>> {
    let stored = state
        .services
        .workflows
        .put_collection(&principal, &collection, None, true)?;
    emit_collection_updated(&state.services, &stored);
    Ok(Json(stored))
}

async fn get_collection(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<StoredCollection>> {
    Ok(Json(
        state.services.workflows.get_collection(&principal, &id)?,
    ))
}

async fn update_collection(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
    Query(query): Query<RevisionQuery>,
    headers: HeaderMap,
    Json(mut collection): Json<PromptCollection>,
) -> ApiResult<Json<StoredCollection>> {
    if collection.id.trim().is_empty() {
        collection.id = id;
    } else if collection.id != id {
        return Err(ApiResponseError::bad_request(
            "path collection id does not match body id",
        ));
    }
    let expected = resolve_expected_revision(query.expected_revision.as_deref(), &headers);
    let stored = state.services.workflows.put_collection(
        &principal,
        &collection,
        expected.as_deref(),
        false,
    )?;
    emit_collection_updated(&state.services, &stored);
    Ok(Json(stored))
}

async fn delete_collection(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<DeleteResourceResponse>> {
    state
        .services
        .workflows
        .delete_collection(&principal, &id)?;
    Ok(Json(DeleteResourceResponse {
        ok: true,
        deleted: true,
        id,
    }))
}

async fn compile_scene_route(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, scene_id)): Path<(String, String)>,
) -> ApiResult<Json<CompiledScenePrompt>> {
    Ok(Json(state.services.workflows.compile_scene_prompt(
        &principal,
        &id,
        Some(&scene_id),
    )?))
}

async fn export_collections(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<ExportCollectionsPayload>,
) -> ApiResult<Json<CollectionBundle>> {
    Ok(Json(state.services.workflows.export_bundle(
        &principal,
        &payload.preset_ids,
        &payload.collection_ids,
    )?))
}

async fn import_collections(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<ImportCollectionsPayload>,
) -> ApiResult<Json<ImportBundleResult>> {
    let strategy = match payload.collisions.trim().to_ascii_lowercase().as_str() {
        "copy" => ImportCollisionStrategy::Copy,
        "skip" => ImportCollisionStrategy::Skip,
        other => {
            return Err(ApiResponseError::bad_request(format!(
                "invalid collisions strategy '{other}': expected 'copy' or 'skip'"
            )));
        }
    };
    Ok(Json(state.services.workflows.import_bundle(
        &principal,
        &payload.bundle,
        strategy,
    )?))
}

async fn list_presets(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<PresetSummary>>> {
    Ok(Json(state.services.workflows.list_presets(&principal)?))
}

async fn create_preset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(preset): Json<PromptBasePreset>,
) -> ApiResult<Json<StoredPreset>> {
    Ok(Json(
        state
            .services
            .workflows
            .put_preset(&principal, &preset, None, true)?,
    ))
}

async fn get_preset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<StoredPreset>> {
    Ok(Json(state.services.workflows.get_preset(&principal, &id)?))
}

async fn update_preset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
    Query(query): Query<RevisionQuery>,
    headers: HeaderMap,
    Json(mut preset): Json<PromptBasePreset>,
) -> ApiResult<Json<StoredPreset>> {
    if preset.id.trim().is_empty() {
        preset.id = id;
    } else if preset.id != id {
        return Err(ApiResponseError::bad_request(
            "path preset id does not match body id",
        ));
    }
    let expected = resolve_expected_revision(query.expected_revision.as_deref(), &headers);
    Ok(Json(state.services.workflows.put_preset(
        &principal,
        &preset,
        expected.as_deref(),
        false,
    )?))
}

async fn delete_preset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<DeleteResourceResponse>> {
    state.services.workflows.delete_preset(&principal, &id)?;
    Ok(Json(DeleteResourceResponse {
        ok: true,
        deleted: true,
        id,
    }))
}

fn resolve_expected_revision(query_rev: Option<&str>, headers: &HeaderMap) -> Option<String> {
    if let Some(rev) = query_rev.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(rev.to_owned());
    }
    headers
        .get(IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_matches('"').to_owned())
        .filter(|s| !s.is_empty())
}

pub(crate) fn emit_collection_updated(services: &AppServices, stored: &StoredCollection) {
    services.events.publish(
        Some(ResourceRef {
            kind: ResourceKind::Collection,
            id: stored.collection.id.clone(),
        }),
        Sensitivity::UserContent,
        DomainEvent::CollectionUpdated {
            collection_id: stored.collection.id.clone(),
            revision: stored.revision.clone(),
            updated_at: stored.updated_at,
        },
    );
}

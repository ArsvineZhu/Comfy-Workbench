use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::http::header::IF_MATCH;
use axum::routing::{get, post};
use serde::Deserialize;
use workbench_contracts::{
    CollectionSummary, DeleteResourceResponse, ExportCollectionsPayload, ImportCollectionsPayload,
    WorkflowCompileRequest, WorkflowSummary,
};
use workbench_workflows::{
    CollectionBundle, CompileOptions, CompiledScenePrompt, CompiledWorkflow, ImportBundleResult,
    ImportCollisionStrategy, PresetSummary, PromptBasePreset, PromptCollection, StoredCollection,
    StoredPreset, WorkflowSchema, compile_workflow,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_meta_read};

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

async fn list_workflows(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<WorkflowSummary>>> {
    Ok(Json(
        state.services.workflow_catalog.list_summaries(&principal)?,
    ))
}

async fn workflow_schema(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Query(query): Query<WorkflowSchemaQuery>,
) -> ApiResult<Json<WorkflowSchema>> {
    Ok(Json(
        state
            .services
            .workflow_schema(&principal, &name, query.instance.as_deref(), true)
            .await?,
    ))
}

async fn compile_workflow_route(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(req): Json<WorkflowCompileRequest>,
) -> ApiResult<Json<CompiledWorkflow>> {
    require_meta_read(&principal)?;
    let (_, wf) = state.services.workflow_catalog.load_workflow_json(&name)?;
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
    state.services.emit_collection_updated(&stored);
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
    state.services.emit_collection_updated(&stored);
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

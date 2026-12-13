use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use serde::Deserialize;
use workbench_contracts::{
    AddMediaToVisionResponse, DeleteMediaFileResponse, Principal, StageOutputPayload,
    StageOutputResponse, StudioMediaListResponse, StudioMediaMetadataResponse,
    StudioMediaModelsResponse, SyncMediaPayload, SyncMediaResponse, UploadMediaResponse,
    VisionImportPayload,
};
use workbench_generation::ListStudioMediaParams;

use crate::error::ApiResult;
use crate::middleware::{ApiState, AuthPrincipal};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaImagesQuery {
    #[serde(default = "default_output")]
    scope: String,
    #[serde(default)]
    q: String,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
    #[serde(default = "default_all")]
    source: String,
    instance: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaPathQuery {
    #[serde(default = "default_output")]
    scope: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    sha256: String,
    instance: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaModelsQuery {
    #[serde(default = "default_lora")]
    kind: String,
    #[serde(default)]
    q: String,
    instance: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadMediaQuery {
    instance: Option<String>,
}

fn default_output() -> String {
    "output".to_owned()
}

fn default_all() -> String {
    "all".to_owned()
}

fn default_lora() -> String {
    "lora".to_owned()
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/studio/media/images", get(list_media_images))
        .route("/api/studio/media/remote-view", get(remote_media_view))
        .route("/api/studio/media/metadata", get(get_media_metadata))
        .route("/api/studio/media/file", delete(delete_media_file))
        .route("/api/studio/media/stage-output", post(stage_output))
        .route(
            "/api/studio/media/upload",
            post(upload_media).layer(DefaultBodyLimit::max(crate::MAX_IMAGE_UPLOAD_BYTES)),
        )
        .route("/api/studio/media/sync", post(sync_media))
        .route("/api/studio/media/vision", post(add_media_to_vision))
        .route("/api/studio/media/models", get(list_media_models))
}

async fn resolve_target(
    state: &ApiState,
    principal: &Principal,
    instance: Option<&str>,
) -> ApiResult<String> {
    Ok(state
        .services
        .resolve_agent_scoped_target(principal, instance)
        .await?
        .url)
}

async fn list_media_images(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaImagesQuery>,
) -> ApiResult<Json<StudioMediaListResponse>> {
    let url = resolve_target(&state, &principal, query.instance.as_deref()).await?;
    Ok(Json(
        state
            .services
            .generation
            .list_studio_media_images(
                &principal,
                Some(url.as_str()),
                &ListStudioMediaParams {
                    scope: query.scope,
                    q: query.q,
                    offset: query.offset,
                    limit: query.limit,
                    source: query.source,
                    instance: query.instance,
                },
            )
            .await?,
    ))
}

async fn remote_media_view(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaPathQuery>,
) -> ApiResult<Response> {
    let url = resolve_target(&state, &principal, query.instance.as_deref()).await?;
    let (bytes, mime) = state
        .services
        .generation
        .remote_studio_media_view(&principal, &url, &query.scope, &query.path)
        .await?;
    let mut resp = (StatusCode::OK, bytes).into_response();
    if let Ok(ct) = HeaderValue::from_str(&mime) {
        resp.headers_mut().insert(CONTENT_TYPE, ct);
    }
    resp.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=60"),
    );
    Ok(resp)
}

async fn get_media_metadata(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaPathQuery>,
) -> ApiResult<Json<StudioMediaMetadataResponse>> {
    let url = if query.sha256.trim().is_empty() {
        Some(resolve_target(&state, &principal, query.instance.as_deref()).await?)
    } else {
        None
    };
    Ok(Json(
        state
            .services
            .generation
            .get_studio_media_metadata(
                &principal,
                url.as_deref(),
                &query.scope,
                &query.path,
                &query.sha256,
            )
            .await?,
    ))
}

async fn delete_media_file(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaPathQuery>,
) -> ApiResult<Json<DeleteMediaFileResponse>> {
    let local_root = state
        .services
        .local_overrides
        .local
        .comfy_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from);
    Ok(Json(state.services.generation.delete_studio_media_file(
        &principal,
        local_root.as_deref(),
        &query.scope,
        &query.path,
        &query.sha256,
    )?))
}

async fn stage_output(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<StageOutputPayload>,
) -> ApiResult<Json<StageOutputResponse>> {
    let url = resolve_target(&state, &principal, payload.instance.as_deref()).await?;
    Ok(Json(
        state
            .services
            .generation
            .stage_studio_output(&principal, &url, payload)
            .await?,
    ))
}

async fn upload_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<UploadMediaQuery>,
    body: Bytes,
) -> ApiResult<Json<UploadMediaResponse>> {
    let url = resolve_target(&state, &principal, query.instance.as_deref()).await?;
    Ok(Json(
        state
            .services
            .generation
            .upload_studio_media_bytes(&principal, Some(url.as_str()), body.to_vec())
            .await?,
    ))
}

async fn sync_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<SyncMediaPayload>>,
) -> ApiResult<Json<SyncMediaResponse>> {
    let req = payload.map(|Json(p)| p).unwrap_or_default();
    let url = resolve_target(&state, &principal, req.instance.as_deref()).await?;
    Ok(Json(
        state
            .services
            .generation
            .sync_studio_media(&principal, &url, req)
            .await?,
    ))
}

async fn add_media_to_vision(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<VisionImportPayload>,
) -> ApiResult<Json<AddMediaToVisionResponse>> {
    let comfy_url = if payload
        .sha256
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        None
    } else {
        Some(resolve_target(&state, &principal, payload.instance.as_deref()).await?)
    };
    let summary = state
        .services
        .generation
        .import_studio_media_to_vision_asset(&principal, comfy_url.as_deref(), &payload)
        .await?;
    let asset = state.services.assets.sign_summary(&principal, summary)?;
    Ok(Json(AddMediaToVisionResponse { asset }))
}

async fn list_media_models(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaModelsQuery>,
) -> ApiResult<Json<StudioMediaModelsResponse>> {
    let url = resolve_target(&state, &principal, query.instance.as_deref()).await?;
    Ok(Json(
        state
            .services
            .generation
            .list_studio_media_models(
                &principal,
                Some(url.as_str()),
                &state.services.manifest.models,
                &query.kind,
                &query.q,
            )
            .await?,
    ))
}

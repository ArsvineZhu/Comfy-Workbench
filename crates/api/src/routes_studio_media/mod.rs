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
    AddMediaToVisionResponse, DeleteMediaFileResponse, StageOutputPayload, StageOutputResponse,
    StudioMediaListResponse, StudioMediaMetadataResponse, StudioMediaModelsResponse,
    SyncMediaPayload, SyncMediaResponse, UploadMediaResponse, VisionImportPayload,
};
use workbench_core::ListStudioMediaParams;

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
struct MediaMetadataQuery {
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
struct DeleteMediaQuery {
    #[serde(default = "default_output")]
    scope: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    sha256: String,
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteViewQuery {
    #[serde(default = "default_output")]
    scope: String,
    #[serde(default)]
    path: String,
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

async fn list_media_images(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaImagesQuery>,
) -> ApiResult<Json<StudioMediaListResponse>> {
    Ok(Json(
        state
            .services
            .list_studio_media_images(
                &principal,
                ListStudioMediaParams {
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
    Query(query): Query<RemoteViewQuery>,
) -> ApiResult<Response> {
    let (bytes, mime) = state
        .services
        .remote_studio_media_view(
            &principal,
            &query.scope,
            &query.path,
            query.instance.as_deref(),
        )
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
    Query(query): Query<MediaMetadataQuery>,
) -> ApiResult<Json<StudioMediaMetadataResponse>> {
    Ok(Json(
        state
            .services
            .get_studio_media_metadata(
                &principal,
                &query.scope,
                &query.path,
                &query.sha256,
                query.instance.as_deref(),
            )
            .await?,
    ))
}

async fn delete_media_file(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<DeleteMediaQuery>,
) -> ApiResult<Json<DeleteMediaFileResponse>> {
    Ok(Json(state.services.delete_studio_media_file(
        &principal,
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
    Ok(Json(
        state
            .services
            .stage_studio_output(&principal, payload)
            .await?,
    ))
}

async fn upload_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<UploadMediaQuery>,
    body: Bytes,
) -> ApiResult<Json<UploadMediaResponse>> {
    Ok(Json(
        state
            .services
            .upload_studio_media_bytes(&principal, body.to_vec(), query.instance.as_deref())
            .await?,
    ))
}

async fn sync_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<SyncMediaPayload>>,
) -> ApiResult<Json<SyncMediaResponse>> {
    let req = payload.map(|Json(p)| p).unwrap_or_default();
    Ok(Json(
        state.services.sync_studio_media(&principal, req).await?,
    ))
}

async fn add_media_to_vision(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<VisionImportPayload>,
) -> ApiResult<Json<AddMediaToVisionResponse>> {
    Ok(Json(
        state
            .services
            .add_studio_media_to_vision(&principal, payload)
            .await?,
    ))
}

async fn list_media_models(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaModelsQuery>,
) -> ApiResult<Json<StudioMediaModelsResponse>> {
    Ok(Json(
        state
            .services
            .list_studio_media_models(&principal, &query.kind, &query.q, query.instance.as_deref())
            .await?,
    ))
}

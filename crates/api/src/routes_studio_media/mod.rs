mod helpers;
mod transfer;

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use serde::Deserialize;
use serde_json::Value;
use workbench_contracts::{
    AccessLevel, DeleteMediaFileResponse, Principal, ResourceKind, StudioMediaItem,
    StudioMediaListResponse, StudioMediaMetadataResponse, StudioMediaModelsResponse,
    StudioModelOption,
};
use workbench_generation::extract_history_outputs;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_meta_read, require_owner};
use crate::routes_generation::resolve_target;
use crate::routes_studio_media::helpers::{
    build_remote_view_url, ext_for_mime, extract_comfy_model_names, extract_png_text_chunks,
    normalize_remote_view_scope, normalize_scope, split_rel_media_path, validate_safe_rel_path,
};

pub(crate) const SIGNED_TTL: Duration = Duration::from_mins(15);
const REMOTE_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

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
    #[serde(default)]
    refresh: String,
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
    #[serde(default)]
    refresh: String,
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
        .route(
            "/api/studio/media/stage-output",
            post(transfer::stage_output),
        )
        .route("/api/studio/media/upload", post(transfer::upload_media))
        .route("/api/studio/media/sync", post(transfer::sync_media))
        .route(
            "/api/studio/media/vision",
            post(transfer::add_media_to_vision),
        )
        .route("/api/studio/media/models", get(list_media_models))
}

async fn list_media_images(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaImagesQuery>,
) -> ApiResult<Json<StudioMediaListResponse>> {
    let _ = &query.refresh;
    let scope_clean = normalize_scope(&query.scope)?;
    let source = query.source.trim().to_ascii_lowercase();
    let needle = query.q.trim().to_ascii_lowercase();
    let limit = query.limit.unwrap_or(60).clamp(1, 200);

    let mut items = Vec::new();
    if source == "all" || source == "stored" {
        collect_stored_items(&state, &principal, scope_clean, &needle, &mut items)?;
    }

    let mut active_instance_url = None;
    if principal.is_owner() && (source == "all" || source == "remote") && scope_clean == "output" {
        let target = resolve_target(&state, &principal, query.instance.as_deref()).await;
        active_instance_url = Some(target.url.clone());
        collect_remote_history_items(
            &state,
            &target.url,
            query.instance.as_deref(),
            &needle,
            &mut items,
        )
        .await;
    }

    let total = items.len();
    let sliced: Vec<StudioMediaItem> = items.into_iter().skip(query.offset).take(limit).collect();
    let has_more = query.offset.saturating_add(sliced.len()) < total;

    Ok(Json(StudioMediaListResponse {
        items: sliced,
        total,
        offset: query.offset,
        limit,
        has_more,
        scope: scope_clean.to_owned(),
        source,
        instance_url: if principal.is_owner() {
            active_instance_url
        } else {
            None
        },
    }))
}

async fn remote_media_view(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<RemoteViewQuery>,
) -> ApiResult<Response> {
    require_owner(&principal)?;
    let scope = normalize_remote_view_scope(&query.scope)?;
    let (subfolder, filename) = split_rel_media_path(&query.path)?;
    let target = resolve_target(&state, &principal, query.instance.as_deref()).await;
    let (bytes, mime) = state
        .services
        .generation
        .comfy_client()
        .download_view(&target.url, &filename, &subfolder, scope)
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

fn collect_stored_items(
    state: &ApiState,
    principal: &Principal,
    scope_clean: &str,
    needle: &str,
    out: &mut Vec<StudioMediaItem>,
) -> ApiResult<()> {
    let assets = state.services.assets.list_summaries(principal, false)?;
    for asset in assets {
        if !needle.is_empty() && !asset.sha256.to_ascii_lowercase().contains(needle) {
            continue;
        }
        let is_nsfw = asset.nsfw.as_ref().is_some_and(|v| v.is_nsfw);
        let scope = state.services.auth.check_access(
            principal,
            ResourceKind::Asset,
            &asset.sha256,
            AccessLevel::Read,
        )?;
        let can_view = scope.can_read_image_bytes(is_nsfw);
        let (media_url, thumb_url) = if can_view {
            let blob = state.services.signer.sign_media_path(
                &format!("/api/media/blob/{}", asset.sha256),
                &asset.sha256,
                scope.media_policy,
                SIGNED_TTL,
            )?;
            let thumb = state.services.signer.sign_media_path(
                &format!("/api/media/thumb/{}", asset.sha256),
                &asset.sha256,
                scope.media_policy,
                SIGNED_TTL,
            )?;
            (Some(blob), Some(thumb))
        } else {
            (None, None)
        };
        let short = &asset.sha256[..12.min(asset.sha256.len())];
        let ext = ext_for_mime(&asset.mime_type);
        out.push(StudioMediaItem {
            source: "stored".to_owned(),
            scope: scope_clean.to_owned(),
            name: format!("{short}.{ext}"),
            path: None,
            sha256: Some(asset.sha256),
            width: asset.width,
            height: asset.height,
            mime_type: asset.mime_type,
            is_nsfw,
            redacted: !can_view,
            media_url,
            thumb_url,
            updated_at: asset.updated_at.to_rfc3339(),
        });
    }
    Ok(())
}

async fn collect_remote_history_items(
    state: &ApiState,
    base_url: &str,
    requested_instance: Option<&str>,
    needle: &str,
    out: &mut Vec<StudioMediaItem>,
) {
    let url = format!("{}/history", base_url.trim_end_matches('/'));
    let Ok(resp) = state
        .services
        .network
        .loopback()
        .get(&url)
        .timeout(REMOTE_PROBE_TIMEOUT)
        .send()
        .await
    else {
        return;
    };
    if !resp.status().is_success() {
        return;
    }
    let Ok(Value::Object(map)) = resp.json::<Value>().await else {
        return;
    };
    let mut seen = BTreeSet::new();
    for entry in map.values() {
        for output in extract_history_outputs(entry) {
            let rel = if output.subfolder.is_empty() {
                output.filename.clone()
            } else {
                format!("{}/{}", output.subfolder, output.filename)
            };
            if !seen.insert(rel.clone()) {
                continue;
            }
            if !needle.is_empty() && !rel.to_ascii_lowercase().contains(needle) {
                continue;
            }
            let view_url = build_remote_view_url(&output.image_type, &rel, requested_instance);
            out.push(StudioMediaItem {
                source: "remote".to_owned(),
                scope: output.image_type,
                name: output.filename,
                path: Some(rel),
                sha256: None,
                width: 0,
                height: 0,
                mime_type: "image/png".to_owned(),
                is_nsfw: false,
                redacted: false,
                media_url: Some(view_url.clone()),
                thumb_url: Some(view_url),
                updated_at: chrono::Utc::now().to_rfc3339(),
            });
        }
    }
}

async fn get_media_metadata(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaMetadataQuery>,
) -> ApiResult<Json<StudioMediaMetadataResponse>> {
    // Strictly Owner-only: never expose embedded PNG prompt/workflow metadata to Agents.
    require_owner(&principal)?;
    let bytes = if !query.sha256.trim().is_empty() {
        let (raw, _) = state
            .services
            .assets
            .read_bytes(&Principal::Owner, query.sha256.trim())?;
        raw
    } else if !query.path.trim().is_empty() {
        let scope = normalize_scope(&query.scope)?;
        let (subfolder, filename) = split_rel_media_path(&query.path)?;
        let target = resolve_target(&state, &principal, query.instance.as_deref()).await;
        let (raw, _) = state
            .services
            .generation
            .comfy_client()
            .download_view(&target.url, &filename, &subfolder, scope)
            .await?;
        raw
    } else {
        return Err(ApiResponseError::bad_request(
            "Either sha256 or path is required",
        ));
    };

    let raw_text = extract_png_text_chunks(&bytes);
    let prompt = raw_text
        .get("prompt")
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let workflow = raw_text
        .get("workflow")
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let parameters = raw_text.get("parameters").cloned();

    Ok(Json(StudioMediaMetadataResponse {
        sha256: (!query.sha256.trim().is_empty()).then(|| query.sha256.trim().to_ascii_lowercase()),
        prompt,
        workflow,
        parameters,
        raw_text,
    }))
}

async fn delete_media_file(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<DeleteMediaQuery>,
) -> ApiResult<Json<DeleteMediaFileResponse>> {
    require_owner(&principal)?;
    if !query.sha256.trim().is_empty() {
        let deleted = state.services.assets.delete_asset(query.sha256.trim())?;
        return Ok(Json(DeleteMediaFileResponse { ok: true, deleted }));
    }

    let scope = normalize_scope(&query.scope)?;
    let rel = validate_safe_rel_path(&query.path)?;
    let Some(comfy_root) = state
        .services
        .local_overrides
        .local
        .comfy_root
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    else {
        return Err(ApiResponseError::not_found(
            "Local ComfyUI root is not configured",
        ));
    };
    let base_dir = PathBuf::from(comfy_root).join(scope);
    let target = base_dir.join(rel);
    if !target.is_file() {
        return Ok(Json(DeleteMediaFileResponse {
            ok: true,
            deleted: false,
        }));
    }
    let canon_base = base_dir
        .canonicalize()
        .map_err(|_| ApiResponseError::not_found("ComfyUI media directory not found"))?;
    let canon_target = target
        .canonicalize()
        .map_err(|_| ApiResponseError::not_found("Media file not found"))?;
    if !canon_target.starts_with(&canon_base) {
        return Err(ApiResponseError::bad_request(
            "Path escapes ComfyUI media directory",
        ));
    }
    fs::remove_file(canon_target)
        .map_err(|err| ApiResponseError::bad_request(format!("Failed to delete file: {err}")))?;
    Ok(Json(DeleteMediaFileResponse {
        ok: true,
        deleted: true,
    }))
}

async fn list_media_models(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<MediaModelsQuery>,
) -> ApiResult<Json<StudioMediaModelsResponse>> {
    require_meta_read(&principal)?;
    let _ = &query.refresh;
    let kind = match query.kind.trim().to_ascii_lowercase().as_str() {
        "lora" | "loras" => "lora",
        "checkpoint" | "checkpoints" => "checkpoint",
        other => {
            return Err(ApiResponseError::bad_request(format!(
                "invalid model kind '{other}': expected 'lora' or 'checkpoint'"
            )));
        }
    };
    let needle = query.q.trim().to_ascii_lowercase();
    let target = resolve_target(&state, &principal, query.instance.as_deref()).await;

    let mut names = BTreeSet::new();
    let mut online = false;
    if let Ok(object_info) = state
        .services
        .generation
        .comfy_client()
        .object_info(&target.url)
        .await
    {
        online = true;
        extract_comfy_model_names(&object_info, kind, &mut names);
    } else {
        let sub_dest = if kind == "lora" {
            "loras"
        } else {
            "checkpoints"
        };
        for model in &state.services.manifest.models {
            if model.dest.eq_ignore_ascii_case(sub_dest) {
                names.insert(model.save_as.clone());
            }
        }
    }

    let items: Vec<StudioModelOption> = names
        .into_iter()
        .filter(|name| needle.is_empty() || name.to_ascii_lowercase().contains(&needle))
        .map(|name| StudioModelOption {
            name,
            kind: kind.to_owned(),
            source: if online { "comfy" } else { "manifest" }.to_owned(),
        })
        .collect();

    Ok(Json(StudioMediaModelsResponse {
        kind: kind.to_owned(),
        items,
        online,
    }))
}

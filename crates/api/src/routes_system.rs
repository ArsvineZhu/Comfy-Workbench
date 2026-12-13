use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::header::{HeaderValue, SET_COOKIE};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use workbench_contracts::{
    AuthSessionLogoutResponse, AuthSessionRequest, AuthSessionResponse, HealthResponse, Principal,
    SettingsMap, SettingsSchema, SystemFontsResponse, SystemInfoResponse,
};
use workbench_platform::error::DiagnosticError;
use workbench_platform::os::installed_fonts_cached;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{
    ApiState, AuthPrincipal, SESSION_COOKIE_NAME, constant_time_eq_str, require_meta_read,
};

pub fn public_router() -> Router<ApiState> {
    Router::new().route("/health", get(health)).route(
        "/api/auth/session",
        post(create_session).delete(delete_session),
    )
}

pub fn protected_router() -> Router<ApiState> {
    Router::new()
        .route("/api/system/info", get(system_info))
        .route("/api/system/fonts", get(system_fonts))
        .route("/api/settings/schema", get(settings_schema))
        .route("/api/settings", get(get_settings).put(put_settings))
}

async fn health(State(state): State<ApiState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        version: state.version,
        api_version: state.api_version,
        pid: std::process::id(),
    })
}

async fn create_session(
    State(state): State<ApiState>,
    Json(payload): Json<AuthSessionRequest>,
) -> ApiResult<Response> {
    let candidate = payload.token.trim();
    if candidate.is_empty() || !constant_time_eq_str(candidate, &state.owner_token) {
        return Err(ApiResponseError::unauthorized("Invalid owner token"));
    }

    let cookie = format!("{SESSION_COOKIE_NAME}={candidate}; HttpOnly; SameSite=Strict; Path=/");
    let mut resp = Json(AuthSessionResponse {
        authenticated: true,
        principal: Principal::Owner,
    })
    .into_response();
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(SET_COOKIE, val);
    }
    Ok(resp)
}

async fn delete_session() -> Response {
    let mut resp = Json(AuthSessionLogoutResponse {
        ok: true,
        authenticated: false,
    })
    .into_response();
    let cookie = format!("{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(SET_COOKIE, val);
    }
    resp
}

async fn system_info(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> Json<SystemInfoResponse> {
    let (dictionary_revision, entry_count) = state.services.dictionary_stats();
    let (data_dir, repo_root) = if principal.is_owner() {
        (
            Some(state.services.data_dir.to_string_lossy().into_owned()),
            state
                .services
                .repo_root
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
        )
    } else {
        (None, None)
    };

    Json(SystemInfoResponse {
        version: state.version,
        api_version: state.api_version,
        principal,
        dictionary_revision,
        dictionary_entry_count: u32::try_from(entry_count).unwrap_or(u32::MAX),
        data_dir,
        repo_root,
    })
}

async fn system_fonts(
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<SystemFontsResponse>> {
    require_meta_read(&principal)?;
    let fonts = tokio::task::spawn_blocking(|| installed_fonts_cached().to_vec())
        .await
        .map_err(|err| DiagnosticError::internal("api::system::fonts", err.to_string()))?;
    Ok(Json(SystemFontsResponse { fonts }))
}

async fn settings_schema(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<SettingsSchema>> {
    require_meta_read(&principal)?;
    Ok(Json(state.services.settings.schema_for(&principal)))
}

async fn get_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<SettingsMap>> {
    require_meta_read(&principal)?;
    Ok(Json(state.services.settings.get_all_for(&principal)?))
}

async fn put_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(patch): Json<SettingsMap>,
) -> ApiResult<Json<SettingsMap>> {
    Ok(Json(state.services.settings.update(&principal, &patch)?))
}

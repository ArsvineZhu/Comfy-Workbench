use std::future::Future;
use std::sync::Arc;
use std::time::Instant;

use axum::body::to_bytes;
use axum::extract::{FromRequestParts, Request, State};
use axum::http::header::{
    AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, COOKIE, HeaderName, HeaderValue,
};
use axum::http::request::Parts;
use axum::http::{Method, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use tower_http::cors::{AllowOrigin, CorsLayer};
use workbench_auth::AuditRecordInput;
use workbench_contracts::{AgentAuditDecision, ErrorCode, Principal, ResourceKind};
use workbench_core::AppServices;
use workbench_platform::error::DiagnosticError;
use workbench_platform::telemetry::{TraceContext, is_valid_trace_id, with_trace_context};

use crate::error::{ApiResponseError, ApiResult};

pub const SESSION_COOKIE_NAME: &str = "workbench_session";
pub const API_VERSION: u32 = 2;

#[derive(Clone)]
pub struct ApiState {
    pub services: Arc<AppServices>,
    pub owner_token: Arc<String>,
    pub version: String,
    pub api_version: u32,
}

impl ApiState {
    pub fn new(services: Arc<AppServices>, owner_token: String) -> Self {
        Self {
            services,
            owner_token: Arc::new(owner_token),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            api_version: API_VERSION,
        }
    }
}

/// Authenticated principal extracted from `Request::extensions()`.
#[derive(Debug, Clone)]
pub struct AuthPrincipal(pub Principal);

impl<S> FromRequestParts<S> for AuthPrincipal
where
    S: Send + Sync,
{
    type Rejection = ApiResponseError;

    fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        std::future::ready(
            parts
                .extensions
                .get::<Principal>()
                .cloned()
                .map(Self)
                .ok_or_else(|| ApiResponseError::unauthorized("Authentication required")),
        )
    }
}

/// Constant-time string comparison for owner bearer/session token checks.
pub fn constant_time_eq_str(lhs: &str, rhs: &str) -> bool {
    let a = lhs.as_bytes();
    let b = rhs.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn has_forbidden_query_token(uri: &Uri) -> bool {
    let Some(query) = uri.query() else {
        return false;
    };
    query.split('&').any(|pair| {
        let key = pair.split('=').next().unwrap_or("");
        key.eq_ignore_ascii_case("token")
    })
}

pub fn extract_cookie<'a>(cookie_header: &'a str, name: &str) -> Option<&'a str> {
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=')
            && k.trim() == name
        {
            return Some(v.trim());
        }
    }
    None
}

fn infer_audit_resource(path: &str) -> (Option<ResourceKind>, Option<String>) {
    let trimmed = path.trim_matches('/');
    let parts: Vec<&str> = trimmed.split('/').collect();
    match parts.as_slice() {
        ["api", "lora", "projects"] => (Some(ResourceKind::LoraProject), None),
        ["api", "lora", "projects", name, ..] if !name.is_empty() => {
            (Some(ResourceKind::LoraProject), Some((*name).to_owned()))
        }
        ["api", "studio", "collections"] => (Some(ResourceKind::Collection), None),
        ["api", "studio", "collections", id, ..]
            if !id.is_empty() && !matches!(*id, "export" | "import") =>
        {
            (Some(ResourceKind::Collection), Some((*id).to_owned()))
        }
        ["api", "runs"] => (Some(ResourceKind::Run), None),
        ["api", "runs", id, ..] if !id.is_empty() => {
            (Some(ResourceKind::Run), Some((*id).to_owned()))
        }
        ["api", "assets", sha, ..] | ["api", "vision", "assets", sha, ..] if !sha.is_empty() => {
            (Some(ResourceKind::Asset), Some((*sha).to_owned()))
        }
        ["api", "assets"] | ["api", "vision", ..] => (Some(ResourceKind::Asset), None),
        _ => (None, None),
    }
}

/// Authenticates Bearer tokens (Owner or `cw_ag_*` Agent) and Owner HttpOnly session cookies,
/// rejecting `?token=` query auth and inserting `Principal` into `Request::extensions()` BEFORE
/// routing so both REST handlers and `/mcp` StreamableHttpService receive the exact `Principal`.
pub async fn authenticate_principal(
    State(state): State<ApiState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiResponseError> {
    if has_forbidden_query_token(req.uri()) {
        return Err(ApiResponseError::unauthorized(
            "Query-string ?token= authentication is forbidden; use Authorization header or session cookie",
        ));
    }

    let principal = resolve_principal_from_headers(&state, req.headers())?;
    let agent_token_id = match &principal {
        Principal::Agent { token_id, .. } => Some(token_id.clone()),
        Principal::Owner => None,
    };
    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    let transport = req
        .headers()
        .get("x-workbench-transport")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("cli"));

    req.extensions_mut().insert(principal);
    let response = next.run(req).await;

    if let Some(token_id) = agent_token_id
        && !path.starts_with("/mcp")
    {
        let (resource_kind, resource_id) = infer_audit_resource(&path);
        let decision = if matches!(
            response.status(),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
        ) {
            AgentAuditDecision::Deny
        } else {
            AgentAuditDecision::Allow
        };
        let _ = state.services.auth.record_audit(AuditRecordInput {
            token_id,
            transport: if transport {
                "cli".to_owned()
            } else {
                "http".to_owned()
            },
            action: format!("{method} {path}"),
            resource_kind,
            resource_id,
            decision,
        });
    }

    Ok(response)
}

fn resolve_principal_from_headers(
    state: &ApiState,
    headers: &axum::http::HeaderMap,
) -> ApiResult<Principal> {
    if let Some(auth_val) = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        let Some(bearer) = auth_val
            .strip_prefix("Bearer ")
            .or_else(|| auth_val.strip_prefix("bearer "))
        else {
            return Err(ApiResponseError::unauthorized(
                "Authorization header must use Bearer scheme",
            ));
        };
        let token = bearer.trim();
        if !token.is_empty() && constant_time_eq_str(token, &state.owner_token) {
            return Ok(Principal::Owner);
        }
        return state
            .services
            .auth
            .verify_token(token)
            .map_err(ApiResponseError::from);
    }

    if let Some(cookie_val) = headers.get(COOKIE).and_then(|v| v.to_str().ok())
        && let Some(session_tok) = extract_cookie(cookie_val, SESSION_COOKIE_NAME)
        && !session_tok.is_empty()
        && constant_time_eq_str(session_tok, &state.owner_token)
    {
        return Ok(Principal::Owner);
    }

    Err(ApiResponseError::unauthorized("Authentication required"))
}

/// Attaches `Server-Timing: workbench;dur=...`, normalizes non-JSON `/api/*` extractor errors
/// while preserving HTTP 4xx/5xx status codes, and applies strict desktop/web security headers.
pub async fn trace_context(req: Request, next: Next) -> Response {
    let ctx = req
        .headers()
        .get("x-trace-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|raw| is_valid_trace_id(raw))
        .map_or_else(TraceContext::new, TraceContext::from_trace_id);
    let trace_id = ctx.trace_id.clone();
    let mut resp = with_trace_context(ctx, next.run(req)).await;
    if let Ok(val) = HeaderValue::from_str(&trace_id) {
        resp.headers_mut()
            .insert(HeaderName::from_static("x-trace-id"), val);
    }
    resp
}

pub async fn timing_and_security_headers(req: Request, next: Next) -> Response {
    let is_api_path = req.uri().path().starts_with("/api/");
    let started = Instant::now();
    let mut response = next.run(req).await;
    if is_api_path
        && (response.status().is_client_error() || response.status().is_server_error())
        && !response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("application/json"))
    {
        let status = response.status();
        let body = std::mem::take(response.body_mut());
        let raw_detail = to_bytes(body, 64 * 1024)
            .await
            .ok()
            .and_then(|b| String::from_utf8(b.to_vec()).ok())
            .map(|s| s.trim().to_owned())
            .unwrap_or_default();
        let code = ErrorCode::from_http_status(status.as_u16());
        let (safe_msg, msg_key) = match status {
            StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
                ("Invalid request payload", "errors.invalidPayload")
            }
            StatusCode::NOT_FOUND => ("Resource not found", "errors.notFound"),
            StatusCode::METHOD_NOT_ALLOWED => ("Method not allowed", "errors.methodNotAllowed"),
            StatusCode::PAYLOAD_TOO_LARGE => (
                "Request payload exceeds maximum size",
                "errors.payloadTooLarge",
            ),
            StatusCode::UNSUPPORTED_MEDIA_TYPE => {
                ("Unsupported media type", "errors.unsupportedMediaType")
            }
            _ if status.is_server_error() => {
                ("An internal workbench error occurred.", "errors.internal")
            }
            _ => (
                status.canonical_reason().unwrap_or("Invalid request"),
                "errors.badRequest",
            ),
        };
        if !raw_detail.is_empty() {
            DiagnosticError::new(code, safe_msg, raw_detail)
                .with_context("api::http")
                .log_diagnostic();
        }
        let mut resp = ApiResponseError::with_status(status, code, safe_msg);
        resp.error.message_key = Some(msg_key.to_owned());
        response = resp.into_response();
    }
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let headers = response.headers_mut();
    if let Ok(val) = HeaderValue::from_str(&format!("workbench;dur={elapsed_ms:.2}")) {
        headers.insert(HeaderName::from_static("server-timing"), val);
    }
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    response
}

pub fn build_cors_layer() -> CorsLayer {
    let allowed_origins = AllowOrigin::predicate(|origin, _| {
        let Ok(raw) = origin.to_str() else {
            return false;
        };
        raw.starts_with("http://localhost:")
            || raw == "http://localhost"
            || raw.starts_with("http://127.0.0.1:")
            || raw == "http://127.0.0.1"
            || raw == "tauri://localhost"
            || raw == "http://tauri.localhost"
            || raw == "https://tauri.localhost"
    });

    CorsLayer::new()
        .allow_origin(allowed_origins)
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            AUTHORIZATION,
            CACHE_CONTROL,
            CONTENT_TYPE,
            HeaderName::from_static("last-event-id"),
            HeaderName::from_static("mcp-session-id"),
            HeaderName::from_static("if-match"),
            HeaderName::from_static("x-trace-id"),
        ])
        .expose_headers([
            HeaderName::from_static("server-timing"),
            HeaderName::from_static("mcp-session-id"),
            HeaderName::from_static("x-trace-id"),
        ])
}

pub fn require_owner(principal: &Principal) -> ApiResult<()> {
    workbench_core::require_owner(principal).map_err(ApiResponseError::from)
}

pub fn require_meta_read(principal: &Principal) -> ApiResult<()> {
    workbench_core::require_meta_read(principal).map_err(ApiResponseError::from)
}

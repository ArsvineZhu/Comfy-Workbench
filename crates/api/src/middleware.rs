use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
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
use workbench_contracts::{AgentCapability, ErrorCode, Principal, TaggedEvent};
use workbench_core::AppServices;
use workbench_platform::events::EventBus;

use crate::error::{ApiResponseError, ApiResult};

pub const SESSION_COOKIE_NAME: &str = "workbench_session";
pub const API_VERSION: u32 = 2;
const REPLAY_CAPACITY: usize = 256;

#[derive(Clone)]
pub struct ApiState {
    pub services: Arc<AppServices>,
    pub owner_token: Arc<String>,
    pub replay: Arc<EventReplayBuffer>,
    pub version: String,
    pub api_version: u32,
}

impl ApiState {
    pub fn new(services: Arc<AppServices>, owner_token: String) -> Self {
        let replay = EventReplayBuffer::spawn(&services.events, REPLAY_CAPACITY);
        Self {
            services,
            owner_token: Arc::new(owner_token),
            replay,
            version: env!("CARGO_PKG_VERSION").to_owned(),
            api_version: API_VERSION,
        }
    }
}

pub struct EventReplayBuffer {
    events: Mutex<VecDeque<TaggedEvent>>,
    capacity: usize,
}

impl EventReplayBuffer {
    pub fn spawn(bus: &EventBus, capacity: usize) -> Arc<Self> {
        let buf = Arc::new(Self {
            events: Mutex::new(VecDeque::with_capacity(capacity)),
            capacity: capacity.max(16),
        });
        let mut rx = bus.subscribe_raw();
        let writer = Arc::clone(&buf);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                while let Ok(ev) = rx.recv().await {
                    writer.push(ev);
                }
            });
        }
        buf
    }

    pub fn push(&self, event: TaggedEvent) {
        if let Ok(mut guard) = self.events.lock() {
            if guard.len() >= self.capacity {
                guard.pop_front();
            }
            guard.push_back(event);
        }
    }

    pub fn since(&self, last_event_id: u64) -> Vec<TaggedEvent> {
        self.events.lock().map_or_else(
            |_| Vec::new(),
            |guard| {
                guard
                    .iter()
                    .filter(|ev| ev.id > last_event_id)
                    .cloned()
                    .collect()
            },
        )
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

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        parts
            .extensions
            .get::<Principal>()
            .cloned()
            .map(Self)
            .ok_or_else(|| ApiResponseError::unauthorized("Authentication required"))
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
    req.extensions_mut().insert(principal);
    Ok(next.run(req).await)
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

/// Attaches `Server-Timing: workbench;dur=...`, normalizes non-JSON `/api/*` extractor errors,
/// and applies strict desktop/web security headers.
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
        let text = to_bytes(body, 64 * 1024)
            .await
            .ok()
            .and_then(|b| String::from_utf8(b.to_vec()).ok())
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                status
                    .canonical_reason()
                    .unwrap_or("Request error")
                    .to_owned()
            });
        let code = match status {
            StatusCode::BAD_REQUEST => ErrorCode::BadRequest,
            StatusCode::UNAUTHORIZED => ErrorCode::Unauthorized,
            StatusCode::FORBIDDEN => ErrorCode::Forbidden,
            StatusCode::NOT_FOUND => ErrorCode::NotFound,
            StatusCode::CONFLICT => ErrorCode::Conflict,
            StatusCode::UNPROCESSABLE_ENTITY => ErrorCode::ValidationError,
            StatusCode::TOO_MANY_REQUESTS => ErrorCode::RateLimited,
            StatusCode::BAD_GATEWAY => ErrorCode::UpstreamError,
            StatusCode::GATEWAY_TIMEOUT => ErrorCode::Timeout,
            _ => ErrorCode::InternalError,
        };
        response = ApiResponseError::new(code, text).into_response();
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
        ])
        .expose_headers([
            HeaderName::from_static("server-timing"),
            HeaderName::from_static("mcp-session-id"),
        ])
}

pub fn require_owner(principal: &Principal) -> ApiResult<()> {
    if principal.is_owner() {
        Ok(())
    } else {
        Err(ApiResponseError::forbidden(
            "Owner privileges are required for this operation",
        ))
    }
}

pub fn require_meta_read(principal: &Principal) -> ApiResult<()> {
    if principal.is_owner() || principal.has_capability(AgentCapability::MetaRead) {
        Ok(())
    } else {
        Err(ApiResponseError::forbidden(
            "Agent lacks MetaRead capability",
        ))
    }
}

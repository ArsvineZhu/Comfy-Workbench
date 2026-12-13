//! Axum HTTP/SSE/SPA transport delegating strictly to `AppServices` and `Principal`.

pub mod error;
pub mod middleware;
mod routes_assets_vision;
mod routes_auth;
mod routes_compute_ops;
mod routes_dictionary;
mod routes_events;
mod routes_generation;
mod routes_intelligence;
mod routes_jobs;
mod routes_models_compute;
mod routes_studio_media;
mod routes_system;
mod routes_training;
mod routes_workflows;

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::middleware as axum_mw;
use axum::routing::any;
use tower_http::services::{ServeDir, ServeFile};
use workbench_core::AppServices;

pub use error::{ApiResponseError, ApiResult};
pub use middleware::{API_VERSION, ApiState, AuthPrincipal, SESSION_COOKIE_NAME};

pub(crate) const MAX_IMAGE_UPLOAD_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ApiConfig {
    pub owner_token: String,
    pub spa_dist_dir: Option<PathBuf>,
    pub mount_mcp: bool,
}

impl ApiConfig {
    pub fn new(owner_token: impl Into<String>) -> Self {
        Self {
            owner_token: owner_token.into(),
            spa_dist_dir: None,
            mount_mcp: true,
        }
    }

    pub fn with_spa_dist_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.spa_dist_dir = dir;
        self
    }

    pub fn with_mcp(mut self, mount_mcp: bool) -> Self {
        self.mount_mcp = mount_mcp;
        self
    }
}

/// Builds the complete Axum router with:
/// - Public `/health` and `POST/DELETE /api/auth/session` (HttpOnly SameSite=Strict cookie)
/// - HMAC-signed `/api/media/{blob,thumb,mask}/{sha}`
/// - Authenticated REST `/api/**` AND nested `/mcp` Streamable HTTP service behind one
///   `Principal` auth middleware (injecting `Principal` into `Request::extensions()` BEFORE routing)
/// - Optional SPA static file serving with `index.html` fallback
/// - `Server-Timing`, security headers, and loopback/Tauri CORS
pub fn build_router(services: Arc<AppServices>, config: ApiConfig) -> Router {
    let mcp_services = config.mount_mcp.then(|| Arc::clone(&services));
    let state = ApiState::new(services, config.owner_token);

    let mut protected = Router::new()
        .merge(routes_system::protected_router())
        .merge(routes_auth::router())
        .merge(routes_dictionary::router())
        .merge(routes_workflows::router())
        .merge(routes_generation::router())
        .merge(routes_intelligence::router())
        .merge(routes_assets_vision::router())
        .merge(routes_studio_media::router())
        .merge(routes_models_compute::router())
        .merge(routes_compute_ops::router())
        .merge(routes_training::router())
        .merge(routes_jobs::router())
        .merge(routes_events::router());

    if let Some(mcp_arc) = mcp_services {
        let mcp_service = workbench_mcp::build_mcp_http_service(mcp_arc);
        protected = protected.nest_service("/mcp", mcp_service);
    }

    let protected = protected.layer(axum_mw::from_fn_with_state(
        state.clone(),
        middleware::authenticate_principal,
    ));

    let mut app = Router::new()
        .merge(routes_system::public_router())
        .merge(routes_assets_vision::media_router())
        .merge(protected)
        .route(
            "/api/{*rest}",
            any(|| async { ApiResponseError::not_found("unknown API route") }),
        )
        .with_state(state);

    if let Some(spa_dir) = config.spa_dist_dir
        && spa_dir.is_dir()
    {
        let index_file = spa_dir.join("index.html");
        let serve = ServeDir::new(&spa_dir).fallback(ServeFile::new(index_file));
        app = app.fallback_service(serve);
    }

    app.layer(middleware::build_cors_layer())
        .layer(axum_mw::from_fn(middleware::timing_and_security_headers))
        .layer(axum_mw::from_fn(middleware::trace_context))
}

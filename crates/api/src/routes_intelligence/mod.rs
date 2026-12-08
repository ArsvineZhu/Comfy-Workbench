mod scene_tags;

use std::time::{Duration, Instant};

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::routing::{get, post};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use workbench_contracts::ErrorCode;
use workbench_platform::store::{OptionalExtension, StoreError, params};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

pub(super) const RUNTIME_KEY_LLM_SETTINGS: &str = "studio_llm_settings";
pub(super) const SECRET_KEY_LLM_API_KEY: &str = "studio_llm_api_key";
pub(super) const LLM_HTTP_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StoredLlmConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LlmSettingsView {
    enabled: bool,
    base_url: String,
    model: String,
    has_api_key: bool,
    api_key_preview: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateLlmSettingsPayload {
    enabled: Option<bool>,
    base_url: Option<String>,
    model: Option<String>,
    api_key: Option<String>,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route(
            "/api/studio/intelligence/llm-settings",
            get(get_llm_settings).put(put_llm_settings),
        )
        .route(
            "/api/studio/intelligence/llm-settings/test",
            post(test_llm_settings),
        )
        .route(
            "/api/studio/intelligence/scene-to-tags",
            post(scene_tags::scene_to_tags),
        )
}

async fn get_llm_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<LlmSettingsView>> {
    require_owner(&principal)?;
    let cfg = load_llm_config(&state)?;
    let key = load_llm_api_key(&state);
    Ok(Json(build_llm_view(cfg, key.as_deref())))
}

async fn put_llm_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<UpdateLlmSettingsPayload>,
) -> ApiResult<Json<LlmSettingsView>> {
    require_owner(&principal)?;
    let mut cfg = load_llm_config(&state)?;
    if let Some(enabled) = payload.enabled {
        cfg.enabled = enabled;
    }
    if let Some(base_url) = payload.base_url {
        let cleaned = base_url.trim().trim_end_matches('/').to_owned();
        if !cleaned.is_empty()
            && !cleaned.starts_with("http://")
            && !cleaned.starts_with("https://")
        {
            return Err(ApiResponseError::bad_request(
                "baseUrl must start with http:// or https://",
            ));
        }
        cfg.base_url = cleaned;
    }
    if let Some(model) = payload.model {
        model.trim().clone_into(&mut cfg.model);
    }
    save_llm_config(&state, &cfg)?;

    if let Some(raw_key) = payload.api_key {
        let trimmed = raw_key.trim();
        if trimmed.is_empty() {
            state
                .services
                .secrets
                .delete(SECRET_KEY_LLM_API_KEY)
                .map_err(|err| ApiResponseError::new(ErrorCode::InternalError, err.to_string()))?;
        } else {
            state
                .services
                .secrets
                .set(SECRET_KEY_LLM_API_KEY, trimmed)
                .map_err(|err| ApiResponseError::new(ErrorCode::InternalError, err.to_string()))?;
        }
    }

    let key = load_llm_api_key(&state);
    Ok(Json(build_llm_view(cfg, key.as_deref())))
}

async fn test_llm_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Value>> {
    require_owner(&principal)?;
    let cfg = load_llm_config(&state)?;
    if cfg.base_url.trim().is_empty() {
        return Ok(Json(serde_json::json!({
            "ok": false,
            "latencyMs": 0,
            "model": cfg.model,
            "message": "LLM Base URL is not configured",
        })));
    }
    let key = load_llm_api_key(&state);
    let url = format!("{}/models", cfg.base_url.trim_end_matches('/'));
    let started = Instant::now();
    let mut req = state
        .services
        .network
        .client_for_str(&url)
        .get(&url)
        .timeout(LLM_HTTP_TIMEOUT);
    if let Some(secret) = key.as_deref().filter(|s| !s.is_empty()) {
        req = req.bearer_auth(secret);
    }
    let response = req.send().await;
    let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    match response {
        Ok(resp) if resp.status().is_success() => Ok(Json(serde_json::json!({
            "ok": true,
            "latencyMs": latency_ms,
            "model": cfg.model,
            "message": "Connected successfully",
        }))),
        Ok(resp) => Ok(Json(serde_json::json!({
            "ok": false,
            "latencyMs": latency_ms,
            "model": cfg.model,
            "message": format!("HTTP {}", resp.status().as_u16()),
        }))),
        Err(err) => Ok(Json(serde_json::json!({
            "ok": false,
            "latencyMs": latency_ms,
            "model": cfg.model,
            "message": format!("Connection failed: {err}"),
        }))),
    }
}

pub(super) fn load_llm_config(state: &ApiState) -> ApiResult<StoredLlmConfig> {
    let raw: Option<String> = state.services.store.with_read(|conn| {
        conn.query_row(
            "SELECT value_json FROM runtime_state WHERE key = ?1",
            params![RUNTIME_KEY_LLM_SETTINGS],
            |r| r.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<StoredLlmConfig>(&s).ok())
        .unwrap_or_default())
}

fn save_llm_config(state: &ApiState, cfg: &StoredLlmConfig) -> ApiResult<()> {
    let encoded = serde_json::to_string(cfg)
        .map_err(|err| ApiResponseError::new(ErrorCode::InternalError, err.to_string()))?;
    let now_str = Utc::now().to_rfc3339();
    state.services.store.with_write(|tx| {
        tx.execute(
            "INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![RUNTIME_KEY_LLM_SETTINGS, &encoded, &now_str],
        )
        .map_err(StoreError::from)?;
        Ok::<_, StoreError>(())
    })?;
    Ok(())
}

pub(super) fn load_llm_api_key(state: &ApiState) -> Option<String> {
    state
        .services
        .secrets
        .get(SECRET_KEY_LLM_API_KEY)
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
}

fn build_llm_view(cfg: StoredLlmConfig, key: Option<&str>) -> LlmSettingsView {
    let (has_api_key, api_key_preview) = match key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(secret) => (true, mask_api_key(secret)),
        None => (false, String::new()),
    };
    LlmSettingsView {
        enabled: cfg.enabled,
        base_url: cfg.base_url,
        model: cfg.model,
        has_api_key,
        api_key_preview,
    }
}

fn mask_api_key(secret: &str) -> String {
    let chars: Vec<char> = secret.chars().collect();
    if chars.len() <= 8 {
        return "***".to_owned();
    }
    let prefix: String = chars.iter().take(3).collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}***{suffix}")
}

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::routing::{get, post};
use workbench_contracts::{
    LlmConnectionTestResponse, LlmSettingsView, SceneToTagsPayload, SceneToTagsResponse,
    UpdateLlmSettingsPayload,
};

use crate::error::ApiResult;
use crate::middleware::{ApiState, AuthPrincipal};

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
            post(scene_to_tags),
        )
}

async fn get_llm_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<LlmSettingsView>> {
    Ok(Json(
        state.services.intelligence.get_llm_settings(&principal)?,
    ))
}

async fn put_llm_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<UpdateLlmSettingsPayload>,
) -> ApiResult<Json<LlmSettingsView>> {
    Ok(Json(
        state
            .services
            .intelligence
            .update_llm_settings(&principal, payload)?,
    ))
}

async fn test_llm_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<LlmConnectionTestResponse>> {
    Ok(Json(
        state
            .services
            .intelligence
            .test_llm_settings(&principal)
            .await?,
    ))
}

async fn scene_to_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<SceneToTagsPayload>,
) -> ApiResult<Json<SceneToTagsResponse>> {
    Ok(Json(
        state
            .services
            .intelligence
            .scene_to_tags(&principal, payload)
            .await?,
    ))
}

use axum::Json;
use axum::Router;
use axum::extract::{Query, State};
use axum::routing::{get, post};
use serde::Deserialize;
use workbench_contracts::{
    CustomTagsResponse, DictionaryLintRequest, DictionaryLookupRequest, DictionarySearchResult,
    ErrorCode, LintDiagnostic, TagLookupResult, WhitelistTagRequest, WhitelistTagResponse,
};
use workbench_dictionary::{
    LintRulesDocument, SearchOptions, TagCategory, append_whitelist_tag, lint_prompt,
    load_custom_tags, load_lint_rules, save_lint_rules,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_meta_read, require_owner};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
    #[serde(default)]
    q: String,
    limit: Option<usize>,
    category: Option<String>,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/dictionary/search", get(search_tags))
        .route("/api/dictionary/lookup", post(lookup_tags))
        .route("/api/dictionary/lint", post(lint_tags))
        .route(
            "/api/dictionary/lint-rules",
            get(get_lint_rules).put(put_lint_rules),
        )
        .route("/api/dictionary/custom-tags", get(list_custom_tags))
        .route("/api/dictionary/whitelist", post(add_whitelist_tag))
}

async fn search_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<SearchQuery>,
) -> ApiResult<Json<DictionarySearchResult>> {
    require_meta_read(&principal)?;
    let categories = query
        .category
        .as_deref()
        .map(|raw| {
            raw.split(',')
                .filter_map(TagCategory::parse_flexible)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());
    let opts = SearchOptions {
        limit: query.limit.unwrap_or(40).clamp(1, 200),
        categories,
    };
    let guard =
        state.services.dictionary.read().map_err(|_| {
            ApiResponseError::new(ErrorCode::InternalError, "dictionary lock poisoned")
        })?;
    Ok(Json(guard.search_with_options(&query.q, &opts)))
}

async fn lookup_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<DictionaryLookupRequest>,
) -> ApiResult<Json<TagLookupResult>> {
    require_meta_read(&principal)?;
    let guard =
        state.services.dictionary.read().map_err(|_| {
            ApiResponseError::new(ErrorCode::InternalError, "dictionary lock poisoned")
        })?;
    let items = req.tags.iter().map(|t| guard.lookup_one(t)).collect();
    Ok(Json(TagLookupResult { items }))
}

async fn lint_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<DictionaryLintRequest>,
) -> ApiResult<Json<Vec<LintDiagnostic>>> {
    require_meta_read(&principal)?;
    let rules = load_lint_rules(&state.services.store)?;
    let positive = split_prompt_tags(&req.prompt);
    let negative = req
        .negative
        .as_deref()
        .map(split_prompt_tags)
        .unwrap_or_default();
    let guard =
        state.services.dictionary.read().map_err(|_| {
            ApiResponseError::new(ErrorCode::InternalError, "dictionary lock poisoned")
        })?;
    Ok(Json(lint_prompt(
        &positive,
        &negative,
        &rules,
        Some(&guard),
    )))
}

async fn get_lint_rules(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<LintRulesDocument>> {
    require_meta_read(&principal)?;
    Ok(Json(load_lint_rules(&state.services.store)?))
}

async fn put_lint_rules(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(doc): Json<LintRulesDocument>,
) -> ApiResult<Json<LintRulesDocument>> {
    require_owner(&principal)?;
    Ok(Json(save_lint_rules(&state.services.store, &doc)?))
}

async fn list_custom_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<CustomTagsResponse>> {
    require_meta_read(&principal)?;
    let tags_dir = state.services.data_dir.join("tags");
    let overlay = load_custom_tags(&tags_dir)?;
    let directory = principal
        .is_owner()
        .then(|| tags_dir.to_string_lossy().into_owned());
    Ok(Json(overlay.to_response(directory)))
}

async fn add_whitelist_tag(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<WhitelistTagRequest>,
) -> ApiResult<Json<WhitelistTagResponse>> {
    require_owner(&principal)?;
    let category = payload
        .category
        .as_deref()
        .and_then(TagCategory::parse_flexible);
    let tags_dir = state.services.data_dir.join("tags");
    let _inserted = append_whitelist_tag(
        &tags_dir,
        &payload.tag,
        category,
        payload.translation.as_deref(),
    )?;
    state.services.reload_dictionary()?;
    let overlay = load_custom_tags(&tags_dir)?;
    Ok(Json(WhitelistTagResponse {
        ok: true,
        tag: payload.tag.trim().to_owned(),
        revision: overlay.revision,
        entry_count: overlay.entries.len(),
    }))
}

fn split_prompt_tags(raw: &str) -> Vec<String> {
    raw.split([',', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

use std::collections::{BTreeMap, BTreeSet};

use axum::Json;
use axum::extract::State;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use workbench_contracts::{DictionaryEntryDto, ErrorCode};
use workbench_dictionary::{DictionaryIndex, SearchOptions};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};
use crate::routes_intelligence::{
    LLM_HTTP_TIMEOUT, StoredLlmConfig, load_llm_api_key, load_llm_config,
};

const GROUP_SPECS: &[(&str, &str)] = &[
    ("subject", "触发词与主体"),
    ("appearance", "外貌特征"),
    ("wardrobe", "服装与配饰"),
    ("pose-expression", "动作与表情"),
    ("composition", "镜头与构图"),
    ("scene-lighting", "场景与光影"),
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SceneToTagsPayload {
    description: String,
    #[serde(default)]
    include_sensitive: bool,
    #[serde(default = "default_true")]
    use_llm: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SceneToTagsMatch {
    id: String,
    canonical: String,
    display_text: String,
    category: u8,
    score: f64,
    source_query: String,
    match_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    translation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<u64>,
    alternatives: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SceneToTagsGroup {
    group_key: String,
    group_title: String,
    items: Vec<SceneToTagsMatch>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SceneToTagsResponse {
    engine: String,
    groups: Vec<SceneToTagsGroup>,
    negative: Vec<SceneToTagsMatch>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fallback_reason: Option<String>,
}

const fn default_true() -> bool {
    true
}

pub(super) async fn scene_to_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<SceneToTagsPayload>,
) -> ApiResult<Json<SceneToTagsResponse>> {
    require_owner(&principal)?;
    let desc = payload.description.trim();
    if desc.is_empty() {
        return Err(ApiResponseError::bad_request(
            "description must not be empty",
        ));
    }

    let cfg = load_llm_config(&state)?;
    let api_key = load_llm_api_key(&state);
    let mut fallback_reason = None;

    let (engine, pos_queries, neg_queries) =
        if payload.use_llm && cfg.enabled && !cfg.base_url.is_empty() && api_key.is_some() {
            match request_llm_decomposition(&state, &cfg, api_key.as_deref().unwrap_or(""), desc)
                .await
            {
                Ok((pos, neg)) if !pos.is_empty() || !neg.is_empty() => {
                    ("llm+lexicon".to_owned(), pos, neg)
                }
                Ok(_) => {
                    fallback_reason = Some("LLM returned no candidate tags".to_owned());
                    let (pos, neg) = split_offline_clauses(desc);
                    ("offline".to_owned(), pos, neg)
                }
                Err(reason) => {
                    fallback_reason = Some(reason);
                    let (pos, neg) = split_offline_clauses(desc);
                    ("offline".to_owned(), pos, neg)
                }
            }
        } else {
            let (pos, neg) = split_offline_clauses(desc);
            ("offline".to_owned(), pos, neg)
        };

    let guard =
        state.services.dictionary.read().map_err(|_| {
            ApiResponseError::new(ErrorCode::InternalError, "dictionary lock poisoned")
        })?;
    let (groups, negative) = resolve_grouped_terms(
        &guard,
        &pos_queries,
        &neg_queries,
        payload.include_sensitive,
    );

    Ok(Json(SceneToTagsResponse {
        engine,
        groups,
        negative,
        fallback_reason,
    }))
}

fn resolve_grouped_terms(
    dict: &DictionaryIndex,
    pos_queries: &[String],
    neg_queries: &[String],
    include_sensitive: bool,
) -> (Vec<SceneToTagsGroup>, Vec<SceneToTagsMatch>) {
    let mut grouped: BTreeMap<String, Vec<SceneToTagsMatch>> = BTreeMap::new();
    let mut seen_pos = BTreeSet::new();
    for query in pos_queries {
        if let Some((group_key, matched)) =
            resolve_term_in_dictionary(dict, query, include_sensitive, &mut seen_pos)
        {
            grouped.entry(group_key).or_default().push(matched);
        }
    }

    let mut negative = Vec::new();
    let mut seen_neg = BTreeSet::new();
    for query in neg_queries {
        if let Some((_, matched)) =
            resolve_term_in_dictionary(dict, query, include_sensitive, &mut seen_neg)
        {
            negative.push(matched);
        }
    }

    let groups = GROUP_SPECS
        .iter()
        .filter_map(|(key, title)| {
            let items = grouped.remove(*key)?;
            (!items.is_empty()).then(|| SceneToTagsGroup {
                group_key: (*key).to_owned(),
                group_title: (*title).to_owned(),
                items,
            })
        })
        .collect();
    (groups, negative)
}

async fn request_llm_decomposition(
    state: &ApiState,
    cfg: &StoredLlmConfig,
    api_key: &str,
    description: &str,
) -> Result<(Vec<String>, Vec<String>), String> {
    let url = format!("{}/chat/completions", cfg.base_url.trim_end_matches('/'));
    let model = if cfg.model.is_empty() {
        "gpt-4o-mini"
    } else {
        cfg.model.as_str()
    };
    let body = serde_json::json!({
        "model": model,
        "temperature": 0.2,
        "response_format": { "type": "json_object" },
        "messages": [
            {
                "role": "system",
                "content": "Return JSON {\"positive\": [\"danbooru_tag\"], \"negative\": [\"danbooru_tag\"]} only."
            },
            { "role": "user", "content": description }
        ]
    });
    let resp = state
        .services
        .network
        .client_for_str(&url)
        .post(&url)
        .bearer_auth(api_key)
        .timeout(LLM_HTTP_TIMEOUT)
        .json(&body)
        .send()
        .await
        .map_err(|err| format!("LLM request failed: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("LLM HTTP {}", resp.status().as_u16()));
    }
    let parsed: Value = resp
        .json()
        .await
        .map_err(|err| format!("Invalid LLM JSON: {err}"))?;
    let content = parsed
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .ok_or_else(|| "LLM response missing content".to_owned())?;
    let doc: Value =
        serde_json::from_str(content).map_err(|err| format!("LLM content was not JSON: {err}"))?;
    let extract = |key: &str| -> Vec<String> {
        doc.get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    Ok((extract("positive"), extract("negative")))
}

fn split_offline_clauses(raw: &str) -> (Vec<String>, Vec<String>) {
    let mut positive = Vec::new();
    let mut negative = Vec::new();
    for piece in raw.split([',', '，', '。', ';', '；', '、', '\n']) {
        let trimmed = piece.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        let neg_rest = [
            "不要", "避免", "禁止", "排除", "没有", "without ", "avoid ", "no ",
        ]
        .iter()
        .find_map(|prefix| {
            lower
                .starts_with(prefix)
                .then(|| trimmed[prefix.len()..].trim())
        });
        if let Some(neg) = neg_rest {
            if !neg.is_empty() {
                negative.push(neg.to_owned());
            }
        } else {
            positive.push(trimmed.to_owned());
        }
    }
    (positive, negative)
}

fn resolve_term_in_dictionary(
    dict: &DictionaryIndex,
    query: &str,
    include_sensitive: bool,
    seen: &mut BTreeSet<String>,
) -> Option<(String, SceneToTagsMatch)> {
    let lookup = dict.lookup_one(query);
    if lookup.found
        && let Some(canonical) = lookup.canonical
    {
        if lookup.is_nsfw && !include_sensitive {
            return None;
        }
        if !seen.insert(canonical.clone()) {
            return None;
        }
        let group_key = map_tag_group_key(&lookup.group);
        return Some((
            group_key.to_owned(),
            SceneToTagsMatch {
                id: canonical.clone(),
                display_text: canonical.replace('_', " "),
                canonical,
                category: lookup.category,
                score: 1.0,
                source_query: query.to_owned(),
                match_kind: "exact".to_owned(),
                translation: (!lookup.zh.is_empty()).then_some(lookup.zh),
                count: (lookup.post_count > 0).then_some(lookup.post_count),
                alternatives: Vec::new(),
            },
        ));
    }

    let search = dict.search_with_options(
        query,
        &SearchOptions {
            limit: 4,
            categories: None,
        },
    );
    let filtered: Vec<&DictionaryEntryDto> = search
        .entries
        .iter()
        .filter(|e| include_sensitive || !e.is_nsfw)
        .collect();
    if let Some(best) = filtered.first() {
        if !seen.insert(best.tag.clone()) {
            return None;
        }
        let alternatives = filtered.iter().skip(1).map(|e| e.tag.clone()).collect();
        let group_key = map_tag_group_key(&best.group);
        return Some((
            group_key.to_owned(),
            SceneToTagsMatch {
                id: best.tag.clone(),
                display_text: best.tag.replace('_', " "),
                canonical: best.tag.clone(),
                category: best.category,
                score: 0.8,
                source_query: query.to_owned(),
                match_kind: "search".to_owned(),
                translation: (!best.zh.is_empty()).then_some(best.zh.clone()),
                count: (best.post_count > 0).then_some(best.post_count),
                alternatives,
            },
        ));
    }

    if !seen.insert(query.to_owned()) {
        return None;
    }
    Some((
        "scene-lighting".to_owned(),
        SceneToTagsMatch {
            id: query.to_owned(),
            canonical: query.to_owned(),
            display_text: query.to_owned(),
            category: 0,
            score: 0.4,
            source_query: query.to_owned(),
            match_kind: "raw".to_owned(),
            translation: None,
            count: None,
            alternatives: Vec::new(),
        },
    ))
}

fn map_tag_group_key(raw: &str) -> &'static str {
    match raw {
        "subject" => "subject",
        "appearance" => "appearance",
        "wardrobe" => "wardrobe",
        "pose" => "pose-expression",
        "composition" => "composition",
        _ => "scene-lighting",
    }
}

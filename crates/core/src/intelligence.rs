use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use workbench_contracts::{
    ApiError, DictionaryEntryDto, ErrorCode, LlmConnectionTestResponse, LlmSettingsView, Principal,
    SceneToTagsGroup, SceneToTagsMatch, SceneToTagsPayload, SceneToTagsResponse,
    UpdateLlmSettingsPayload,
};
use workbench_dictionary::{DictionaryIndex, SearchOptions};
use workbench_platform::store::runtime_state;

use crate::AppServices;
use crate::job_access::require_owner;

const RUNTIME_KEY_LLM_SETTINGS: &str = "studio_llm_settings";
const SECRET_KEY_LLM_API_KEY: &str = "studio_llm_api_key";
const LLM_HTTP_TIMEOUT: Duration = Duration::from_secs(12);

const GROUP_SPECS: &[(&str, &str)] = &[
    ("subject", "触发词与主体"),
    ("appearance", "外貌特征"),
    ("wardrobe", "服装与配饰"),
    ("pose-expression", "动作与表情"),
    ("composition", "镜头与构图"),
    ("scene-lighting", "场景与光影"),
];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredLlmConfig {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    model: String,
}

#[derive(Serialize)]
struct OpenAiMessage<'a> {
    role: &'a str,
    content: &'a str,
}

#[derive(Serialize)]
struct OpenAiResponseFormat<'a> {
    r#type: &'a str,
}

#[derive(Serialize)]
struct OpenAiChatRequest<'a> {
    model: &'a str,
    temperature: f32,
    response_format: OpenAiResponseFormat<'a>,
    messages: [OpenAiMessage<'a>; 2],
}

impl AppServices {
    pub fn get_llm_settings(&self, principal: &Principal) -> Result<LlmSettingsView, ApiError> {
        require_owner(principal)?;
        let cfg = self.load_llm_config()?;
        let key = self.load_llm_api_key();
        Ok(build_llm_view(cfg, key.as_deref()))
    }

    pub fn update_llm_settings(
        &self,
        principal: &Principal,
        payload: UpdateLlmSettingsPayload,
    ) -> Result<LlmSettingsView, ApiError> {
        require_owner(principal)?;
        let mut cfg = self.load_llm_config()?;
        if let Some(enabled) = payload.enabled {
            cfg.enabled = enabled;
        }
        if let Some(base_url) = payload.base_url {
            let cleaned = base_url.trim().trim_end_matches('/').to_owned();
            if !cleaned.is_empty()
                && !cleaned.starts_with("http://")
                && !cleaned.starts_with("https://")
            {
                return Err(ApiError::new(
                    ErrorCode::BadRequest,
                    "baseUrl must start with http:// or https://",
                ));
            }
            cfg.base_url = cleaned;
        }
        if let Some(model) = payload.model {
            model.trim().clone_into(&mut cfg.model);
        }
        self.store
            .with_write(|tx| runtime_state::set_json(tx, RUNTIME_KEY_LLM_SETTINGS, &cfg))
            .map_err(|e| e.to_api_error())?;

        if let Some(raw_key) = payload.api_key {
            let trimmed = raw_key.trim();
            if trimmed.is_empty() {
                self.secrets
                    .delete(SECRET_KEY_LLM_API_KEY)
                    .map_err(|err| ApiError::new(ErrorCode::InternalError, err.to_string()))?;
            } else {
                self.secrets
                    .set(SECRET_KEY_LLM_API_KEY, trimmed)
                    .map_err(|err| ApiError::new(ErrorCode::InternalError, err.to_string()))?;
            }
        }

        let key = self.load_llm_api_key();
        Ok(build_llm_view(cfg, key.as_deref()))
    }

    pub async fn test_llm_settings(
        &self,
        principal: &Principal,
    ) -> Result<LlmConnectionTestResponse, ApiError> {
        require_owner(principal)?;
        let cfg = self.load_llm_config()?;
        if cfg.base_url.trim().is_empty() {
            return Ok(LlmConnectionTestResponse {
                ok: false,
                latency_ms: 0,
                model: cfg.model,
                message: "LLM Base URL is not configured".to_owned(),
            });
        }
        let key = self.load_llm_api_key();
        let url = format!("{}/models", cfg.base_url.trim_end_matches('/'));
        let started = Instant::now();
        let mut req = self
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
            Ok(resp) if resp.status().is_success() => Ok(LlmConnectionTestResponse {
                ok: true,
                latency_ms,
                model: cfg.model,
                message: "Connected successfully".to_owned(),
            }),
            Ok(resp) => Ok(LlmConnectionTestResponse {
                ok: false,
                latency_ms,
                model: cfg.model,
                message: format!("HTTP {}", resp.status().as_u16()),
            }),
            Err(err) => Ok(LlmConnectionTestResponse {
                ok: false,
                latency_ms,
                model: cfg.model,
                message: format!("Connection failed: {err}"),
            }),
        }
    }

    pub async fn scene_to_tags(
        &self,
        principal: &Principal,
        payload: SceneToTagsPayload,
    ) -> Result<SceneToTagsResponse, ApiError> {
        require_owner(principal)?;
        let desc = payload.description.trim();
        if desc.is_empty() {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "description must not be empty",
            ));
        }

        let cfg = self.load_llm_config()?;
        let api_key = self.load_llm_api_key();
        let mut fallback_reason = None;

        let (engine, pos_queries, neg_queries) =
            if payload.use_llm && cfg.enabled && !cfg.base_url.is_empty() && api_key.is_some() {
                match self
                    .request_llm_decomposition(&cfg, api_key.as_deref().unwrap_or(""), desc)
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

        let guard = self
            .dictionary
            .read()
            .map_err(|_| ApiError::new(ErrorCode::InternalError, "dictionary lock poisoned"))?;
        let (groups, negative) = resolve_grouped_terms(
            &guard,
            &pos_queries,
            &neg_queries,
            payload.include_sensitive,
        );

        Ok(SceneToTagsResponse {
            engine,
            groups,
            negative,
            fallback_reason,
        })
    }

    fn load_llm_config(&self) -> Result<StoredLlmConfig, ApiError> {
        Ok(self
            .store
            .with_read(|conn| {
                runtime_state::get_json::<StoredLlmConfig>(conn, RUNTIME_KEY_LLM_SETTINGS)
            })
            .map_err(|e| e.to_api_error())?
            .unwrap_or_default())
    }

    fn load_llm_api_key(&self) -> Option<String> {
        self.secrets
            .get(SECRET_KEY_LLM_API_KEY)
            .ok()
            .flatten()
            .filter(|s| !s.trim().is_empty())
    }

    async fn request_llm_decomposition(
        &self,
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
        let body = OpenAiChatRequest {
            model,
            temperature: 0.2,
            response_format: OpenAiResponseFormat {
                r#type: "json_object",
            },
            messages: [
                OpenAiMessage {
                    role: "system",
                    content: "Return JSON {\"positive\": [\"danbooru_tag\"], \"negative\": [\"danbooru_tag\"]} only.",
                },
                OpenAiMessage {
                    role: "user",
                    content: description,
                },
            ],
        };
        let resp = self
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
        let doc: Value = serde_json::from_str(content)
            .map_err(|err| format!("LLM content was not JSON: {err}"))?;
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

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::Serialize;
use serde_json::Value;
use workbench_auth::AuthService;
use workbench_contracts::{
    DictionaryEntryDto, DomainEvent, LlmConnectionTestResponse, LlmSettingsView, Principal,
    SceneToTagsGroup, SceneToTagsMatch, SceneToTagsPayload, SceneToTagsResponse, Sensitivity,
    UpdateLlmSettingsPayload,
};
use workbench_dictionary::{DictionaryIndex, SearchOptions};
use workbench_platform::config::ConfigRegistry;
use workbench_platform::error::DiagnosticError;
use workbench_platform::events::EventBus;
use workbench_platform::network::NetworkHub;
use workbench_platform::secrets::SecretStore;
use workbench_platform::store::StudioStore;

use crate::error::WorkflowError;

const SECRET_KEY_LLM_API_KEY: &str = "studio_llm_api_key";

const GROUP_SPECS: &[(&str, &str)] = &[
    ("subject", "Subject"),
    ("appearance", "Appearance"),
    ("wardrobe", "Wardrobe"),
    ("pose-expression", "Pose & Expression"),
    ("composition", "Composition"),
    ("scene-lighting", "Scene & Lighting"),
];

struct ResolvedLlmConfig {
    enabled: bool,
    base_url: String,
    model: String,
    timeout: Duration,
    temperature: f32,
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

#[derive(Clone)]
pub struct LlmIntelligenceService {
    store: StudioStore,
    secrets: Arc<dyn SecretStore>,
    network: NetworkHub,
    dictionary: Arc<RwLock<DictionaryIndex>>,
    events: Option<EventBus>,
}

impl LlmIntelligenceService {
    pub fn new(
        store: StudioStore,
        secrets: Arc<dyn SecretStore>,
        network: NetworkHub,
        dictionary: Arc<RwLock<DictionaryIndex>>,
    ) -> Self {
        Self {
            store,
            secrets,
            network,
            dictionary,
            events: None,
        }
    }

    #[must_use]
    pub fn with_events(mut self, events: EventBus) -> Self {
        self.events = Some(events);
        self
    }

    pub fn get_llm_settings(
        &self,
        principal: &Principal,
    ) -> Result<LlmSettingsView, WorkflowError> {
        AuthService::require_owner(principal)?;
        let cfg = self.load_llm_config()?;
        Ok(build_llm_view(&cfg, self.load_llm_api_key().as_deref()))
    }

    pub fn update_llm_settings(
        &self,
        principal: &Principal,
        payload: UpdateLlmSettingsPayload,
    ) -> Result<LlmSettingsView, WorkflowError> {
        AuthService::require_owner(principal)?;
        let reg = ConfigRegistry::embedded().map_err(|e| WorkflowError::Internal(e.to_string()))?;
        let mut updates: Vec<(&'static str, String)> = Vec::new();
        let mut push_cfg = |key: &'static str, raw: &str| -> Result<(), WorkflowError> {
            let norm = reg
                .validate_write(principal, key, raw)
                .map_err(|e| WorkflowError::Validation(e.to_string()))?;
            updates.push((key, norm));
            Ok(())
        };
        if let Some(enabled) = payload.enabled {
            push_cfg("llmEnabled", if enabled { "true" } else { "false" })?;
        }
        if let Some(base_url) = payload.base_url {
            push_cfg("llmBaseUrl", base_url.trim().trim_end_matches('/'))?;
        }
        if let Some(model) = payload.model {
            push_cfg("llmModel", model.trim())?;
        }
        if !updates.is_empty() {
            let now = Utc::now();
            let pairs: Vec<(&str, &str)> = updates.iter().map(|(k, v)| (*k, v.as_str())).collect();
            self.store.upsert_settings(&pairs, &now.to_rfc3339())?;
            if let Some(events) = &self.events {
                let keys = updates.iter().map(|(k, _)| (*k).to_owned()).collect();
                events.publish(
                    None,
                    Sensitivity::Public,
                    DomainEvent::SettingsChanged {
                        keys,
                        updated_at: now,
                    },
                );
            }
        }
        if let Some(raw_key) = payload.api_key {
            let trimmed = raw_key.trim();
            if trimmed.is_empty() {
                self.secrets
                    .delete(SECRET_KEY_LLM_API_KEY)
                    .map_err(|err| WorkflowError::Internal(err.to_string()))?;
            } else {
                self.secrets
                    .set(SECRET_KEY_LLM_API_KEY, trimmed)
                    .map_err(|err| WorkflowError::Internal(err.to_string()))?;
            }
        }
        let cfg = self.load_llm_config()?;
        Ok(build_llm_view(&cfg, self.load_llm_api_key().as_deref()))
    }

    pub async fn test_llm_settings(
        &self,
        principal: &Principal,
    ) -> Result<LlmConnectionTestResponse, WorkflowError> {
        AuthService::require_owner(principal)?;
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
            .timeout(cfg.timeout);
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
            Err(err) => {
                DiagnosticError::upstream(
                    "workflows::intelligence::test",
                    "Connection test failed.",
                    err.to_string(),
                )
                .log_diagnostic();
                Ok(LlmConnectionTestResponse {
                    ok: false,
                    latency_ms,
                    model: cfg.model,
                    message: "Connection failed".to_owned(),
                })
            }
        }
    }

    pub async fn scene_to_tags(
        &self,
        principal: &Principal,
        payload: SceneToTagsPayload,
    ) -> Result<SceneToTagsResponse, WorkflowError> {
        AuthService::require_owner(principal)?;
        let desc = payload.description.trim();
        if desc.is_empty() {
            return Err(WorkflowError::Validation(
                "description must not be empty".to_owned(),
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
            .map_err(|_| WorkflowError::Internal("dictionary lock poisoned".to_owned()))?;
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

    fn load_llm_config(&self) -> Result<ResolvedLlmConfig, WorkflowError> {
        let map = self.store.load_settings_map()?;
        let reg = ConfigRegistry::embedded().map_err(|e| WorkflowError::Internal(e.to_string()))?;
        Ok(ResolvedLlmConfig {
            enabled: reg.resolve_bool("llmEnabled", Some(&map)).unwrap_or(false),
            base_url: reg
                .resolve_str("llmBaseUrl", Some(&map))
                .unwrap_or("")
                .to_owned(),
            model: reg
                .resolve_str("llmModel", Some(&map))
                .unwrap_or("gpt-4o-mini")
                .to_owned(),
            timeout: reg.resolve_duration_secs("llmTimeoutSecs", Some(&map), 12),
            temperature: reg
                .resolve_float("llmTemperature", Some(&map))
                .unwrap_or(0.2) as f32,
        })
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
        cfg: &ResolvedLlmConfig,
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
            temperature: cfg.temperature,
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
            .timeout(cfg.timeout)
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

fn build_llm_view(cfg: &ResolvedLlmConfig, key: Option<&str>) -> LlmSettingsView {
    let (has_api_key, api_key_preview) = match key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(secret) => (true, mask_api_key(secret)),
        None => (false, String::new()),
    };
    LlmSettingsView {
        enabled: cfg.enabled,
        base_url: cfg.base_url.clone(),
        model: cfg.model.clone(),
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
    const NEG_PREFIXES: &[&str] = &[
        "不要", "避免", "禁止", "排除", "没有", "without ", "avoid ", "no ",
    ];
    let (mut positive, mut negative) = (Vec::new(), Vec::new());
    for piece in raw.split([',', '，', '。', ';', '；', '、', '\n']) {
        let trimmed = piece.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if let Some(neg) = NEG_PREFIXES
            .iter()
            .find_map(|p| lower.starts_with(p).then(|| trimmed[p.len()..].trim()))
        {
            if !neg.is_empty() {
                negative.push(neg.to_owned());
            }
        } else {
            positive.push(trimmed.to_owned());
        }
    }
    (positive, negative)
}

fn make_match(
    canonical: String,
    category: u8,
    source_query: &str,
    match_kind: &str,
    translation: Option<String>,
    count: Option<u64>,
    alternatives: Vec<String>,
) -> SceneToTagsMatch {
    let display_text = if match_kind == "raw" {
        canonical.clone()
    } else {
        canonical.replace('_', " ")
    };
    let score = match match_kind {
        "exact" => 1.0,
        "search" => 0.8,
        _ => 0.4,
    };
    SceneToTagsMatch {
        id: canonical.clone(),
        canonical,
        display_text,
        category,
        score,
        source_query: source_query.to_owned(),
        match_kind: match_kind.to_owned(),
        translation,
        count,
        alternatives,
    }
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
        if (lookup.is_nsfw && !include_sensitive) || !seen.insert(canonical.clone()) {
            return None;
        }
        return Some((
            map_tag_group_key(&lookup.group).to_owned(),
            make_match(
                canonical,
                lookup.category,
                query,
                "exact",
                (!lookup.zh.is_empty()).then_some(lookup.zh),
                (lookup.post_count > 0).then_some(lookup.post_count),
                Vec::new(),
            ),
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
        return Some((
            map_tag_group_key(&best.group).to_owned(),
            make_match(
                best.tag.clone(),
                best.category,
                query,
                "search",
                (!best.zh.is_empty()).then_some(best.zh.clone()),
                (best.post_count > 0).then_some(best.post_count),
                alternatives,
            ),
        ));
    }

    if !seen.insert(query.to_owned()) {
        return None;
    }
    Some((
        "scene-lighting".to_owned(),
        make_match(query.to_owned(), 0, query, "raw", None, None, Vec::new()),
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

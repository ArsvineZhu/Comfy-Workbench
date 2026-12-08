use std::collections::{HashMap, HashSet};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use workbench_contracts::{LintDiagnostic, LintSeverity};
use workbench_platform::store::{OptionalExtension, StudioStore, params};

use crate::index::DictionaryIndex;
pub use crate::lint_defaults::default_lint_rules;
use crate::model::{DictionaryError, has_balanced_delimiters, normalize_space_tag, strip_weight};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum LintRule {
    MutuallyExclusive {
        id: String,
        label: String,
        severity: LintSeverity,
        tags: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(default = "default_true")]
        enabled: bool,
    },
    Contradiction {
        id: String,
        label: String,
        severity: LintSeverity,
        left: Vec<String>,
        right: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(default = "default_true")]
        enabled: bool,
    },
}

const fn default_true() -> bool {
    true
}

impl LintRule {
    pub fn id(&self) -> &str {
        match self {
            Self::MutuallyExclusive { id, .. } | Self::Contradiction { id, .. } => id,
        }
    }

    pub fn label(&self) -> &str {
        match self {
            Self::MutuallyExclusive { label, .. } | Self::Contradiction { label, .. } => label,
        }
    }

    pub fn enabled(&self) -> bool {
        match self {
            Self::MutuallyExclusive { enabled, .. } | Self::Contradiction { enabled, .. } => {
                *enabled
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LintRulesDocument {
    pub version: u32,
    #[serde(default)]
    pub exempt_patterns: Vec<String>,
    pub rules: Vec<LintRule>,
}

pub fn validate_lint_rules(doc: &LintRulesDocument) -> Result<LintRulesDocument, DictionaryError> {
    let mut seen_ids = HashSet::new();
    let mut cleaned_rules = Vec::with_capacity(doc.rules.len());

    for (idx, rule) in doc.rules.iter().enumerate() {
        let id = rule.id().trim();
        if id.is_empty() || !seen_ids.insert(id.to_owned()) {
            return Err(DictionaryError::InvalidRule(format!(
                "rule #{} has missing or duplicate id",
                idx + 1
            )));
        }
        let label = rule.label().trim();
        if label.is_empty() {
            return Err(DictionaryError::InvalidRule(format!(
                "rule '{id}' is missing a label"
            )));
        }

        match rule {
            LintRule::MutuallyExclusive {
                severity,
                tags,
                message,
                enabled,
                ..
            } => {
                let clean_tags = clean_list(tags);
                if clean_tags.len() < 2 {
                    return Err(DictionaryError::InvalidRule(format!(
                        "mutually-exclusive rule '{id}' requires at least 2 tags"
                    )));
                }
                cleaned_rules.push(LintRule::MutuallyExclusive {
                    id: id.to_owned(),
                    label: label.to_owned(),
                    severity: *severity,
                    tags: clean_tags,
                    message: clean_opt(message.as_deref()),
                    enabled: *enabled,
                });
            }
            LintRule::Contradiction {
                severity,
                left,
                right,
                message,
                enabled,
                ..
            } => {
                let clean_left = clean_list(left);
                let clean_right = clean_list(right);
                if clean_left.is_empty() || clean_right.is_empty() {
                    return Err(DictionaryError::InvalidRule(format!(
                        "contradiction rule '{id}' requires non-empty left and right tag lists"
                    )));
                }
                cleaned_rules.push(LintRule::Contradiction {
                    id: id.to_owned(),
                    label: label.to_owned(),
                    severity: *severity,
                    left: clean_left,
                    right: clean_right,
                    message: clean_opt(message.as_deref()),
                    enabled: *enabled,
                });
            }
        }
    }

    Ok(LintRulesDocument {
        version: 1,
        exempt_patterns: clean_list(&doc.exempt_patterns),
        rules: cleaned_rules,
    })
}

fn clean_list(items: &[String]) -> Vec<String> {
    items
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn clean_opt(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub fn load_lint_rules(store: &StudioStore) -> Result<LintRulesDocument, DictionaryError> {
    let raw: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT payload_json FROM studio_lint_rules WHERE id = 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(workbench_platform::store::StoreError::from)
    })?;

    let Some(json_str) = raw else {
        return Ok(default_lint_rules());
    };
    match serde_json::from_str::<LintRulesDocument>(&json_str)
        .ok()
        .and_then(|parsed| validate_lint_rules(&parsed).ok())
    {
        Some(doc) => Ok(doc),
        None => Ok(default_lint_rules()),
    }
}

pub fn save_lint_rules(
    store: &StudioStore,
    doc: &LintRulesDocument,
) -> Result<LintRulesDocument, DictionaryError> {
    let validated = validate_lint_rules(doc)?;
    let payload_json = serde_json::to_string(&validated)?;
    let now = Utc::now().to_rfc3339();
    store.with_write(|tx| {
        tx.execute(
            "INSERT INTO studio_lint_rules (id, payload_json, updated_at)
             VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at",
            params![payload_json, now],
        )
        .map_err(workbench_platform::store::StoreError::from)?;
        Ok::<(), DictionaryError>(())
    })?;
    Ok(validated)
}

fn is_exempt(raw: &str, exempt_patterns: &[String]) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.eq_ignore_ascii_case("BREAK")
        || trimmed.eq_ignore_ascii_case("AND")
        || trimmed.starts_with("<lora:")
        || trimmed.starts_with("embedding:")
    {
        return true;
    }
    let key = normalize_space_tag(&strip_weight(trimmed));
    exempt_patterns.iter().any(|pattern| {
        let pat = normalize_space_tag(pattern);
        if pat.is_empty() {
            return false;
        }
        if let Some(prefix) = pat.strip_suffix('*') {
            key.starts_with(prefix)
        } else {
            key == pat
        }
    })
}

/// Lint positive and negative prompt tags for syntax, duplicates, cross-polarity,
/// semantic rule conflicts, and unknown tags (with spellcheck suggestions when `dict` is provided).
pub fn lint_prompt(
    positive_tags: &[String],
    negative_tags: &[String],
    rules: &LintRulesDocument,
    dict: Option<&DictionaryIndex>,
) -> Vec<LintDiagnostic> {
    let mut diagnostics = Vec::new();

    for raw in positive_tags.iter().chain(negative_tags.iter()) {
        if !has_balanced_delimiters(raw) {
            diagnostics.push(LintDiagnostic {
                rule_id: "syntax:unbalanced-delimiters".to_owned(),
                severity: LintSeverity::Warning,
                message: format!("Unbalanced parentheses or brackets in '{raw}'"),
                tag: Some(raw.clone()),
                suggestion: None,
            });
        }
    }

    collect_duplicates(positive_tags, "duplicate:positive", &mut diagnostics);
    collect_duplicates(negative_tags, "duplicate:negative", &mut diagnostics);

    let mut pos_keys: HashMap<String, String> = HashMap::new();
    for raw in positive_tags {
        let clean = strip_weight(raw);
        let key = normalize_space_tag(&clean);
        if !key.is_empty() && !key.eq_ignore_ascii_case("break") && !key.eq_ignore_ascii_case("and")
        {
            pos_keys.entry(key).or_insert(clean);
        }
    }

    let mut reported_cross = HashSet::new();
    for raw in negative_tags {
        let clean = strip_weight(raw);
        let key = normalize_space_tag(&clean);
        if pos_keys.contains_key(&key) && reported_cross.insert(key.clone()) {
            diagnostics.push(LintDiagnostic {
                rule_id: "cross-polarity".to_owned(),
                severity: LintSeverity::Warning,
                message: format!("Tag '{clean}' appears in both positive and negative prompts"),
                tag: Some(clean),
                suggestion: None,
            });
        }
    }

    let mut active_pos: HashMap<String, String> = HashMap::new();
    for raw in positive_tags {
        if is_exempt(raw, &rules.exempt_patterns) {
            continue;
        }
        let clean = strip_weight(raw);
        let key = normalize_space_tag(&clean);
        if !key.is_empty() {
            active_pos.entry(key).or_insert(clean);
        }
    }

    evaluate_rule_conflicts(&active_pos, rules, &mut diagnostics);
    if let Some(dictionary) = dict {
        collect_unknown_tags(positive_tags, rules, dictionary, &mut diagnostics);
    }
    diagnostics
}

fn evaluate_rule_conflicts(
    active_pos: &HashMap<String, String>,
    rules: &LintRulesDocument,
    diagnostics: &mut Vec<LintDiagnostic>,
) {
    for rule in &rules.rules {
        if !rule.enabled() {
            continue;
        }
        match rule {
            LintRule::MutuallyExclusive {
                id,
                label,
                severity,
                tags,
                message,
                ..
            } => {
                let matched: Vec<String> = tags
                    .iter()
                    .filter_map(|tag| active_pos.get(&normalize_space_tag(tag)).cloned())
                    .collect();
                if matched.len() >= 2 {
                    let msg = message
                        .clone()
                        .unwrap_or_else(|| format!("{label}: {}", matched.join(" / ")));
                    diagnostics.push(LintDiagnostic {
                        rule_id: id.clone(),
                        severity: *severity,
                        message: msg,
                        tag: matched.first().cloned(),
                        suggestion: None,
                    });
                }
            }
            LintRule::Contradiction {
                id,
                label,
                severity,
                left,
                right,
                message,
                ..
            } => {
                let left_hits: Vec<String> = left
                    .iter()
                    .filter_map(|tag| active_pos.get(&normalize_space_tag(tag)).cloned())
                    .collect();
                let right_hits: Vec<String> = right
                    .iter()
                    .filter_map(|tag| active_pos.get(&normalize_space_tag(tag)).cloned())
                    .collect();
                if !left_hits.is_empty() && !right_hits.is_empty() {
                    let msg = message.clone().unwrap_or_else(|| {
                        format!(
                            "{label}: {} <-> {}",
                            left_hits.join(", "),
                            right_hits.join(", ")
                        )
                    });
                    diagnostics.push(LintDiagnostic {
                        rule_id: id.clone(),
                        severity: *severity,
                        message: msg,
                        tag: left_hits.first().cloned(),
                        suggestion: None,
                    });
                }
            }
        }
    }
}

fn collect_unknown_tags(
    positive_tags: &[String],
    rules: &LintRulesDocument,
    dictionary: &DictionaryIndex,
    diagnostics: &mut Vec<LintDiagnostic>,
) {
    for raw in positive_tags {
        if is_exempt(raw, &rules.exempt_patterns) {
            continue;
        }
        let clean = strip_weight(raw);
        if clean.is_empty() {
            continue;
        }
        let (lookup, suggestions) = dictionary.lookup_with_suggestions(&clean, 3);
        if !lookup.found {
            let suggestion = suggestions.first().cloned();
            let message = if suggestions.is_empty() {
                format!("Unknown tag '{clean}'")
            } else {
                format!(
                    "Unknown tag '{clean}'; did you mean: {}",
                    suggestions.join(", ")
                )
            };
            diagnostics.push(LintDiagnostic {
                rule_id: "unknown-tag".to_owned(),
                severity: LintSeverity::Info,
                message,
                tag: Some(clean),
                suggestion,
            });
        }
    }
}

fn collect_duplicates(tags: &[String], rule_id: &str, out: &mut Vec<LintDiagnostic>) {
    let mut counts: HashMap<String, (usize, String)> = HashMap::new();
    for raw in tags {
        let clean = strip_weight(raw);
        let key = normalize_space_tag(&clean);
        if key.is_empty() || key.eq_ignore_ascii_case("break") || key.eq_ignore_ascii_case("and") {
            continue;
        }
        let entry = counts.entry(key).or_insert_with(|| (0, clean));
        entry.0 += 1;
    }
    for (_, (count, display)) in counts {
        if count > 1 {
            out.push(LintDiagnostic {
                rule_id: rule_id.to_owned(),
                severity: LintSeverity::Info,
                message: format!("Duplicate tag '{display}' appears {count} times"),
                tag: Some(display),
                suggestion: None,
            });
        }
    }
}

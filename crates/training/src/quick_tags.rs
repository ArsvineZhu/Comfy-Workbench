use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::error::TrainingError;

pub const DEFAULT_LIGHTING_TAGS_TXT: &str = include_str!("../spec/lighting_tags.txt");
pub const DEFAULT_TAG_BLACKLIST_TXT: &str = include_str!("../spec/tag_blacklist.txt");

const MAX_GROUPS: usize = 24;
const MAX_GROUP_NAME_LEN: usize = 64;
const MAX_TAGS_PER_GROUP: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickTagGroup {
    pub name: String,
    pub tags: Vec<String>,
}

#[must_use]
pub fn normalize_lora_tag(raw: &str) -> String {
    let lower = raw
        .trim()
        .to_lowercase()
        .replace("\\(", "(")
        .replace("\\)", ")")
        .replace('_', " ");
    let mut out = String::with_capacity(lower.len());
    let mut prev_ws = false;
    for ch in lower.chars() {
        if ch.is_whitespace() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

#[must_use]
pub fn parse_word_list(raw: &str) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let norm = normalize_lora_tag(trimmed);
        if !norm.is_empty() {
            set.insert(norm);
        }
    }
    set
}

#[must_use]
pub fn default_lighting_vocab() -> BTreeSet<String> {
    parse_word_list(DEFAULT_LIGHTING_TAGS_TXT)
}

#[must_use]
pub fn default_tag_blacklist() -> BTreeSet<String> {
    parse_word_list(DEFAULT_TAG_BLACKLIST_TXT)
}

#[must_use]
pub fn build_effective_blacklist(
    extra_blacklist: &[String],
    keep_tags: &[String],
) -> BTreeSet<String> {
    let mut out = default_tag_blacklist();
    for tag in extra_blacklist {
        let norm = normalize_lora_tag(tag);
        if !norm.is_empty() {
            out.insert(norm);
        }
    }
    for tag in keep_tags {
        let norm = normalize_lora_tag(tag);
        out.remove(&norm);
    }
    out
}

fn collapse_spaces(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn validate_quick_tag_groups(
    groups: &[QuickTagGroup],
) -> Result<Vec<QuickTagGroup>, TrainingError> {
    if groups.len() > MAX_GROUPS {
        return Err(TrainingError::InvalidInput(format!(
            "quickTagGroups supports at most {MAX_GROUPS} categories"
        )));
    }
    let mut out = Vec::with_capacity(groups.len());
    let mut seen_names = BTreeSet::new();
    for entry in groups {
        let name = collapse_spaces(entry.name.trim());
        if name.is_empty() {
            return Err(TrainingError::InvalidInput(
                "Quick tag category name must be non-empty".to_owned(),
            ));
        }
        if name.chars().count() > MAX_GROUP_NAME_LEN {
            return Err(TrainingError::InvalidInput(format!(
                "Quick tag category name exceeds {MAX_GROUP_NAME_LEN} chars"
            )));
        }
        let folded = name.to_lowercase();
        if !seen_names.insert(folded) {
            return Err(TrainingError::InvalidInput(format!(
                "Duplicate quick tag category: {name}"
            )));
        }
        if entry.tags.len() > MAX_TAGS_PER_GROUP {
            return Err(TrainingError::InvalidInput(format!(
                "Quick tag category '{name}' supports at most {MAX_TAGS_PER_GROUP} tags"
            )));
        }
        let mut tags = Vec::new();
        let mut seen_tags = BTreeSet::new();
        for raw_tag in &entry.tags {
            let norm = normalize_lora_tag(raw_tag);
            if !norm.is_empty() && seen_tags.insert(norm.clone()) {
                tags.push(norm);
            }
        }
        out.push(QuickTagGroup { name, tags });
    }
    Ok(out)
}

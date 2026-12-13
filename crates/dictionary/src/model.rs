use serde::{Deserialize, Serialize};
use thiserror::Error;
use workbench_contracts::ApiError;
use workbench_platform::error::DiagnosticError;

pub const SNAPSHOT_FORMAT_VERSION: u32 = 1;

#[derive(Debug, Error)]
pub enum DictionaryError {
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("csv error: {0}")]
    Csv(#[from] csv::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("snapshot codec error: {0}")]
    Postcard(#[from] postcard::Error),
    #[error("store error: {0}")]
    Store(#[from] workbench_platform::store::StoreError),
    #[error("locked dictionary checksum mismatch: {0}")]
    ChecksumMismatch(String),
    #[error("invalid keyword-lock.json: {0}")]
    InvalidLock(String),
    #[error("wrong record count in {filename}: expected {expected}, got {actual}")]
    InvalidRecordCount {
        filename: String,
        expected: usize,
        actual: usize,
    },
    #[error("unexpected CSV schema in {0}")]
    InvalidSchema(String),
    #[error("unsupported snapshot format version: {0}")]
    UnsupportedVersion(u32),
    #[error("dictionary snapshot differs from locked sources")]
    SnapshotDrift,
    #[error("invalid lint rule: {0}")]
    InvalidRule(String),
    #[error("invalid tag: {0}")]
    InvalidTag(String),
}

impl DictionaryError {
    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::InvalidRule(msg) | Self::InvalidTag(msg) => {
                DiagnosticError::validation(msg.clone()).with_context("dictionary")
            }
            Self::Store(err) => DiagnosticError::from(err).with_context("dictionary"),
            other => DiagnosticError::internal("dictionary", other.to_string()),
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.to_diagnostic_error().to_api_error()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub enum TagCategory {
    General,
    Artist,
    Copyright,
    Character,
    Meta,
    Unknown,
}

impl TagCategory {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::General => "General",
            Self::Artist => "Artist",
            Self::Copyright => "Copyright",
            Self::Character => "Character",
            Self::Meta => "Meta",
            Self::Unknown => "Unknown",
        }
    }

    pub const fn as_danbooru_id(self) -> u8 {
        match self {
            Self::General => 0,
            Self::Artist => 1,
            Self::Copyright => 3,
            Self::Character => 4,
            Self::Meta => 5,
            Self::Unknown => 255,
        }
    }

    pub fn from_danbooru_id(raw: &str) -> Self {
        match raw.trim() {
            "0" => Self::General,
            "1" => Self::Artist,
            "3" => Self::Copyright,
            "4" => Self::Character,
            "5" => Self::Meta,
            _ => Self::Unknown,
        }
    }

    pub fn parse_flexible(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let lower = trimmed.to_lowercase();
        match lower.as_str() {
            "0" | "general" | "通用" => Some(Self::General),
            "1" | "artist" | "画师" => Some(Self::Artist),
            "3" | "copyright" | "作品" | "版权" => Some(Self::Copyright),
            "4" | "character" | "角色" => Some(Self::Character),
            "5" | "meta" | "元标签" => Some(Self::Meta),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TagGroup {
    Nsfw,
    Subject,
    Appearance,
    Wardrobe,
    Pose,
    Composition,
    Scene,
    Other,
}

impl TagGroup {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Nsfw => "nsfw",
            Self::Subject => "subject",
            Self::Appearance => "appearance",
            Self::Wardrobe => "wardrobe",
            Self::Pose => "pose",
            Self::Composition => "composition",
            Self::Scene => "scene",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotSource {
    pub filename: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DictionaryEntry {
    pub canonical: String,
    pub category: TagCategory,
    pub post_count: u64,
    pub aliases: Vec<String>,
    pub translation: String,
    pub wiki: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DictionarySnapshot {
    pub version: u32,
    pub revision: String,
    pub sources: Vec<SnapshotSource>,
    pub entries: Vec<DictionaryEntry>,
}

/// Normalize a Danbooru tag to lowercase single-spaced form with unescaped parens.
pub fn normalize_space_tag(raw: &str) -> String {
    let unescaped = raw.trim().replace("\\(", "(").replace("\\)", ")");
    let lower = unescaped.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut pending_space = false;
    for ch in lower.chars() {
        if ch == '_' || ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(ch);
        }
    }
    out
}

/// Normalize a Danbooru tag to canonical lowercase underscore-joined form.
pub fn normalize_under_tag(raw: &str) -> String {
    let unescaped = raw.trim().replace("\\(", "(").replace("\\)", ")");
    let lower = unescaped.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut pending_under = false;
    for ch in lower.chars() {
        if ch == '_' || ch.is_whitespace() {
            if !out.is_empty() {
                pending_under = true;
            }
        } else {
            if pending_under {
                out.push('_');
                pending_under = false;
            }
            out.push(ch);
        }
    }
    out
}

/// Canonical dictionary lookup key (`normalize_under_tag`).
pub fn normalize_tag(raw: &str) -> String {
    normalize_under_tag(raw)
}

/// Strip outer ComfyUI/A1111 prompt weighting wrappers like `(tag:1.2)` or `((tag))`.
pub fn strip_weight(raw: &str) -> String {
    let mut current = raw.trim();
    loop {
        if let Some(inner) = current.strip_prefix('(').and_then(|s| s.strip_suffix(')')) {
            if inner.ends_with('\\') {
                break;
            }
            if let Some((body, weight)) = inner.rsplit_once(':')
                && is_numeric_weight(weight.trim())
            {
                current = body.trim();
                continue;
            }
            current = inner.trim();
            continue;
        }
        if let Some(inner) = current.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            if inner.ends_with('\\') {
                break;
            }
            current = inner.trim();
            continue;
        }
        break;
    }
    current.to_owned()
}

fn is_numeric_weight(raw: &str) -> bool {
    !raw.is_empty() && raw.parse::<f64>().is_ok()
}

/// Return true if unescaped `()` and `[]` delimiters in `raw` are balanced.
pub fn has_balanced_delimiters(raw: &str) -> bool {
    let mut stack: Vec<char> = Vec::new();
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        match ch {
            '(' | '[' => stack.push(ch),
            ')' if stack.pop() != Some('(') => return false,
            ']' if stack.pop() != Some('[') => return false,
            _ => {}
        }
    }
    stack.is_empty()
}

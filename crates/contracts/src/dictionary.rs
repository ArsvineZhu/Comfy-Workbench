use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

const fn default_true() -> bool {
    true
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, JsonSchema,
)]
#[serde(rename_all = "lowercase")]
pub enum TagGroupId {
    Nsfw,
    Subject,
    Appearance,
    Wardrobe,
    Pose,
    Composition,
    Scene,
    Other,
}

impl TagGroupId {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryEntryDto {
    pub tag: String,
    pub zh: String,
    pub category: u8,
    pub post_count: u64,
    pub aliases: Vec<String>,
    pub group: String,
    pub is_nsfw: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DictionarySearchResult {
    pub query: String,
    pub total: u32,
    pub entries: Vec<DictionaryEntryDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TagLookupItem {
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub canonical: Option<String>,
    pub zh: String,
    pub category: u8,
    pub post_count: u64,
    pub group: String,
    pub is_nsfw: bool,
    pub found: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TagLookupResult {
    pub items: Vec<TagLookupItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum LintSeverity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LintDiagnostic {
    pub rule_id: String,
    pub severity: LintSeverity,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub suggestion: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum LintRule {
    MutuallyExclusive {
        id: String,
        label: String,
        severity: LintSeverity,
        tags: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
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
        #[ts(optional)]
        message: Option<String>,
        #[serde(default = "default_true")]
        enabled: bool,
    },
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LintRulesDocument {
    pub version: u32,
    #[serde(default)]
    pub exempt_patterns: Vec<String>,
    pub rules: Vec<LintRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CustomTagEntryDto {
    pub canonical: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub translation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub post_count: Option<u64>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub wiki: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CustomTagsResponse {
    pub revision: String,
    pub files: Vec<String>,
    pub entries: Vec<CustomTagEntryDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub directory: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WhitelistTagRequest {
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub translation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WhitelistTagResponse {
    pub ok: bool,
    pub tag: String,
    pub revision: String,
    pub entry_count: usize,
}

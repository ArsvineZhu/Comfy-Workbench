use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::dictionary::LintSeverity;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DatasetAuditIssue {
    pub code: String,
    pub severity: LintSeverity,
    pub message: String,
    pub sha256s: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tag: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DatasetAuditSummaryStats {
    pub total_raw: u32,
    pub excluded_count: u32,
    pub corrupt_count: u32,
    pub active_count: u32,
    pub gold_res_count: u32,
    pub medium_res_count: u32,
    pub low_res_count: u32,
    pub downscale_count: u32,
    pub duplicate_cluster_count: u32,
    pub untagged_count: u32,
    pub tagged_count: u32,
    pub lighting_covered_count: u32,
    pub unique_tag_count: u32,
    pub avg_tags_per_image: f64,
    pub char_quota_warn_pct: f64,
    pub min_short_side_warn: u32,
    pub max_long_side: u32,
    pub dhash_max_distance: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditCorruptFile {
    pub sha256: String,
    pub rel_path: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditLowResFile {
    pub sha256: String,
    pub rel_path: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditBucketEntry {
    pub width: u32,
    pub height: u32,
    pub label: String,
    pub count: u32,
    pub percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditFolderEntry {
    pub folder: String,
    pub count: u32,
    pub percent: f64,
    pub warn: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditDuplicateMember {
    pub sha256: String,
    pub rel_path: String,
    pub width: u32,
    pub height: u32,
    pub min_distance: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditDuplicateCluster {
    pub index: u32,
    pub members: Vec<AuditDuplicateMember>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditCharacterEntry {
    pub name: String,
    pub count: u32,
    pub percent: f64,
    pub warn: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditTagFreqEntry {
    pub name: String,
    pub count: u32,
    pub percent: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditTagOutlier {
    pub sha256: String,
    pub rel_path: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DatasetAuditReport {
    pub project_name: String,
    pub summary: DatasetAuditSummaryStats,
    pub corrupt_files: Vec<AuditCorruptFile>,
    pub low_res_files: Vec<AuditLowResFile>,
    pub buckets: Vec<AuditBucketEntry>,
    pub folders: Vec<AuditFolderEntry>,
    pub duplicate_clusters: Vec<AuditDuplicateCluster>,
    pub characters: Vec<AuditCharacterEntry>,
    pub styles: Vec<AuditTagFreqEntry>,
    pub lighting: Vec<AuditTagFreqEntry>,
    pub tag_stats: Vec<AuditTagFreqEntry>,
    pub no_lighting_files: Vec<String>,
    pub tag_outliers: Vec<AuditTagOutlier>,
    pub trigger_word_coverage: f64,
    pub top_tags: BTreeMap<String, u32>,
    pub issues: Vec<DatasetAuditIssue>,
}

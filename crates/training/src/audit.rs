use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use workbench_contracts::{DatasetAuditIssue, DatasetAuditSummary, LintSeverity};

pub use crate::audit_image::{
    DuplicateCluster, DuplicateMember, ImageAuditRecord, assign_sdxl_bucket, cluster_duplicates,
    compute_dhash, hamming_distance, inspect_audit_items,
};
use crate::quick_tags::{build_effective_blacklist, default_lighting_vocab, normalize_lora_tag};

#[derive(Debug, Clone)]
pub struct AuditConfig {
    pub project_name: String,
    pub trigger_word: String,
    pub general_threshold: f64,
    pub extra_blacklist: Vec<String>,
    pub keep_tags: Vec<String>,
    pub min_short_side_warn: u32,
    pub max_long_side: u32,
    pub dhash_max_distance: u32,
    pub char_quota_warn_pct: f64,
}

impl Default for AuditConfig {
    fn default() -> Self {
        Self {
            project_name: String::new(),
            trigger_word: String::new(),
            general_threshold: 0.35,
            extra_blacklist: Vec::new(),
            keep_tags: Vec::new(),
            min_short_side_warn: 512,
            max_long_side: 1536,
            dhash_max_distance: 6,
            char_quota_warn_pct: 25.0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AuditInputItem {
    pub sha256: String,
    pub group_folder: String,
    pub excluded: bool,
    pub disk_path: PathBuf,
    pub caption_override: Option<String>,
    pub raw_general_tags: BTreeMap<String, f64>,
    pub raw_character_tags: BTreeMap<String, f64>,
    pub user_added_tags: Vec<String>,
    pub user_removed_tags: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketCount {
    pub width: u32,
    pub height: u32,
    pub label: String,
    pub count: usize,
    pub percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagFreqEntry {
    pub name: String,
    pub count: usize,
    pub percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditIssueRecord {
    pub severity: String,
    pub code: String,
    pub message: String,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetAuditReport {
    pub project_name: String,
    pub total_items: usize,
    pub active_count: usize,
    pub excluded_count: usize,
    pub corrupt_count: usize,
    pub gold_res_count: usize,
    pub medium_res_count: usize,
    pub low_res_count: usize,
    pub downscale_count: usize,
    pub tagged_count: usize,
    pub untagged_count: usize,
    pub trigger_covered_count: usize,
    pub lighting_covered_count: usize,
    pub unique_tag_count: usize,
    pub avg_tags_per_image: f64,
    pub buckets: Vec<BucketCount>,
    pub duplicate_clusters: Vec<DuplicateCluster>,
    pub top_tags: Vec<TagFreqEntry>,
    pub issues: Vec<AuditIssueRecord>,
}

#[must_use]
pub fn build_effective_caption_tags(
    item: &AuditInputItem,
    cfg: &AuditConfig,
    blacklist: &BTreeSet<String>,
) -> Vec<String> {
    if let Some(override_text) = &item.caption_override {
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for part in override_text.split(',') {
            let norm = normalize_lora_tag(part);
            if !norm.is_empty() && seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
        return out;
    }

    let mut scored: Vec<(String, f64)> = item
        .raw_general_tags
        .iter()
        .filter(|(_, score)| **score >= cfg.general_threshold)
        .map(|(tag, score)| (normalize_lora_tag(tag), *score))
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut seen = BTreeSet::new();
    let mut cleaned = Vec::new();
    let trigger = normalize_lora_tag(&cfg.trigger_word);
    if !trigger.is_empty() && seen.insert(trigger.clone()) {
        cleaned.push(trigger);
    }

    for added in &item.user_added_tags {
        let norm = normalize_lora_tag(added);
        if !norm.is_empty() && !item.user_removed_tags.contains(&norm) && seen.insert(norm.clone())
        {
            cleaned.push(norm);
        }
    }
    for (tag, _score) in scored {
        if tag.is_empty()
            || blacklist.contains(&tag)
            || item.user_removed_tags.contains(&tag)
            || !seen.insert(tag.clone())
        {
            continue;
        }
        cleaned.push(tag);
    }
    cleaned
}

#[allow(clippy::cast_precision_loss)]
fn pct(part: usize, total: usize) -> f64 {
    if total == 0 {
        0.0
    } else {
        ((part as f64 / total as f64) * 1000.0).round() / 10.0
    }
}

#[derive(Default)]
struct AuditCounters {
    active_count: usize,
    excluded_count: usize,
    corrupt_count: usize,
    gold_res_count: usize,
    medium_res_count: usize,
    low_res_count: usize,
    downscale_count: usize,
    tagged_count: usize,
    trigger_covered_count: usize,
    lighting_covered_count: usize,
    total_tag_instances: usize,
    bucket_counts: BTreeMap<(u32, u32), usize>,
    tag_counts: BTreeMap<String, usize>,
    issues: Vec<AuditIssueRecord>,
}

fn tally_item(
    item: &AuditInputItem,
    rec: &ImageAuditRecord,
    cfg: &AuditConfig,
    blacklist: &BTreeSet<String>,
    lighting_vocab: &BTreeSet<String>,
    trigger_norm: &str,
    acc: &mut AuditCounters,
) {
    if rec.excluded {
        acc.excluded_count += 1;
        return;
    }
    if rec.corrupt {
        acc.corrupt_count += 1;
        acc.issues.push(AuditIssueRecord {
            severity: "error".to_owned(),
            code: "CORRUPT_IMAGE".to_owned(),
            message: format!("Failed to decode image: {}", rec.error),
            sha256: Some(rec.sha256.clone()),
        });
        return;
    }

    acc.active_count += 1;
    *acc.bucket_counts.entry(rec.bucket).or_insert(0) += 1;
    if rec.short_side >= 768 {
        acc.gold_res_count += 1;
    } else if rec.short_side >= cfg.min_short_side_warn {
        acc.medium_res_count += 1;
    } else {
        acc.low_res_count += 1;
        acc.issues.push(AuditIssueRecord {
            severity: "warning".to_owned(),
            code: "LOW_RESOLUTION".to_owned(),
            message: format!(
                "Short side {}px is below {}px threshold ({}x{})",
                rec.short_side, cfg.min_short_side_warn, rec.width, rec.height
            ),
            sha256: Some(rec.sha256.clone()),
        });
    }
    if rec.long_side > cfg.max_long_side {
        acc.downscale_count += 1;
    }

    let has_tags = item.caption_override.is_some()
        || !item.raw_general_tags.is_empty()
        || !item.user_added_tags.is_empty();
    if !has_tags {
        return;
    }
    acc.tagged_count += 1;
    let cleaned = build_effective_caption_tags(item, cfg, blacklist);
    acc.total_tag_instances += cleaned.len();
    if !trigger_norm.is_empty() && cleaned.iter().any(|t| t == trigger_norm) {
        acc.trigger_covered_count += 1;
    }
    if cleaned.iter().any(|t| lighting_vocab.contains(t)) {
        acc.lighting_covered_count += 1;
    }
    if cleaned.len() < 12 || cleaned.len() > 60 {
        acc.issues.push(AuditIssueRecord {
            severity: "info".to_owned(),
            code: "TAG_COUNT_OUTLIER".to_owned(),
            message: format!("Cleaned tag count {} outside 12..=60", cleaned.len()),
            sha256: Some(rec.sha256.clone()),
        });
    }
    for tag in cleaned {
        *acc.tag_counts.entry(tag).or_insert(0) += 1;
    }
}

#[must_use]
#[allow(clippy::cast_precision_loss)]
pub fn run_dataset_audit(items: &[AuditInputItem], cfg: &AuditConfig) -> DatasetAuditReport {
    let records = inspect_audit_items(items);
    let blacklist = build_effective_blacklist(&cfg.extra_blacklist, &cfg.keep_tags);
    let lighting_vocab = default_lighting_vocab();
    let trigger_norm = normalize_lora_tag(&cfg.trigger_word);

    let mut acc = AuditCounters::default();
    for (item, rec) in items.iter().zip(records.iter()) {
        tally_item(
            item,
            rec,
            cfg,
            &blacklist,
            &lighting_vocab,
            &trigger_norm,
            &mut acc,
        );
    }

    let duplicate_clusters = cluster_duplicates(&records, cfg.dhash_max_distance);
    for cluster in &duplicate_clusters {
        acc.issues.push(AuditIssueRecord {
            severity: "warning".to_owned(),
            code: "NEAR_DUPLICATE_CLUSTER".to_owned(),
            message: format!(
                "Duplicate cluster #{} contains {} similar images (dHash <= {})",
                cluster.index,
                cluster.members.len(),
                cfg.dhash_max_distance
            ),
            sha256: cluster.members.first().map(|m| m.sha256.clone()),
        });
    }

    let mut buckets: Vec<BucketCount> = acc
        .bucket_counts
        .into_iter()
        .map(|((w, h), count)| BucketCount {
            width: w,
            height: h,
            label: format!("{w}x{h}"),
            count,
            percent: pct(count, acc.active_count),
        })
        .collect();
    buckets.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| (a.width, a.height).cmp(&(b.width, b.height)))
    });

    let unique_tag_count = acc.tag_counts.len();
    let mut top_tags: Vec<TagFreqEntry> = acc
        .tag_counts
        .into_iter()
        .map(|(name, count)| TagFreqEntry {
            name,
            count,
            percent: pct(count, acc.tagged_count),
        })
        .collect();
    top_tags.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
    top_tags.truncate(100);

    let avg_tags_per_image = if acc.tagged_count > 0 {
        ((acc.total_tag_instances as f64 / acc.tagged_count as f64) * 10.0).round() / 10.0
    } else {
        0.0
    };

    DatasetAuditReport {
        project_name: cfg.project_name.clone(),
        total_items: items.len(),
        active_count: acc.active_count,
        excluded_count: acc.excluded_count,
        corrupt_count: acc.corrupt_count,
        gold_res_count: acc.gold_res_count,
        medium_res_count: acc.medium_res_count,
        low_res_count: acc.low_res_count,
        downscale_count: acc.downscale_count,
        tagged_count: acc.tagged_count,
        untagged_count: acc.active_count.saturating_sub(acc.tagged_count),
        trigger_covered_count: acc.trigger_covered_count,
        lighting_covered_count: acc.lighting_covered_count,
        unique_tag_count,
        avg_tags_per_image,
        buckets,
        duplicate_clusters,
        top_tags,
        issues: acc.issues,
    }
}

impl DatasetAuditReport {
    #[must_use]
    #[allow(clippy::cast_precision_loss)]
    pub fn to_contract_summary(&self) -> DatasetAuditSummary {
        let duplicate_groups = self
            .duplicate_clusters
            .iter()
            .map(|c| c.members.iter().map(|m| m.sha256.clone()).collect())
            .collect();
        let trigger_word_coverage = if self.tagged_count > 0 {
            ((self.trigger_covered_count as f64 / self.tagged_count as f64) * 1000.0).round()
                / 1000.0
        } else {
            0.0
        };
        let top_tags = self
            .top_tags
            .iter()
            .map(|t| (t.name.clone(), u32::try_from(t.count).unwrap_or(u32::MAX)))
            .collect();
        let issues = self
            .issues
            .iter()
            .map(|i| DatasetAuditIssue {
                code: i.code.clone(),
                severity: match i.severity.as_str() {
                    "error" => LintSeverity::Error,
                    "warning" => LintSeverity::Warning,
                    _ => LintSeverity::Info,
                },
                message: i.message.clone(),
                sha256s: i.sha256.iter().cloned().collect(),
                tag: None,
            })
            .collect();

        DatasetAuditSummary {
            project_name: self.project_name.clone(),
            total_items: u32::try_from(self.total_items).unwrap_or(u32::MAX),
            included_items: u32::try_from(self.active_count).unwrap_or(u32::MAX),
            excluded_items: u32::try_from(self.excluded_count).unwrap_or(u32::MAX),
            duplicate_groups,
            trigger_word_coverage,
            top_tags,
            issues,
        }
    }
}

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use workbench_contracts::{
    AuditBucketEntry, AuditCharacterEntry, AuditCorruptFile, AuditFolderEntry, AuditLowResFile,
    AuditTagFreqEntry, AuditTagOutlier, DatasetAuditIssue, DatasetAuditReport,
    DatasetAuditSummaryStats, LintSeverity,
};

pub use crate::audit_image::{
    ImageAuditRecord, assign_sdxl_bucket, cluster_duplicates, compute_dhash, hamming_distance,
    inspect_audit_items,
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

#[derive(Debug, Default, Clone)]
pub struct AuditInputItem {
    pub sha256: String,
    pub group_folder: String,
    pub excluded: bool,
    pub disk_path: PathBuf,
    pub caption_override: Option<String>,
    pub raw_general_tags: BTreeMap<String, f64>,
    pub raw_character_tags: BTreeMap<String, f64>,
    pub raw_style_tags: BTreeMap<String, f64>,
    pub raw_rating_tags: BTreeMap<String, f64>,
    pub user_added_tags: Vec<String>,
    pub user_removed_tags: BTreeSet<String>,
}

/// Build pure model auto-generated cleaned tags (without `caption_override` or manual tag revisions),
/// matching v1 `cleaned_general_tags`.
#[must_use]
pub fn build_auto_caption_tags(
    raw_general_tags: &BTreeMap<String, f64>,
    cfg: &AuditConfig,
    blacklist: &BTreeSet<String>,
) -> Vec<String> {
    if raw_general_tags.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(String, f64)> = raw_general_tags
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
    for (tag, _score) in scored {
        if tag.is_empty() || blacklist.contains(&tag) || !seen.insert(tag.clone()) {
            continue;
        }
        cleaned.push(tag);
    }
    cleaned
}

/// Infer the highest-scoring Danbooru/PixAI rating label (`general`, `sensitive`, `questionable`, `explicit`).
#[must_use]
pub fn infer_top_rating(raw_rating_tags: &BTreeMap<String, f64>) -> Option<String> {
    raw_rating_tags
        .iter()
        .filter(|(_, score)| score.is_finite())
        .max_by(|(ta, sa), (tb, sb)| sa.total_cmp(sb).then_with(|| ta.cmp(tb)))
        .map(|(tag, _)| tag.trim().to_ascii_lowercase())
        .filter(|tag| !tag.is_empty())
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

fn to_u32(val: usize) -> u32 {
    u32::try_from(val).unwrap_or(u32::MAX)
}

#[derive(Default)]
struct AuditCounters {
    active_count: usize,
    excluded_count: usize,
    gold_res_count: usize,
    medium_res_count: usize,
    low_res_count: usize,
    downscale_count: usize,
    tagged_count: usize,
    trigger_covered_count: usize,
    total_tag_instances: usize,
    bucket_counts: BTreeMap<(u32, u32), usize>,
    folder_counts: BTreeMap<String, usize>,
    char_counts: BTreeMap<String, usize>,
    style_counts: BTreeMap<String, usize>,
    lighting_counts: BTreeMap<String, usize>,
    tag_counts: BTreeMap<String, usize>,
    corrupt_files: Vec<AuditCorruptFile>,
    low_res_files: Vec<AuditLowResFile>,
    no_lighting_files: Vec<String>,
    tag_outliers: Vec<AuditTagOutlier>,
    issues: Vec<DatasetAuditIssue>,
}

#[allow(clippy::too_many_lines)]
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
        acc.corrupt_files.push(AuditCorruptFile {
            sha256: rec.sha256.clone(),
            rel_path: rec.rel_path.clone(),
            error: rec.error.clone(),
        });
        acc.issues.push(DatasetAuditIssue {
            severity: LintSeverity::Error,
            code: "CORRUPT_IMAGE".to_owned(),
            message: format!("Failed to decode image: {}", rec.error),
            sha256s: vec![rec.sha256.clone()],
            tag: None,
        });
        return;
    }

    acc.active_count += 1;
    *acc.bucket_counts.entry(rec.bucket).or_insert(0) += 1;
    let folder_key = if rec.group_folder.is_empty() {
        "_root".to_owned()
    } else {
        rec.group_folder.clone()
    };
    *acc.folder_counts.entry(folder_key).or_insert(0) += 1;

    if rec.short_side >= 768 {
        acc.gold_res_count += 1;
    } else if rec.short_side >= cfg.min_short_side_warn {
        acc.medium_res_count += 1;
    } else {
        acc.low_res_count += 1;
        acc.low_res_files.push(AuditLowResFile {
            sha256: rec.sha256.clone(),
            rel_path: rec.rel_path.clone(),
            width: rec.width,
            height: rec.height,
        });
        acc.issues.push(DatasetAuditIssue {
            severity: LintSeverity::Warning,
            code: "LOW_RESOLUTION".to_owned(),
            message: format!(
                "Short side {}px is below {}px threshold ({}x{})",
                rec.short_side, cfg.min_short_side_warn, rec.width, rec.height
            ),
            sha256s: vec![rec.sha256.clone()],
            tag: None,
        });
    }
    if rec.long_side > cfg.max_long_side {
        acc.downscale_count += 1;
    }

    let has_tags = item.caption_override.is_some()
        || !item.raw_general_tags.is_empty()
        || !item.user_added_tags.is_empty();
    if !has_tags {
        acc.issues.push(DatasetAuditIssue {
            severity: LintSeverity::Warning,
            code: "MISSING_CAPTION".to_owned(),
            message: format!("Asset {} has no tags or caption", rec.rel_path),
            sha256s: vec![rec.sha256.clone()],
            tag: None,
        });
        return;
    }

    acc.tagged_count += 1;
    for (cname, score) in &item.raw_character_tags {
        if *score >= 0.40 {
            let norm = normalize_lora_tag(cname);
            if !norm.is_empty() {
                *acc.char_counts.entry(norm).or_insert(0) += 1;
            }
        }
    }
    for (sname, score) in &item.raw_style_tags {
        if *score >= 0.25 {
            let norm = normalize_lora_tag(sname);
            if !norm.is_empty() {
                *acc.style_counts.entry(norm).or_insert(0) += 1;
            }
        }
    }

    let cleaned = build_effective_caption_tags(item, cfg, blacklist);
    acc.total_tag_instances += cleaned.len();
    if !trigger_norm.is_empty() && cleaned.iter().any(|t| t == trigger_norm) {
        acc.trigger_covered_count += 1;
    }
    let mut matched_lighting = false;
    for tag in &cleaned {
        *acc.tag_counts.entry(tag.clone()).or_insert(0) += 1;
        if lighting_vocab.contains(tag) {
            *acc.lighting_counts.entry(tag.clone()).or_insert(0) += 1;
            matched_lighting = true;
        }
    }
    if !matched_lighting {
        acc.no_lighting_files.push(rec.rel_path.clone());
    }
    if cleaned.len() < 12 || cleaned.len() > 60 {
        acc.tag_outliers.push(AuditTagOutlier {
            sha256: rec.sha256.clone(),
            rel_path: rec.rel_path.clone(),
            count: to_u32(cleaned.len()),
        });
        acc.issues.push(DatasetAuditIssue {
            severity: LintSeverity::Info,
            code: "TAG_COUNT_OUTLIER".to_owned(),
            message: format!("Cleaned tag count {} outside 12..=60", cleaned.len()),
            sha256s: vec![rec.sha256.clone()],
            tag: None,
        });
    }
}

fn sorted_freq_entries(counts: BTreeMap<String, usize>, total: usize) -> Vec<AuditTagFreqEntry> {
    let mut entries: Vec<AuditTagFreqEntry> = counts
        .into_iter()
        .map(|(name, count)| AuditTagFreqEntry {
            name,
            count: to_u32(count),
            percent: pct(count, total),
        })
        .collect();
    entries.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
    entries
}

#[must_use]
#[allow(clippy::cast_precision_loss, clippy::too_many_lines)]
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
        acc.issues.push(DatasetAuditIssue {
            severity: LintSeverity::Warning,
            code: "NEAR_DUPLICATE_CLUSTER".to_owned(),
            message: format!(
                "Duplicate cluster #{} contains {} similar images (dHash <= {})",
                cluster.index,
                cluster.members.len(),
                cfg.dhash_max_distance
            ),
            sha256s: cluster.members.iter().map(|m| m.sha256.clone()).collect(),
            tag: None,
        });
    }

    let mut buckets: Vec<AuditBucketEntry> = acc
        .bucket_counts
        .into_iter()
        .map(|((width, height), count)| AuditBucketEntry {
            width,
            height,
            label: format!("{width}x{height}"),
            count: to_u32(count),
            percent: pct(count, acc.active_count),
        })
        .collect();
    buckets.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| (a.width, a.height).cmp(&(b.width, b.height)))
    });

    let mut folders: Vec<AuditFolderEntry> = acc
        .folder_counts
        .into_iter()
        .map(|(folder, count)| {
            let percent = pct(count, acc.active_count);
            AuditFolderEntry {
                warn: folder != "_root" && percent > cfg.char_quota_warn_pct,
                folder,
                count: to_u32(count),
                percent,
            }
        })
        .collect();
    folders.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.folder.cmp(&b.folder)));

    let mut characters: Vec<AuditCharacterEntry> = acc
        .char_counts
        .into_iter()
        .map(|(name, count)| {
            let percent = pct(count, acc.tagged_count);
            AuditCharacterEntry {
                name,
                count: to_u32(count),
                percent,
                warn: percent > cfg.char_quota_warn_pct,
            }
        })
        .collect();
    characters.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));

    let styles = sorted_freq_entries(acc.style_counts, acc.tagged_count);
    let lighting = sorted_freq_entries(acc.lighting_counts, acc.tagged_count);
    let tag_stats = sorted_freq_entries(acc.tag_counts, acc.tagged_count);
    let unique_tag_count = to_u32(tag_stats.len());
    let top_tags: BTreeMap<String, u32> = tag_stats
        .iter()
        .take(100)
        .map(|t| (t.name.clone(), t.count))
        .collect();

    let avg_tags_per_image = if acc.tagged_count > 0 {
        ((acc.total_tag_instances as f64 / acc.tagged_count as f64) * 10.0).round() / 10.0
    } else {
        0.0
    };
    let trigger_word_coverage = if acc.tagged_count > 0 {
        ((acc.trigger_covered_count as f64 / acc.tagged_count as f64) * 1000.0).round() / 1000.0
    } else {
        0.0
    };
    let lighting_covered_count = acc.tagged_count.saturating_sub(acc.no_lighting_files.len());
    let corrupt_count = to_u32(acc.corrupt_files.len());

    DatasetAuditReport {
        project_name: cfg.project_name.clone(),
        summary: DatasetAuditSummaryStats {
            total_raw: to_u32(items.len()),
            excluded_count: to_u32(acc.excluded_count),
            corrupt_count,
            active_count: to_u32(acc.active_count),
            gold_res_count: to_u32(acc.gold_res_count),
            medium_res_count: to_u32(acc.medium_res_count),
            low_res_count: to_u32(acc.low_res_count),
            downscale_count: to_u32(acc.downscale_count),
            duplicate_cluster_count: to_u32(duplicate_clusters.len()),
            untagged_count: to_u32(acc.active_count.saturating_sub(acc.tagged_count)),
            tagged_count: to_u32(acc.tagged_count),
            lighting_covered_count: to_u32(lighting_covered_count),
            unique_tag_count,
            avg_tags_per_image,
            char_quota_warn_pct: cfg.char_quota_warn_pct,
            min_short_side_warn: cfg.min_short_side_warn,
            max_long_side: cfg.max_long_side,
            dhash_max_distance: cfg.dhash_max_distance,
        },
        corrupt_files: acc.corrupt_files,
        low_res_files: acc.low_res_files,
        buckets,
        folders,
        duplicate_clusters,
        characters,
        styles,
        lighting,
        tag_stats,
        no_lighting_files: acc.no_lighting_files,
        tag_outliers: acc.tag_outliers,
        trigger_word_coverage,
        top_tags,
        issues: acc.issues,
    }
}

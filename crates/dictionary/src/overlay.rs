use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use workbench_contracts::{CustomTagEntryDto, CustomTagsResponse};
use workbench_platform::files::{atomic_write_text, sha256_bytes};

use crate::model::{DictionaryError, TagCategory, normalize_under_tag};

const MAX_CSV_BYTES: u64 = 50 * 1024 * 1024;
const WHITELIST_FILENAME: &str = "user_whitelist.csv";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTagEntry {
    pub canonical: String,
    pub translation: Option<String>,
    pub category: Option<TagCategory>,
    pub post_count: Option<u64>,
    pub aliases: Vec<String>,
    pub wiki: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTagOverlay {
    pub revision: String,
    #[serde(default)]
    pub files: Vec<String>,
    pub entries: Vec<CustomTagEntry>,
}

impl CustomTagOverlay {
    pub fn empty() -> Self {
        Self {
            revision: "empty".to_owned(),
            files: Vec::new(),
            entries: Vec::new(),
        }
    }

    #[must_use]
    pub fn to_response(&self, directory: Option<String>) -> CustomTagsResponse {
        CustomTagsResponse {
            revision: self.revision.clone(),
            files: self.files.clone(),
            entries: self
                .entries
                .iter()
                .map(|entry| CustomTagEntryDto {
                    canonical: entry.canonical.clone(),
                    translation: entry.translation.clone(),
                    category: entry.category.map(|c| c.as_str().to_owned()),
                    post_count: entry.post_count,
                    aliases: entry.aliases.clone(),
                    wiki: entry.wiki.clone(),
                })
                .collect(),
            directory,
        }
    }
}

#[derive(Default)]
struct HeaderColumns {
    canonical: Option<usize>,
    translation: Option<usize>,
    category: Option<usize>,
    aliases: Option<usize>,
    count: Option<usize>,
    wiki: Option<usize>,
}

fn detect_header(row: &csv::StringRecord) -> Option<HeaderColumns> {
    let mut cols = HeaderColumns::default();
    for (idx, cell) in row.iter().enumerate() {
        let key = cell.trim().to_lowercase();
        match key.as_str() {
            "tag" | "name" | "canonical" | "en" | "english" | "keyword" => {
                cols.canonical.get_or_insert(idx);
            }
            "zh" | "zh_cn" | "zh-cn" | "cn" | "cn_name" | "translation" | "chinese" | "中文"
            | "翻译" | "译名" => {
                cols.translation.get_or_insert(idx);
            }
            "category" | "cat" | "type" | "分类" | "类别" => {
                cols.category.get_or_insert(idx);
            }
            "aliases" | "alias" | "别名" | "同义词" => {
                cols.aliases.get_or_insert(idx);
            }
            "count" | "post_count" | "posts" | "热度" | "次数" | "图数" => {
                cols.count.get_or_insert(idx);
            }
            "notes" | "note" | "wiki" | "description" | "desc" | "释义" | "说明" | "备注"
            | "注释" => {
                cols.wiki.get_or_insert(idx);
            }
            _ => {}
        }
    }
    if cols.canonical.is_some()
        && (cols.translation.is_some()
            || cols.aliases.is_some()
            || cols.wiki.is_some()
            || cols.category.is_some())
    {
        Some(cols)
    } else {
        None
    }
}

fn cell(row: &csv::StringRecord, idx: Option<usize>) -> &str {
    idx.and_then(|i| row.get(i)).map_or("", str::trim)
}

fn split_aliases(value: &str) -> Vec<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let sep = if trimmed.contains('|') { '|' } else { ',' };
    trimmed
        .split(sep)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn split_translation_variants(value: &str) -> Vec<&str> {
    let cleaned = value.trim();
    if cleaned.is_empty() {
        return Vec::new();
    }
    if cleaned.contains('|') {
        return cleaned
            .split('|')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
    }
    if cleaned.contains(',') {
        let parts: Vec<&str> = cleaned
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if parts.len() > 1 {
            return parts;
        }
    }
    vec![cleaned]
}

struct MergedRecord {
    canonical: String,
    translation: Option<String>,
    category: Option<TagCategory>,
    post_count: Option<u64>,
    aliases: Vec<String>,
    wiki: Option<String>,
    seen_aliases: HashSet<String>,
}

impl MergedRecord {
    fn new(canonical: String) -> Self {
        Self {
            canonical,
            translation: None,
            category: None,
            post_count: None,
            aliases: Vec::new(),
            wiki: None,
            seen_aliases: HashSet::new(),
        }
    }

    fn add_alias(&mut self, value: &str) {
        let cleaned = value.trim();
        if cleaned.is_empty() {
            return;
        }
        let folded = cleaned.to_lowercase();
        if folded == normalize_under_tag(&self.canonical) || folded == self.canonical.to_lowercase()
        {
            return;
        }
        if self
            .translation
            .as_deref()
            .is_some_and(|tr| folded == tr.to_lowercase())
        {
            return;
        }
        if self.seen_aliases.insert(folded) {
            self.aliases.push(cleaned.to_owned());
        }
    }
}

fn parse_csv_bytes(data: &[u8]) -> Result<Vec<CustomTagEntry>, DictionaryError> {
    let text = String::from_utf8_lossy(data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data));
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(text.as_bytes());

    let mut rows = Vec::new();
    for result in reader.records() {
        let record = result?;
        if record.iter().any(|c| !c.trim().is_empty()) {
            rows.push(record);
        }
    }
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let header = detect_header(&rows[0]);
    let data_rows = if header.is_some() {
        &rows[1..]
    } else {
        &rows[..]
    };

    let mut parsed = Vec::new();
    for row in data_rows {
        let (canonical, raw_tr, category, post_count, mut aliases, wiki) =
            if let Some(ref cols) = header {
                (
                    cell(row, cols.canonical),
                    cell(row, cols.translation),
                    cols.category
                        .and_then(|i| TagCategory::parse_flexible(cell(row, Some(i)))),
                    cols.count
                        .and_then(|i| cell(row, Some(i)).parse::<u64>().ok()),
                    split_aliases(cell(row, cols.aliases)),
                    non_empty(cell(row, cols.wiki)),
                )
            } else if row.len() == 2 {
                (
                    cell(row, Some(0)),
                    cell(row, Some(1)),
                    None,
                    None,
                    Vec::new(),
                    None,
                )
            } else if (3..=5).contains(&row.len()) {
                (
                    cell(row, Some(0)),
                    if row.len() == 5 {
                        cell(row, Some(4))
                    } else {
                        ""
                    },
                    TagCategory::parse_flexible(cell(row, Some(1))),
                    cell(row, Some(2)).parse::<u64>().ok(),
                    if row.len() >= 4 {
                        split_aliases(cell(row, Some(3)))
                    } else {
                        Vec::new()
                    },
                    None,
                )
            } else {
                continue;
            };

        if canonical.is_empty() || canonical.len() > 256 {
            continue;
        }
        let variants = split_translation_variants(raw_tr);
        let translation = variants.first().map(|s| (*s).to_owned());
        if variants.len() > 1 {
            aliases.extend(variants[1..].iter().map(|s| (*s).to_owned()));
        }
        if translation.is_none()
            && aliases.is_empty()
            && wiki.is_none()
            && category.is_none()
            && post_count.is_none()
        {
            continue;
        }
        parsed.push(CustomTagEntry {
            canonical: canonical.to_owned(),
            translation,
            category,
            post_count,
            aliases,
            wiki,
        });
    }
    Ok(parsed)
}

fn non_empty(value: &str) -> Option<String> {
    if value.is_empty() {
        None
    } else {
        Some(value.to_owned())
    }
}

/// Load and merge all runtime `*.csv` tag overlay files inside `tags_dir`.
pub fn load_custom_tags(tags_dir: &Path) -> Result<CustomTagOverlay, DictionaryError> {
    if !tags_dir.is_dir() {
        return Ok(CustomTagOverlay::empty());
    }
    let mut files = Vec::new();
    for entry in fs::read_dir(tags_dir)? {
        let entry = entry?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || !name.to_lowercase().ends_with(".csv") {
            continue;
        }
        if meta.len() > MAX_CSV_BYTES {
            continue;
        }
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        files.push((name, path, mtime_ns, meta.len()));
    }
    if files.is_empty() {
        return Ok(CustomTagOverlay::empty());
    }
    files.sort_by_key(|a| a.0.to_lowercase());

    let mut merged: HashMap<String, MergedRecord> = HashMap::new();
    let mut insertion_order: Vec<String> = Vec::new();
    let mut stamp = String::new();
    let mut file_names = Vec::with_capacity(files.len());

    for (name, path, mtime_ns, size) in files {
        file_names.push(name.clone());
        let _ = write!(stamp, "{name}:{mtime_ns}:{size};");
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(records) = parse_csv_bytes(&bytes) else {
            continue;
        };
        for item in records {
            let key = normalize_under_tag(&item.canonical);
            if key.is_empty() {
                continue;
            }
            if !merged.contains_key(&key) {
                insertion_order.push(key.clone());
                merged.insert(key.clone(), MergedRecord::new(item.canonical));
            }
            if let Some(existing) = merged.get_mut(&key) {
                if let Some(tr) = item.translation {
                    let prev = existing.translation.replace(tr.clone());
                    if let Some(prev_tr) = prev
                        && prev_tr.to_lowercase() != tr.to_lowercase()
                    {
                        existing.add_alias(&prev_tr);
                    }
                }
                if item.category.is_some() {
                    existing.category = item.category;
                }
                if item.post_count.is_some() {
                    existing.post_count = item.post_count;
                }
                if item.wiki.is_some() {
                    existing.wiki = item.wiki;
                }
                for alias in &item.aliases {
                    existing.add_alias(alias);
                }
            }
        }
    }

    let entries: Vec<CustomTagEntry> = insertion_order
        .into_iter()
        .filter_map(|key| merged.remove(&key))
        .map(|rec| CustomTagEntry {
            canonical: rec.canonical,
            translation: rec.translation,
            category: rec.category,
            post_count: rec.post_count,
            aliases: rec.aliases,
            wiki: rec.wiki,
        })
        .collect();

    stamp.push_str(&entries.len().to_string());
    let revision = sha256_bytes(stamp.as_bytes())[..16].to_owned();
    Ok(CustomTagOverlay {
        revision,
        files: file_names,
        entries,
    })
}

/// Atomically append a tag to `<tags_dir>/user_whitelist.csv` and reload the merged overlay.
pub fn append_whitelist_tag(
    tags_dir: &Path,
    tag: &str,
    category: Option<TagCategory>,
    translation: Option<&str>,
) -> Result<CustomTagOverlay, DictionaryError> {
    let cleaned = tag.trim();
    if cleaned.is_empty() || cleaned.len() > 256 || cleaned.contains('\n') || cleaned.contains('\r')
    {
        return Err(DictionaryError::InvalidTag(
            "tag must be 1..=256 single-line characters".to_owned(),
        ));
    }

    fs::create_dir_all(tags_dir)?;
    let whitelist_path = tags_dir.join(WHITELIST_FILENAME);
    let mut rows: Vec<[String; 3]> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if whitelist_path.is_file() {
        let bytes = fs::read(&whitelist_path)?;
        let text =
            String::from_utf8_lossy(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes));
        let mut reader = csv::ReaderBuilder::new()
            .has_headers(false)
            .flexible(true)
            .from_reader(text.as_bytes());
        for (idx, result) in reader.records().enumerate() {
            let record = result?;
            if idx == 0 && detect_header(&record).is_some() {
                continue;
            }
            let first = cell(&record, Some(0));
            if first.is_empty() {
                continue;
            }
            let key = normalize_under_tag(first);
            if !seen.insert(key) {
                continue;
            }
            let cat = cell(&record, Some(1));
            let cat_val = if cat.is_empty() { "General" } else { cat };
            let tr_val = cell(&record, Some(2));
            rows.push([first.to_owned(), cat_val.to_owned(), tr_val.to_owned()]);
        }
    }

    let key = normalize_under_tag(cleaned);
    if seen.insert(key) {
        rows.push([
            cleaned.to_owned(),
            category.unwrap_or(TagCategory::General).as_str().to_owned(),
            translation.unwrap_or("").trim().to_owned(),
        ]);
    }

    let mut writer = csv::WriterBuilder::new()
        .terminator(csv::Terminator::CRLF)
        .from_writer(Vec::new());
    writer.write_record(["tag", "category", "zh"])?;
    for row in &rows {
        writer.write_record(row)?;
    }
    let csv_bytes = writer
        .into_inner()
        .map_err(|err| DictionaryError::Io(err.into_error()))?;
    let csv_text = String::from_utf8_lossy(&csv_bytes);
    atomic_write_text(&whitelist_path, &csv_text)?;
    load_custom_tags(tags_dir)
}

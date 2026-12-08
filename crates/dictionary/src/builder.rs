use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

use serde::Deserialize;
use workbench_platform::files::{atomic_write_bytes, sha256_bytes};

use crate::model::{
    DictionaryEntry, DictionaryError, DictionarySnapshot, SNAPSHOT_FORMAT_VERSION, SnapshotSource,
    TagCategory,
};

const MAX_ARTIST_ALIASES: usize = 12;
const ZSTD_LEVEL: i32 = 19;
const AMENORIRA_FILES: &[&str] = &[
    "amenorira/general.csv",
    "amenorira/character.csv",
    "amenorira/copyright.csv",
    "amenorira/meta.csv",
    "amenorira/artist.csv",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeywordLock {
    dictionary_revision: String,
    files: Vec<LockFileEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockFileEntry {
    filename: String,
    bytes: usize,
    sha256: String,
    nonempty_records: usize,
}

#[derive(Debug, Clone)]
pub struct CategoryStats {
    pub translated: usize,
    pub total: usize,
}

#[derive(Debug, Clone)]
pub struct BuildStats {
    pub revision: String,
    pub total_tags: usize,
    pub total_translated: usize,
    pub encoded_bytes: usize,
    pub by_category: BTreeMap<TagCategory, CategoryStats>,
}

struct WorkingTag {
    canonical: String,
    category: TagCategory,
    post_count: u64,
    aliases: Vec<String>,
    translation: String,
    wiki: String,
    seen_aliases: HashSet<String>,
}

impl WorkingTag {
    fn new(canonical: String, category: TagCategory, post_count: u64) -> Self {
        Self {
            canonical,
            category,
            post_count,
            aliases: Vec::new(),
            translation: String::new(),
            wiki: String::new(),
            seen_aliases: HashSet::new(),
        }
    }

    fn add_alias(&mut self, value: &str, limit: Option<usize>) {
        let cleaned = value.trim();
        if cleaned.is_empty() {
            return;
        }
        if let Some(max_len) = limit
            && self.aliases.len() >= max_len
        {
            return;
        }
        let folded = cleaned.to_lowercase();
        if folded == self.canonical.to_lowercase() {
            return;
        }
        if !self.translation.is_empty() && folded == self.translation.to_lowercase() {
            return;
        }
        if !self.seen_aliases.insert(folded) {
            return;
        }
        self.aliases.push(cleaned.to_owned());
    }
}

fn read_locked_csv(
    source_dir: &Path,
    entry: &LockFileEntry,
    expected_columns: usize,
) -> Result<Vec<Vec<String>>, DictionaryError> {
    let path = source_dir.join(&entry.filename);
    let data = fs::read(&path)?;
    if data.len() != entry.bytes || sha256_bytes(&data) != entry.sha256 {
        return Err(DictionaryError::ChecksumMismatch(entry.filename.clone()));
    }
    let slice = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&data);
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(slice);

    let mut records = Vec::with_capacity(entry.nonempty_records);
    for result in reader.records() {
        let record = result?;
        if record.iter().all(str::is_empty) {
            continue;
        }
        if record.len() != expected_columns || record.get(0).is_none_or(str::is_empty) {
            return Err(DictionaryError::InvalidSchema(entry.filename.clone()));
        }
        records.push(record.iter().map(ToOwned::to_owned).collect());
    }

    if records.len() != entry.nonempty_records {
        return Err(DictionaryError::InvalidRecordCount {
            filename: entry.filename.clone(),
            expected: entry.nonempty_records,
            actual: records.len(),
        });
    }
    Ok(records)
}

fn split_byzod_variants(raw: &str) -> Vec<&str> {
    if !raw.contains('|') {
        let cleaned = raw.trim();
        return if cleaned.is_empty() {
            Vec::new()
        } else {
            vec![cleaned]
        };
    }
    raw.split('|')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect()
}

fn require_lock_file<'a>(
    files: &'a HashMap<&str, &'a LockFileEntry>,
    name: &str,
) -> Result<&'a LockFileEntry, DictionaryError> {
    files
        .get(name)
        .copied()
        .ok_or_else(|| DictionaryError::InvalidLock(format!("missing locked file {name}")))
}

fn ingest_danbooru(
    source_dir: &Path,
    files_by_name: &HashMap<&str, &LockFileEntry>,
    by_key: &mut HashMap<String, WorkingTag>,
) -> Result<(), DictionaryError> {
    let danbooru_spec = require_lock_file(files_by_name, "danbooru.csv")?;
    for row in read_locked_csv(source_dir, danbooru_spec, 4)? {
        let canonical = row[0].clone();
        let category = TagCategory::from_danbooru_id(&row[1]);
        let post_count = row[2].trim().parse::<u64>().unwrap_or(0);
        let alias_limit = (category == TagCategory::Artist).then_some(MAX_ARTIST_ALIASES);
        let folded = canonical.to_lowercase();
        let mut item = WorkingTag::new(canonical, category, post_count);
        for alias in row[3].split(',') {
            item.add_alias(alias, alias_limit);
        }
        by_key.insert(folded, item);
    }
    Ok(())
}

fn ingest_amenorira(
    source_dir: &Path,
    files_by_name: &HashMap<&str, &LockFileEntry>,
    by_key: &mut HashMap<String, WorkingTag>,
) -> Result<(), DictionaryError> {
    for &filename in AMENORIRA_FILES {
        let spec = require_lock_file(files_by_name, filename)?;
        for (idx, row) in read_locked_csv(source_dir, spec, 6)?
            .into_iter()
            .enumerate()
        {
            let canonical = row[0].trim();
            if idx == 0 && canonical == "tag" {
                continue;
            }
            let category = TagCategory::from_danbooru_id(&row[1]);
            let alias_limit = (category == TagCategory::Artist).then_some(MAX_ARTIST_ALIASES);
            let post_count = row[4].trim().parse::<u64>().unwrap_or(0);
            let mut zh = row[3].trim();
            if category == TagCategory::Artist && zh.to_lowercase() == canonical.to_lowercase() {
                zh = "";
            }
            let notes = row[5].trim();
            let folded = canonical.to_lowercase();

            let entry = by_key
                .entry(folded)
                .or_insert_with(|| WorkingTag::new(canonical.to_owned(), category, post_count));
            if post_count > entry.post_count {
                entry.post_count = post_count;
            }
            if entry.category == TagCategory::Unknown && category != TagCategory::Unknown {
                entry.category = category;
            }
            if !zh.is_empty() {
                entry.translation.clear();
                entry.translation.push_str(zh);
            }
            if !notes.is_empty() {
                entry.wiki.clear();
                entry.wiki.push_str(notes);
            }
            for alias in row[2].split('|') {
                entry.add_alias(alias, alias_limit);
            }
        }
    }
    Ok(())
}

fn ingest_zh_pack(
    source_dir: &Path,
    files_by_name: &HashMap<&str, &LockFileEntry>,
    by_key: &mut HashMap<String, WorkingTag>,
) -> Result<(), DictionaryError> {
    let zh_pack_spec = require_lock_file(files_by_name, "Tags-zh-full-pack.csv")?;
    for row in read_locked_csv(source_dir, zh_pack_spec, 2)? {
        let key = row[0].trim().to_lowercase();
        let Some(item) = by_key.get_mut(&key) else {
            continue;
        };
        let variants = split_byzod_variants(&row[1]);
        if variants.is_empty() {
            continue;
        }
        let alias_limit = (item.category == TagCategory::Artist).then_some(MAX_ARTIST_ALIASES);
        if item.translation.is_empty() {
            item.translation.push_str(variants[0]);
            for extra in &variants[1..] {
                item.add_alias(extra, alias_limit);
            }
        } else {
            for variant in variants {
                item.add_alias(variant, alias_limit);
            }
        }
    }
    Ok(())
}

pub fn build_snapshot(
    source_dir: &Path,
) -> Result<(DictionarySnapshot, BuildStats), DictionaryError> {
    let lock_bytes = fs::read(source_dir.join("keyword-lock.json"))?;
    let lock_text = std::str::from_utf8(
        lock_bytes
            .strip_prefix(&[0xEF, 0xBB, 0xBF])
            .unwrap_or(&lock_bytes),
    )
    .map_err(|err| DictionaryError::InvalidLock(err.to_string()))?;
    let lock: KeywordLock = serde_json::from_str(lock_text)?;

    let files_by_name: HashMap<&str, &LockFileEntry> = lock
        .files
        .iter()
        .map(|entry| (entry.filename.as_str(), entry))
        .collect();

    let mut by_key: HashMap<String, WorkingTag> = HashMap::with_capacity(160_000);
    ingest_danbooru(source_dir, &files_by_name, &mut by_key)?;
    ingest_amenorira(source_dir, &files_by_name, &mut by_key)?;
    ingest_zh_pack(source_dir, &files_by_name, &mut by_key)?;

    let mut ordered: Vec<(String, WorkingTag)> = by_key.into_iter().collect();
    ordered.sort_by(|(key_a, a), (key_b, b)| {
        b.post_count
            .cmp(&a.post_count)
            .then_with(|| key_a.cmp(key_b))
            .then_with(|| a.canonical.cmp(&b.canonical))
    });

    let mut by_category: BTreeMap<TagCategory, CategoryStats> = BTreeMap::new();
    let mut entries = Vec::with_capacity(ordered.len());
    let mut total_translated = 0_usize;

    for (_, item) in ordered {
        let has_tr = usize::from(!item.translation.is_empty());
        total_translated += has_tr;
        let stat = by_category.entry(item.category).or_insert(CategoryStats {
            translated: 0,
            total: 0,
        });
        stat.translated += has_tr;
        stat.total += 1;

        entries.push(DictionaryEntry {
            canonical: item.canonical,
            category: item.category,
            post_count: item.post_count,
            aliases: item.aliases,
            translation: item.translation,
            wiki: item.wiki,
        });
    }

    let total_tags = entries.len();
    let snapshot = DictionarySnapshot {
        version: SNAPSHOT_FORMAT_VERSION,
        revision: lock.dictionary_revision.clone(),
        sources: lock
            .files
            .into_iter()
            .map(|entry| SnapshotSource {
                filename: entry.filename,
                sha256: entry.sha256,
            })
            .collect(),
        entries,
    };

    let stats = BuildStats {
        revision: lock.dictionary_revision,
        total_tags,
        total_translated,
        encoded_bytes: 0,
        by_category,
    };
    Ok((snapshot, stats))
}

pub fn encode_snapshot(snapshot: &DictionarySnapshot) -> Result<Vec<u8>, DictionaryError> {
    encode_snapshot_with_level(snapshot, ZSTD_LEVEL)
}

pub fn encode_snapshot_with_level(
    snapshot: &DictionarySnapshot,
    level: i32,
) -> Result<Vec<u8>, DictionaryError> {
    let raw = postcard::to_stdvec(snapshot)?;
    let compressed = zstd::bulk::compress(&raw, level)?;
    Ok(compressed)
}

pub fn decode_snapshot(bytes: &[u8]) -> Result<DictionarySnapshot, DictionaryError> {
    let raw = zstd::stream::decode_all(bytes)?;
    let snapshot: DictionarySnapshot = postcard::from_bytes(&raw)?;
    if snapshot.version != SNAPSHOT_FORMAT_VERSION {
        return Err(DictionaryError::UnsupportedVersion(snapshot.version));
    }
    Ok(snapshot)
}

pub fn load_snapshot_file(path: &Path) -> Result<DictionarySnapshot, DictionaryError> {
    let bytes = fs::read(path)?;
    decode_snapshot(&bytes)
}

pub fn write_snapshot(
    source_dir: &Path,
    output_path: &Path,
) -> Result<BuildStats, DictionaryError> {
    let (snapshot, mut stats) = build_snapshot(source_dir)?;
    let encoded = encode_snapshot(&snapshot)?;
    stats.encoded_bytes = encoded.len();
    atomic_write_bytes(output_path, &encoded)?;
    Ok(stats)
}

pub fn check_snapshot(
    source_dir: &Path,
    output_path: &Path,
) -> Result<BuildStats, DictionaryError> {
    let (expected, mut stats) = build_snapshot(source_dir)?;
    let existing_bytes = fs::read(output_path)?;
    let existing = decode_snapshot(&existing_bytes)?;
    if existing != expected {
        return Err(DictionaryError::SnapshotDrift);
    }
    stats.encoded_bytes = existing_bytes.len();
    Ok(stats)
}

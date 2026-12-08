use std::collections::{HashMap, HashSet};
use std::path::Path;

use workbench_contracts::{DictionaryEntryDto, TagLookupItem, TagLookupResult};

use crate::builder::load_snapshot_file;
use crate::model::{
    DictionaryEntry, DictionaryError, DictionarySnapshot, TagCategory, TagGroup,
    normalize_space_tag, normalize_under_tag,
};
use crate::nsfw::{classify_tag_group, is_nsfw_tag};
use crate::overlay::{CustomTagOverlay, load_custom_tags};
use crate::spell::{SpellCandidate, SpellIndex};

const MAX_PREFIX1_BUCKET: usize = 512;

#[derive(Debug, Clone)]
pub(crate) struct IndexedEntry {
    pub canonical: String,
    pub canonical_lower: String,
    pub norm_space: String,
    pub zh: String,
    pub zh_norm: String,
    pub aliases: Vec<String>,
    pub aliases_norm: Vec<String>,
    pub wiki: String,
    pub category: TagCategory,
    pub group: TagGroup,
    pub is_nsfw: bool,
    pub post_count: u64,
    pub pop: f32,
    pub cat_boost: f32,
}

impl IndexedEntry {
    fn from_entry(entry: DictionaryEntry) -> Self {
        let norm_space = normalize_space_tag(&entry.canonical);
        let canonical_lower = entry.canonical.trim().to_lowercase();
        let zh_norm = normalize_space_tag(&entry.translation);
        let aliases_norm: Vec<String> = entry
            .aliases
            .iter()
            .map(|a| normalize_space_tag(a))
            .filter(|s| !s.is_empty())
            .collect();
        let is_nsfw = is_nsfw_tag(&entry.canonical, "");
        let group = classify_tag_group(
            &entry.canonical,
            is_nsfw,
            entry.category,
            &entry.translation,
        );
        let pop = ((entry.post_count as f64) + 1.0).log10() as f32;
        let cat_boost = match entry.category {
            TagCategory::General => 18.0,
            TagCategory::Character | TagCategory::Copyright | TagCategory::Meta => 4.0,
            TagCategory::Artist | TagCategory::Unknown => 0.0,
        };
        Self {
            canonical: entry.canonical,
            canonical_lower,
            norm_space,
            zh: entry.translation,
            zh_norm,
            aliases: entry.aliases,
            aliases_norm,
            wiki: entry.wiki,
            category: entry.category,
            group,
            is_nsfw,
            post_count: entry.post_count,
            pop,
            cat_boost,
        }
    }

    pub(crate) fn to_dto(&self) -> DictionaryEntryDto {
        DictionaryEntryDto {
            tag: self.canonical.clone(),
            zh: self.zh.clone(),
            category: self.category.as_danbooru_id(),
            post_count: self.post_count,
            aliases: self.aliases.clone(),
            group: self.group.as_str().to_owned(),
            is_nsfw: self.is_nsfw,
        }
    }
}

#[derive(Debug)]
pub struct DictionaryIndex {
    revision: String,
    pub(crate) entries: Vec<IndexedEntry>,
    pub(crate) exact_tags: HashMap<String, u32>,
    pub(crate) exact_aliases: HashMap<String, u32>,
    pub(crate) ascii_trigrams: HashMap<[u8; 3], Vec<u32>>,
    pub(crate) ascii_prefix2: HashMap<[u8; 2], Vec<u32>>,
    pub(crate) ascii_prefix1: [Vec<u32>; 26],
    pub(crate) cjk_chars: HashMap<char, Vec<u32>>,
    pub(crate) spell: SpellIndex,
}

impl DictionaryIndex {
    pub fn from_snapshot(snapshot: DictionarySnapshot) -> Self {
        Self::from_snapshot_with_overlay(snapshot, None)
    }

    pub fn from_snapshot_with_overlay(
        snapshot: DictionarySnapshot,
        overlay: Option<&CustomTagOverlay>,
    ) -> Self {
        let (revision, merged_entries) = merge_overlay(snapshot, overlay);
        let mut entries: Vec<IndexedEntry> = merged_entries
            .into_iter()
            .map(IndexedEntry::from_entry)
            .collect();
        entries.sort_by(|a, b| {
            b.post_count
                .cmp(&a.post_count)
                .then_with(|| a.norm_space.cmp(&b.norm_space))
                .then_with(|| a.canonical.cmp(&b.canonical))
        });

        let mut exact_tags: HashMap<String, u32> = HashMap::with_capacity(entries.len() * 2);
        let mut exact_aliases: HashMap<String, u32> = HashMap::with_capacity(entries.len());
        let mut ascii_trigrams: HashMap<[u8; 3], Vec<u32>> = HashMap::with_capacity(32_768);
        let mut ascii_prefix2: HashMap<[u8; 2], Vec<u32>> = HashMap::with_capacity(2_048);
        let mut ascii_prefix1: [Vec<u32>; 26] = std::array::from_fn(|_| Vec::new());
        let mut cjk_chars: HashMap<char, Vec<u32>> = HashMap::with_capacity(6_000);
        let mut spell_candidates: Vec<SpellCandidate> = Vec::with_capacity(entries.len());

        let mut seen_tri: Vec<[u8; 3]> = Vec::new();
        let mut seen_p2: Vec<[u8; 2]> = Vec::new();
        let mut seen_cjk: Vec<char> = Vec::new();

        for (idx_usize, entry) in entries.iter().enumerate() {
            let idx = idx_usize as u32;
            let raw_lower = entry.canonical_lower.clone();
            let under_key = normalize_under_tag(&entry.canonical);
            if !raw_lower.is_empty() {
                exact_tags.entry(raw_lower).or_insert(idx);
            }
            if !under_key.is_empty() {
                exact_tags.entry(under_key.clone()).or_insert(idx);
                if under_key.len() >= 2 && under_key.is_ascii() {
                    spell_candidates.push(SpellCandidate {
                        key: under_key,
                        canonical: entry.canonical.clone(),
                        post_count: entry.post_count,
                    });
                }
            }

            for alias in &entry.aliases {
                let a_lower = alias.trim().to_lowercase();
                if !a_lower.is_empty() {
                    exact_aliases.entry(a_lower).or_insert(idx);
                }
                let a_under = normalize_under_tag(alias);
                if !a_under.is_empty() {
                    exact_aliases.entry(a_under).or_insert(idx);
                }
            }

            seen_tri.clear();
            seen_p2.clear();
            seen_cjk.clear();

            index_field(
                &entry.norm_space,
                &mut seen_tri,
                &mut seen_p2,
                &mut seen_cjk,
            );
            if !entry.zh_norm.is_empty() {
                index_field(&entry.zh_norm, &mut seen_tri, &mut seen_p2, &mut seen_cjk);
            }
            for alias in &entry.aliases_norm {
                index_field(alias, &mut seen_tri, &mut seen_p2, &mut seen_cjk);
            }

            seen_tri.sort_unstable();
            seen_tri.dedup();
            for tri in &seen_tri {
                ascii_trigrams.entry(*tri).or_default().push(idx);
            }

            seen_p2.sort_unstable();
            seen_p2.dedup();
            for p2 in &seen_p2 {
                ascii_prefix2.entry(*p2).or_default().push(idx);
            }

            seen_cjk.sort_unstable();
            seen_cjk.dedup();
            for ch in &seen_cjk {
                cjk_chars.entry(*ch).or_default().push(idx);
            }

            if let Some(&first_byte) = entry.norm_space.as_bytes().first()
                && first_byte.is_ascii_lowercase()
            {
                let slot = usize::from(first_byte - b'a');
                if ascii_prefix1[slot].len() < MAX_PREFIX1_BUCKET {
                    ascii_prefix1[slot].push(idx);
                }
            }
        }

        let spell = SpellIndex::build(spell_candidates);
        Self {
            revision,
            entries,
            exact_tags,
            exact_aliases,
            ascii_trigrams,
            ascii_prefix2,
            ascii_prefix1,
            cjk_chars,
            spell,
        }
    }

    pub fn from_file(snapshot_path: &Path) -> Result<Self, DictionaryError> {
        let snapshot = load_snapshot_file(snapshot_path)?;
        Ok(Self::from_snapshot(snapshot))
    }

    pub fn from_file_with_overlay_dir(
        snapshot_path: &Path,
        tags_dir: Option<&Path>,
    ) -> Result<Self, DictionaryError> {
        let snapshot = load_snapshot_file(snapshot_path)?;
        let overlay = match tags_dir {
            Some(dir) => Some(load_custom_tags(dir)?),
            None => None,
        };
        Ok(Self::from_snapshot_with_overlay(snapshot, overlay.as_ref()))
    }

    pub fn revision(&self) -> &str {
        &self.revision
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn lookup_one(&self, raw_tag: &str) -> TagLookupItem {
        let key = normalize_under_tag(raw_tag);
        let hit_idx = if key.is_empty() {
            None
        } else {
            self.exact_tags
                .get(&key)
                .or_else(|| self.exact_aliases.get(&key))
                .copied()
        };

        if let Some(idx) = hit_idx
            && let Some(entry) = self.entries.get(idx as usize)
        {
            return TagLookupItem {
                query: raw_tag.to_owned(),
                canonical: Some(entry.canonical.clone()),
                zh: entry.zh.clone(),
                category: entry.category.as_danbooru_id(),
                post_count: entry.post_count,
                group: entry.group.as_str().to_owned(),
                is_nsfw: entry.is_nsfw,
                found: true,
            };
        }

        let is_nsfw = is_nsfw_tag(raw_tag, "");
        let group = classify_tag_group(raw_tag, is_nsfw, TagCategory::Unknown, "");
        TagLookupItem {
            query: raw_tag.to_owned(),
            canonical: None,
            zh: String::new(),
            category: TagCategory::Unknown.as_danbooru_id(),
            post_count: 0,
            group: group.as_str().to_owned(),
            is_nsfw,
            found: false,
        }
    }

    pub fn lookup(&self, tags: &[String]) -> TagLookupResult {
        let items = tags.iter().map(|tag| self.lookup_one(tag)).collect();
        TagLookupResult { items }
    }

    pub fn lookup_with_suggestions(
        &self,
        raw_tag: &str,
        suggestion_limit: usize,
    ) -> (TagLookupItem, Vec<String>) {
        let item = self.lookup_one(raw_tag);
        let suggestions = if item.found {
            Vec::new()
        } else {
            self.spell.suggest_nearest(raw_tag, suggestion_limit)
        };
        (item, suggestions)
    }

    pub fn suggest_spelling(&self, raw_query: &str, limit: usize) -> Vec<String> {
        self.spell.suggest_nearest(raw_query, limit)
    }

    pub fn wiki_note(&self, raw_tag: &str) -> Option<&str> {
        let key = normalize_under_tag(raw_tag);
        let idx = self
            .exact_tags
            .get(&key)
            .or_else(|| self.exact_aliases.get(&key))
            .copied()?;
        let wiki = self.entries.get(idx as usize)?.wiki.as_str();
        (!wiki.is_empty()).then_some(wiki)
    }
}

pub(crate) fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF
    )
}

fn index_field(
    field: &str,
    out_tri: &mut Vec<[u8; 3]>,
    out_p2: &mut Vec<[u8; 2]>,
    out_cjk: &mut Vec<char>,
) {
    let bytes = field.as_bytes();
    if bytes.len() >= 3 {
        for win in bytes.windows(3) {
            if win[0].is_ascii() && win[1].is_ascii() && win[2].is_ascii() {
                out_tri.push([win[0], win[1], win[2]]);
            }
        }
    }

    for word in field.split(|ch: char| {
        ch.is_whitespace()
            || matches!(
                ch,
                '(' | ')' | '[' | ']' | '{' | '}' | ',' | ':' | '/' | '\\' | '-'
            )
    }) {
        let wb = word.as_bytes();
        if wb.len() >= 2 && wb[0].is_ascii() && wb[1].is_ascii() {
            out_p2.push([wb[0], wb[1]]);
        }
    }

    for ch in field.chars() {
        if is_cjk_char(ch) {
            out_cjk.push(ch);
        }
    }
}

fn merge_overlay(
    snapshot: DictionarySnapshot,
    overlay: Option<&CustomTagOverlay>,
) -> (String, Vec<DictionaryEntry>) {
    let Some(overlay) = overlay.filter(|ov| !ov.entries.is_empty()) else {
        return (snapshot.revision, snapshot.entries);
    };

    let mut entries = snapshot.entries;
    let mut by_key: HashMap<String, usize> = HashMap::with_capacity(entries.len());
    for (idx, item) in entries.iter().enumerate() {
        let key = normalize_under_tag(&item.canonical);
        if key.is_empty() {
            continue;
        }
        match by_key.get(&key).copied() {
            Some(existing_idx) if entries[existing_idx].post_count >= item.post_count => {}
            _ => {
                by_key.insert(key, idx);
            }
        }
    }

    for custom in &overlay.entries {
        let canonical = custom.canonical.trim();
        let key = normalize_under_tag(canonical);
        if key.is_empty() {
            continue;
        }
        if let Some(&existing_idx) = by_key.get(&key) {
            let existing = &mut entries[existing_idx];
            let mut seen: HashSet<String> =
                existing.aliases.iter().map(|a| a.to_lowercase()).collect();
            if let Some(ref tr) = custom.translation {
                let prev = std::mem::replace(&mut existing.translation, tr.clone());
                if !prev.is_empty() && prev.to_lowercase() != tr.to_lowercase() {
                    push_unique_alias(existing, &mut seen, &prev);
                }
            }
            if let Some(cat) = custom.category {
                existing.category = cat;
            }
            if let Some(cnt) = custom.post_count {
                existing.post_count = cnt;
            }
            if let Some(ref wiki) = custom.wiki {
                existing.wiki.clone_from(wiki);
            }
            for alias in &custom.aliases {
                push_unique_alias(existing, &mut seen, alias);
            }
        } else {
            let mut added = DictionaryEntry {
                canonical: canonical.to_owned(),
                category: custom.category.unwrap_or(TagCategory::General),
                post_count: custom.post_count.unwrap_or(0),
                aliases: Vec::new(),
                translation: custom.translation.clone().unwrap_or_default(),
                wiki: custom.wiki.clone().unwrap_or_default(),
            };
            let mut seen = HashSet::new();
            for alias in &custom.aliases {
                push_unique_alias(&mut added, &mut seen, alias);
            }
            by_key.insert(key, entries.len());
            entries.push(added);
        }
    }

    let revision = format!("{}+{}", snapshot.revision, overlay.revision);
    (revision, entries)
}

fn push_unique_alias(target: &mut DictionaryEntry, seen: &mut HashSet<String>, value: &str) {
    let cleaned = value.trim();
    if cleaned.is_empty() {
        return;
    }
    let folded = cleaned.to_lowercase();
    if folded == target.canonical.to_lowercase() || folded == normalize_under_tag(&target.canonical)
    {
        return;
    }
    if !target.translation.is_empty() && folded == target.translation.to_lowercase() {
        return;
    }
    if seen.insert(folded) {
        target.aliases.push(cleaned.to_owned());
    }
}

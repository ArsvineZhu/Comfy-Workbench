use std::cmp::Ordering;
use std::collections::HashSet;

use workbench_contracts::{DictionaryEntryDto, DictionarySearchResult};

use crate::index::{DictionaryIndex, IndexedEntry, is_cjk_char};
use crate::model::{TagCategory, normalize_space_tag, normalize_under_tag};

const DEFAULT_SEARCH_LIMIT: usize = 40;
const SINGLE_CHAR_FALLBACK_SCAN: usize = 4_000;

#[derive(Debug, Clone)]
pub struct SearchOptions {
    pub limit: usize,
    pub categories: Option<Vec<TagCategory>>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            limit: DEFAULT_SEARCH_LIMIT,
            categories: None,
        }
    }
}

impl DictionaryIndex {
    pub fn search(&self, query: &str, limit: usize) -> DictionarySearchResult {
        self.search_with_options(
            query,
            &SearchOptions {
                limit,
                categories: None,
            },
        )
    }

    pub fn search_with_options(
        &self,
        query: &str,
        options: &SearchOptions,
    ) -> DictionarySearchResult {
        let raw_trimmed = query.trim();
        if raw_trimmed.is_empty() || options.limit == 0 {
            return DictionarySearchResult {
                query: query.to_owned(),
                total: 0,
                entries: Vec::new(),
            };
        }

        let mut accepted = options.categories.clone();
        let mut effective_raw = raw_trimmed;
        if accepted.is_none()
            && let Some(rest) = raw_trimmed.strip_prefix('@')
            && rest.chars().next().is_some_and(|ch| !ch.is_whitespace())
        {
            accepted = Some(vec![TagCategory::Artist]);
            effective_raw = rest;
        }

        let query_space = normalize_space_tag(effective_raw);
        if query_space.is_empty() {
            return DictionarySearchResult {
                query: query.to_owned(),
                total: 0,
                entries: Vec::new(),
            };
        }
        let query_key = normalize_under_tag(effective_raw);
        let terms: Vec<&str> = query_space.split_whitespace().collect();
        if terms.is_empty() {
            return DictionarySearchResult {
                query: query.to_owned(),
                total: 0,
                entries: Vec::new(),
            };
        }
        let terms_cjk: Vec<bool> = terms
            .iter()
            .map(|term| term.chars().any(is_cjk_char))
            .collect();

        let candidates = self.gather_candidates(&terms, &terms_cjk);
        let mut scored: Vec<(f32, u32)> = Vec::new();
        let mut seen: HashSet<u32> = HashSet::new();

        for idx in candidates {
            let Some(rec) = self.entries.get(idx as usize) else {
                continue;
            };
            if !category_allowed(rec.category, accepted.as_deref()) {
                continue;
            }
            if let Some(score) = score_entry(rec, &query_space, &query_key, &terms, &terms_cjk)
                && seen.insert(idx)
            {
                scored.push((score, idx));
            }
        }

        if scored.len() < options.limit.min(5)
            && terms.len() == 1
            && !terms_cjk[0]
            && terms[0].len() >= 3
        {
            let suggestions = self.spell.suggest_nearest(terms[0], options.limit);
            for suggestion in suggestions {
                let key = normalize_under_tag(&suggestion);
                if let Some(&idx) = self.exact_tags.get(&key)
                    && seen.insert(idx)
                    && let Some(rec) = self.entries.get(idx as usize)
                    && category_allowed(rec.category, accepted.as_deref())
                {
                    let fallback_score = 120.0 + rec.pop * 25.0 + rec.cat_boost * 0.5;
                    scored.push((fallback_score, idx));
                }
            }
        }

        scored.sort_by(|(score_a, idx_a), (score_b, idx_b)| {
            let diff = score_b - score_a;
            if diff.abs() > 1e-6 {
                return score_b.partial_cmp(score_a).unwrap_or(Ordering::Equal);
            }
            let a = &self.entries[*idx_a as usize];
            let b = &self.entries[*idx_b as usize];
            b.post_count
                .cmp(&a.post_count)
                .then_with(|| a.canonical.cmp(&b.canonical))
        });

        let total = scored.len() as u32;
        let entries: Vec<DictionaryEntryDto> = scored
            .into_iter()
            .take(options.limit)
            .map(|(_, idx)| self.entries[idx as usize].to_dto())
            .collect();

        DictionarySearchResult {
            query: query.to_owned(),
            total,
            entries,
        }
    }

    fn gather_candidates(&self, terms: &[&str], terms_cjk: &[bool]) -> Vec<u32> {
        let mut posting_lists: Vec<&[u32]> = Vec::new();
        let mut needs_fallback_scan = false;

        for (term, &is_cjk) in terms.iter().zip(terms_cjk.iter()) {
            if is_cjk {
                let mut found_cjk_char = false;
                for ch in term.chars().filter(|c| is_cjk_char(*c)) {
                    found_cjk_char = true;
                    match self.cjk_chars.get(&ch) {
                        Some(list) => posting_lists.push(list.as_slice()),
                        None => return Vec::new(),
                    }
                }
                if !found_cjk_char {
                    needs_fallback_scan = true;
                }
            } else if term.is_ascii() {
                let bytes = term.as_bytes();
                if bytes.len() >= 3 {
                    let mut term_lists: Vec<&[u32]> = Vec::new();
                    for win in bytes.windows(3) {
                        match self.ascii_trigrams.get(&[win[0], win[1], win[2]]) {
                            Some(list) => term_lists.push(list.as_slice()),
                            None => return Vec::new(),
                        }
                    }
                    term_lists.sort_by_key(|list| list.len());
                    posting_lists.extend(term_lists.into_iter().take(3));
                } else if bytes.len() == 2 {
                    match self.ascii_prefix2.get(&[bytes[0], bytes[1]]) {
                        Some(list) => posting_lists.push(list.as_slice()),
                        None => return Vec::new(),
                    }
                } else if bytes.len() == 1 && bytes[0].is_ascii_lowercase() {
                    let slot = usize::from(bytes[0] - b'a');
                    posting_lists.push(self.ascii_prefix1[slot].as_slice());
                } else {
                    needs_fallback_scan = true;
                }
            } else {
                needs_fallback_scan = true;
            }
        }

        if posting_lists.is_empty() {
            if needs_fallback_scan {
                let cap = self.entries.len().min(SINGLE_CHAR_FALLBACK_SCAN);
                return (0..cap as u32).collect();
            }
            return Vec::new();
        }

        posting_lists.sort_by_key(|list| list.len());
        let mut current = posting_lists[0].to_vec();
        for next in &posting_lists[1..] {
            current = intersect_sorted(&current, next);
            if current.is_empty() {
                break;
            }
        }
        current
    }
}

fn intersect_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let mut i = 0;
    let mut j = 0;
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            Ordering::Less => i += 1,
            Ordering::Greater => j += 1,
            Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
        }
    }
    out
}

fn category_allowed(category: TagCategory, accepted: Option<&[TagCategory]>) -> bool {
    match accepted {
        None | Some([]) => true,
        Some(list) => list.contains(&category),
    }
}

fn score_entry(
    rec: &IndexedEntry,
    query_space: &str,
    query_key: &str,
    terms: &[&str],
    terms_cjk: &[bool],
) -> Option<f32> {
    let mut min_q = f32::INFINITY;
    let mut sum_q = 0.0_f32;

    for (term, &is_cjk) in terms.iter().zip(terms_cjk.iter()) {
        let q = score_token(rec, term, is_cjk);
        if q <= 0.0 {
            return None;
        }
        if q < min_q {
            min_q = q;
        }
        sum_q += q;
    }

    let exact_canonical = rec.norm_space == query_space || rec.canonical_lower == query_key;
    let exact_zh = !rec.zh_norm.is_empty() && rec.zh_norm == query_space;
    let exact_alias =
        !exact_canonical && !exact_zh && rec.aliases_norm.iter().any(|a| a == query_space);
    let exact_bonus = if exact_canonical {
        1000.0
    } else if exact_zh {
        900.0
    } else if exact_alias {
        850.0
    } else {
        0.0
    };
    let phrase_bonus = if terms.len() > 1 && rec.norm_space.contains(query_space) {
        50.0
    } else {
        0.0
    };
    let starts_bonus =
        if rec.norm_space.starts_with(query_space) || rec.zh_norm.starts_with(query_space) {
            12.0
        } else {
            0.0
        };
    let length_penalty = ((rec.norm_space.len() as f32) * 0.25).min(20.0);
    let avg_q = sum_q / (terms.len() as f32);

    Some(
        exact_bonus
            + tier_score(min_q, avg_q)
            + phrase_bonus
            + starts_bonus
            + rec.pop * 40.0
            + rec.cat_boost
            - length_penalty,
    )
}

fn score_token(rec: &IndexedEntry, term: &str, is_cjk: bool) -> f32 {
    if is_cjk {
        if !rec.zh_norm.is_empty() {
            if rec.zh_norm == term {
                return 4.6;
            }
            if rec.zh_norm.starts_with(term) {
                return 4.1;
            }
            if rec.zh_norm.contains(term) {
                return 3.7;
            }
        }
        let mut best = 0.0_f32;
        for alias in &rec.aliases_norm {
            let q = if alias == term {
                3.5
            } else if alias.starts_with(term) {
                3.2
            } else if alias.contains(term) {
                2.9
            } else {
                0.0
            };
            if q > best {
                best = q;
                if best >= 3.5 {
                    break;
                }
            }
        }
        return best;
    }

    let mut canon_q = 0.0_f32;
    for word in split_search_words(&rec.norm_space) {
        if word == term {
            return 4.0;
        }
        if canon_q < 3.0 && word.starts_with(term) {
            canon_q = 3.0;
        }
    }
    if canon_q < 2.1 && term.len() >= 3 && rec.norm_space.contains(term) {
        canon_q = 2.1;
    }

    let zh_q = if rec.zh_norm.is_empty() {
        0.0
    } else if rec.zh_norm == term {
        2.9
    } else if rec.zh_norm.starts_with(term) {
        2.7
    } else if term.len() >= 3 && rec.zh_norm.contains(term) {
        2.4
    } else {
        0.0
    };

    let mut alias_q = 0.0_f32;
    if canon_q < 3.3 && zh_q < 3.3 {
        for alias in &rec.aliases_norm {
            let mut q = 0.0_f32;
            for word in split_search_words(alias) {
                if word == term {
                    q = 3.3;
                    break;
                }
                if q < 2.6 && word.starts_with(term) {
                    q = 2.6;
                }
            }
            if q < 1.7 && term.len() >= 3 && alias.contains(term) {
                q = 1.7;
            }
            if q > alias_q {
                alias_q = q;
                if alias_q >= 3.3 {
                    break;
                }
            }
        }
    }

    canon_q.max(zh_q).max(alias_q)
}

fn split_search_words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|ch: char| {
        ch.is_whitespace()
            || matches!(
                ch,
                '(' | ')' | '[' | ']' | '{' | '}' | ',' | ':' | '/' | '\\' | '-'
            )
    })
    .filter(|part| !part.is_empty())
}

fn tier_score(min_q: f32, avg_q: f32) -> f32 {
    if min_q >= 4.0 {
        600.0
    } else if min_q >= 3.5 {
        560.0
    } else if min_q >= 3.0 {
        420.0 + (avg_q - 3.0) * 80.0
    } else if min_q >= 2.5 {
        340.0 + (avg_q - 2.5) * 60.0
    } else if min_q >= 2.0 {
        240.0
    } else {
        160.0
    }
}

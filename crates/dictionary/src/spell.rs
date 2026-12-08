use std::collections::{HashMap, HashSet};

use crate::model::normalize_under_tag;

const MAX_BUCKET_LEN: usize = 64;

#[derive(Debug, Clone)]
pub struct SpellCandidate {
    pub key: String,
    pub canonical: String,
    pub post_count: u64,
}

#[derive(Debug, Clone)]
struct IndexedSpellEntry {
    key: String,
    canonical: String,
    post_count: u64,
    char_mask: u64,
}

#[derive(Debug, Default)]
pub struct SpellIndex {
    /// Outer key: byte length; inner map: first ASCII byte -> candidates.
    by_len_and_first: HashMap<usize, HashMap<u8, Vec<IndexedSpellEntry>>>,
}

fn ascii_char_mask(bytes: &[u8]) -> u64 {
    let mut mask = 0_u64;
    for &b in bytes {
        let bit = match b {
            b'a'..=b'z' => u32::from(b - b'a'),
            b'0'..=b'9' => 26 + u32::from(b - b'0'),
            b'_' => 36,
            b'-' => 37,
            b'(' => 38,
            b')' => 39,
            b'/' => 40,
            _ => 41,
        };
        mask |= 1_u64 << bit;
    }
    mask
}

impl SpellIndex {
    pub fn build(candidates: impl IntoIterator<Item = SpellCandidate>) -> Self {
        let mut by_len_and_first: HashMap<usize, HashMap<u8, Vec<IndexedSpellEntry>>> =
            HashMap::new();
        for item in candidates {
            if item.key.len() < 2 || item.key.len() > MAX_BUCKET_LEN || !item.key.is_ascii() {
                continue;
            }
            let first = item.key.as_bytes()[0];
            let char_mask = ascii_char_mask(item.key.as_bytes());
            by_len_and_first
                .entry(item.key.len())
                .or_default()
                .entry(first)
                .or_default()
                .push(IndexedSpellEntry {
                    key: item.key,
                    canonical: item.canonical,
                    post_count: item.post_count,
                    char_mask,
                });
        }
        Self { by_len_and_first }
    }

    pub fn suggest_nearest(&self, raw_query: &str, limit: usize) -> Vec<String> {
        let clean = normalize_under_tag(raw_query);
        if limit == 0
            || clean.len() < 3
            || clean.len() > MAX_BUCKET_LEN
            || !is_ascii_tag_key(&clean)
        {
            return Vec::new();
        }
        let max_dist = if clean.len() >= 8 { 3 } else { 2 };
        let max_dist_u32 = max_dist as u32;
        let q_bytes = clean.as_bytes();
        let q_mask = ascii_char_mask(q_bytes);
        let first_byte = q_bytes[0];
        let min_len = clean.len().saturating_sub(max_dist).max(2);
        let max_len = (clean.len() + max_dist).min(MAX_BUCKET_LEN);

        let mut hits: Vec<(&str, usize, bool, u64)> = Vec::new();

        for len in min_len..=max_len {
            let Some(by_first) = self.by_len_and_first.get(&len) else {
                continue;
            };
            if len == clean.len() {
                for (&bucket_first, list) in by_first {
                    let same_prefix = bucket_first == first_byte;
                    for entry in list {
                        if (q_mask & !entry.char_mask).count_ones() > max_dist_u32
                            || (entry.char_mask & !q_mask).count_ones() > max_dist_u32
                        {
                            continue;
                        }
                        let dist =
                            bounded_edit_distance_bytes(q_bytes, entry.key.as_bytes(), max_dist);
                        if dist <= max_dist {
                            hits.push((&entry.canonical, dist, same_prefix, entry.post_count));
                        }
                    }
                }
            } else if let Some(list) = by_first.get(&first_byte) {
                for entry in list {
                    if (q_mask & !entry.char_mask).count_ones() > max_dist_u32
                        || (entry.char_mask & !q_mask).count_ones() > max_dist_u32
                    {
                        continue;
                    }
                    let dist = bounded_edit_distance_bytes(q_bytes, entry.key.as_bytes(), max_dist);
                    if dist <= max_dist {
                        hits.push((&entry.canonical, dist, true, entry.post_count));
                    }
                }
            }
        }

        hits.sort_by(|a, b| {
            a.1.cmp(&b.1)
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| b.3.cmp(&a.3))
                .then_with(|| a.0.cmp(b.0))
        });

        let mut out = Vec::with_capacity(limit);
        let mut seen = HashSet::with_capacity(limit);
        for (canonical, _, _, _) in hits {
            if seen.insert(canonical) {
                out.push(canonical.to_owned());
                if out.len() >= limit {
                    break;
                }
            }
        }
        out
    }
}

fn is_ascii_tag_key(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'(' | b')' | b'/' | b'-'))
}

/// Bounded Optimal String Alignment (Damerau-Levenshtein) edit distance.
/// Returns `max_dist + 1` as soon as the edit distance exceeds `max_dist`.
pub fn bounded_edit_distance(a: &str, b: &str, max_dist: usize) -> usize {
    bounded_edit_distance_bytes(a.as_bytes(), b.as_bytes(), max_dist)
}

fn bounded_edit_distance_bytes(a: &[u8], b: &[u8], max_dist: usize) -> usize {
    let m = a.len();
    let n = b.len();
    if m.abs_diff(n) > max_dist {
        return max_dist + 1;
    }
    if m == 0 {
        return n;
    }
    if n == 0 {
        return m;
    }

    let sentinel = max_dist + 1;
    if n <= MAX_BUCKET_LEN {
        let mut prev_prev = [sentinel; MAX_BUCKET_LEN + 1];
        let mut prev = [sentinel; MAX_BUCKET_LEN + 1];
        let mut curr = [sentinel; MAX_BUCKET_LEN + 1];
        for (j, slot) in prev.iter_mut().take(n + 1).enumerate() {
            *slot = j;
        }
        return osa_dp(a, b, max_dist, &mut prev_prev, &mut prev, &mut curr);
    }

    let mut prev_prev = vec![sentinel; n + 1];
    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![sentinel; n + 1];
    osa_dp(a, b, max_dist, &mut prev_prev, &mut prev, &mut curr)
}

fn osa_dp(
    a: &[u8],
    b: &[u8],
    max_dist: usize,
    prev_prev: &mut [usize],
    prev: &mut [usize],
    curr: &mut [usize],
) -> usize {
    let m = a.len();
    let n = b.len();
    let sentinel = max_dist + 1;

    for i in 1..=m {
        let j_start = i.saturating_sub(max_dist).max(1);
        let j_end = (i + max_dist).min(n);
        if j_start == 1 {
            curr[0] = i;
        } else {
            curr[j_start - 1] = sentinel;
        }
        if j_end < n {
            curr[j_end + 1] = sentinel;
        }

        let mut row_min = sentinel;
        let ca = a[i - 1];
        for j in j_start..=j_end {
            let cb = b[j - 1];
            let cost = usize::from(ca != cb);
            let del = prev[j] + 1;
            let ins = curr[j - 1] + 1;
            let sub = prev[j - 1] + cost;
            let mut best = del.min(ins).min(sub);
            if i > 1 && j > 1 && ca == b[j - 2] && a[i - 2] == cb {
                best = best.min(prev_prev[j - 2] + 1);
            }
            curr[j] = best;
            if best < row_min {
                row_min = best;
            }
        }
        if row_min > max_dist {
            return sentinel;
        }
        prev_prev[..=n].copy_from_slice(&prev[..=n]);
        prev[..=n].copy_from_slice(&curr[..=n]);
    }
    prev[n]
}

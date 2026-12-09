use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use workbench_contracts::{
    ColorCalibrationItem, ColorCalibrationProfile, ColorCalibrationRegime,
    ColorCalibrationRegimeOption, ColorCalibrationWorkspace, ColorFilmicStats, ColorRegimeCentroid,
    ColorSkinAnchors,
};
use workbench_platform::files::atomic_write_json;

pub use crate::calibration_kmeans::{ImageColorFeatures, extract_image_color_features};
use crate::calibration_kmeans::{QUANTILE_MIDS, RegimePartition, classify_cluster_regimes};
pub use crate::calibration_math::{
    lab_to_linear_rgb, lch_to_srgb_hex, linear_to_srgb, srgb_to_linear, srgb_u8_to_lab,
};
use crate::calibration_math::{median_of, round3, round4};
use crate::error::TrainingError;

pub const SEMANTIC_REGIMES: &[(&str, &str)] = &[
    ("sunlit_day", "室外强光"),
    ("soft_indoor", "室内柔光"),
    ("warm_sunset", "黄昏暖光"),
    ("night_dim", "夜晚暗光"),
];

const NIGHT_TAGS: &[&str] = &[
    "night",
    "night sky",
    "moonlight",
    "starry sky",
    "dark",
    "dim lighting",
    "neon lights",
    "evening",
    "dark background",
];
const SUNSET_TAGS: &[&str] = &[
    "sunset",
    "sunrise",
    "golden hour",
    "twilight",
    "dusk",
    "dawn",
    "warm lighting",
];
const INDOOR_TAGS: &[&str] = &[
    "indoors",
    "bedroom",
    "classroom",
    "living room",
    "kitchen",
    "bathroom",
    "library",
    "hallway",
    "cafe",
    "office",
    "room",
    "on bed",
    "window",
    "curtains",
];
const OUTDOOR_SUN_TAGS: &[&str] = &[
    "outdoors",
    "sunlight",
    "blue sky",
    "day",
    "dappled sunlight",
    "sunbeam",
    "lens flare",
    "backlighting",
    "sky",
    "beach",
    "park",
    "street",
    "grass",
    "trees",
    "cloudy sky",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCalibrationState {
    pub workspace: ColorCalibrationWorkspace,
    pub features_by_rel: BTreeMap<String, ImageColorFeatures>,
    pub overrides: BTreeMap<String, String>,
    pub tags_by_rel: BTreeMap<String, BTreeSet<String>>,
}

pub fn sanitize_profile_name(raw: &str) -> Result<String, TrainingError> {
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_under = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            cleaned.push(ch);
            prev_under = false;
        } else if !prev_under {
            cleaned.push('_');
            prev_under = true;
        }
    }
    let trimmed = cleaned.trim_matches(|c: char| matches!(c, '.' | '_' | '-'));
    if trimmed.is_empty() || matches!(trimmed, "." | ".." | "none") {
        return Err(TrainingError::InvalidInput(
            "Invalid calibration profile name".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

fn first_tag_hit<'a>(tags: &'a BTreeSet<String>, vocab: &[&str]) -> Option<&'a str> {
    tags.iter()
        .find(|tag| vocab.contains(&tag.as_str()))
        .map(String::as_str)
}

#[must_use]
pub fn classify_semantic_regime(
    feat: &ImageColorFeatures,
    tags: &BTreeSet<String>,
) -> (String, String) {
    let bg_l50 = feat.bg_l50;
    let bg_l90 = feat.bg_l90;
    let hi_ratio = feat.highlight_ratio;
    let amb_a = feat.ambient_a;
    let amb_b = feat.ambient_b;
    let skin_l50 = feat.skin_l50;

    if bg_l50 < 36.0
        || (bg_l50 < 46.0 && skin_l50 < 66.0 && bg_l90 < 72.0)
        || (first_tag_hit(tags, NIGHT_TAGS).is_some() && bg_l50 < 62.0 && hi_ratio < 0.20)
        || (bg_l50 < 52.0 && amb_b < -6.0 && hi_ratio < 0.08)
    {
        let reason = first_tag_hit(tags, NIGHT_TAGS).map_or_else(
            || format!("光度暗调 L50={bg_l50:.0}"),
            |t| format!("标签 {t} · L50={bg_l50:.0}"),
        );
        return ("night_dim".to_owned(), reason);
    }

    if (first_tag_hit(tags, SUNSET_TAGS).is_some() && (amb_b > 4.0 || amb_a > 2.5))
        || (amb_b > 12.0 && amb_a > 3.0 && bg_l50 < 78.0)
    {
        let reason = first_tag_hit(tags, SUNSET_TAGS).map_or_else(
            || format!("光度暖氛围 b*={amb_b:.0}"),
            |t| format!("标签 {t} · b*={amb_b:.0}"),
        );
        return ("warm_sunset".to_owned(), reason);
    }

    if (first_tag_hit(tags, OUTDOOR_SUN_TAGS).is_some()
        && (bg_l90 >= 78.0 || hi_ratio >= 0.06 || skin_l50 >= 76.0))
        || (bg_l90 >= 88.0 && hi_ratio >= 0.12 && skin_l50 >= 77.0)
        || (bg_l50 >= 66.0 && skin_l50 >= 78.0)
    {
        let reason = first_tag_hit(tags, OUTDOOR_SUN_TAGS).map_or_else(
            || format!("光度高光 {:.0}%", hi_ratio * 100.0),
            |t| format!("标签 {t} · L90={bg_l90:.0}"),
        );
        return ("sunlit_day".to_owned(), reason);
    }

    let reason = first_tag_hit(tags, INDOOR_TAGS).map_or_else(
        || format!("光度柔光 L50={bg_l50:.0}"),
        |t| format!("标签 {t} · L50={bg_l50:.0}"),
    );
    ("soft_indoor".to_owned(), reason)
}

fn robust_pool<'a>(members: &[&'a ImageColorFeatures]) -> Vec<&'a ImageColorFeatures> {
    if members.len() < 8 {
        return members.to_vec();
    }
    let vals: Vec<f64> = members.iter().map(|m| m.skin_l50).collect();
    let med = median_of(&vals);
    let devs: Vec<f64> = vals.iter().map(|v| (v - med).abs()).collect();
    let mad = median_of(&devs);
    let cutoff = 3.0 * mad.max(1.5);
    let filtered: Vec<&ImageColorFeatures> = members
        .iter()
        .copied()
        .filter(|m| (m.skin_l50 - med).abs() <= cutoff)
        .collect();
    if filtered.len() >= 3 {
        filtered
    } else {
        members.to_vec()
    }
}

fn circular_mean_deg(angles: &[f64]) -> f64 {
    if angles.is_empty() {
        return 0.0;
    }
    let n = angles.len() as f64;
    let s = angles.iter().map(|a| a.to_radians().sin()).sum::<f64>() / n;
    let c = angles.iter().map(|a| a.to_radians().cos()).sum::<f64>() / n;
    s.atan2(c).to_degrees().rem_euclid(360.0)
}

fn aggregate_regime(
    id: &str,
    label: &str,
    members: &[&ImageColorFeatures],
) -> ColorCalibrationRegime {
    let pool = robust_pool(members);
    let mut luma = Vec::with_capacity(5);
    let mut chroma = Vec::with_capacity(5);
    let mut hue_deg = Vec::with_capacity(5);

    for col in 0..5 {
        let l_vals: Vec<f64> = pool
            .iter()
            .filter_map(|m| m.skin_l.get(col).copied())
            .collect();
        let c_vals: Vec<f64> = pool
            .iter()
            .filter_map(|m| m.skin_c.get(col).copied())
            .collect();
        let h_vals: Vec<f64> = pool
            .iter()
            .filter_map(|m| m.skin_h.get(col).copied())
            .collect();
        let mut lv = median_of(&l_vals);
        if col > 0 {
            let cap = 99.5_f64 - (4 - col) as f64 * 0.5_f64;
            let prev: f64 = luma[col - 1];
            lv = lv.max((prev + 0.5_f64).min(cap));
        }
        luma.push(round3(lv));
        chroma.push(round3(median_of(&c_vals).max(0.0)));
        hue_deg.push(round3(circular_mean_deg(&h_vals)));
    }
    let swatches: Vec<String> = (0..5)
        .map(|i| lch_to_srgb_hex(luma[i], chroma[i], hue_deg[i]))
        .collect();

    let med_field = |f: fn(&ImageColorFeatures) -> f64| -> f64 {
        let vals: Vec<f64> = pool.iter().map(|m| f(m)).collect();
        median_of(&vals)
    };
    let black_floor_l = med_field(|m| m.black_floor_l);
    let highlight_ceiling_l = med_field(|m| m.highlight_ceiling_l);
    let halation = med_field(|m| m.halation_score);

    ColorCalibrationRegime {
        id: id.to_owned(),
        label: label.to_owned(),
        sample_count: u32::try_from(members.len()).unwrap_or(u32::MAX),
        low_confidence: members.len() < 5,
        centroid: ColorRegimeCentroid {
            bg_l50: round3(med_field(|m| m.bg_l50)),
            bg_l90: round3(med_field(|m| m.bg_l90)),
            highlight_ratio: round4(med_field(|m| m.highlight_ratio)),
            ambient_a: round3(med_field(|m| m.ambient_a)),
            ambient_b: round3(med_field(|m| m.ambient_b)),
            skin_l50: round3(med_field(|m| m.skin_l50)),
            skin_contrast: round3(med_field(|m| m.skin_contrast)),
        },
        skin_anchors: ColorSkinAnchors {
            quantiles: QUANTILE_MIDS.to_vec(),
            luma,
            chroma,
            hue_deg,
            swatches,
        },
        filmic: ColorFilmicStats {
            black_floor_l: round3(black_floor_l),
            highlight_ceiling_l: round3(highlight_ceiling_l),
            shadow_floor: round3(((black_floor_l - 4.0) / 24.0).clamp(0.0, 0.65)),
            highlight_rolloff: round3(((99.5 - highlight_ceiling_l) / 14.0).clamp(0.05, 0.55)),
            sun_halation: round3(halation.clamp(0.0, 0.65)),
        },
    }
}

pub(crate) fn extract_features_parallel(
    entries: &[(String, String, PathBuf)],
    cached: &BTreeMap<String, ImageColorFeatures>,
    force_reextract: bool,
) -> (
    Vec<ImageColorFeatures>,
    BTreeMap<String, ImageColorFeatures>,
) {
    let mut results: Vec<Option<ImageColorFeatures>> = vec![None; entries.len()];
    let mut pending = Vec::new();
    for (idx, (rel, sha, path)) in entries.iter().enumerate() {
        if !force_reextract
            && let Some(prev) = cached.get(rel)
            && prev.sha256 == *sha
            && (!prev.skin_l.is_empty() || prev.skipped)
        {
            results[idx] = Some(prev.clone());
        } else {
            pending.push((idx, rel, sha, path));
        }
    }

    if !pending.is_empty() {
        let workers = std::thread::available_parallelism()
            .map_or(4, std::num::NonZeroUsize::get)
            .clamp(1, 8)
            .min(pending.len());
        let next_pos = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(workers);
            let pending_ref = &pending;
            let pos_ref = &next_pos;
            for _ in 0..workers {
                handles.push(scope.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        let p = pos_ref.fetch_add(1, Ordering::Relaxed);
                        if p >= pending_ref.len() {
                            break;
                        }
                        let (orig_idx, rel, sha, path) = pending_ref[p];
                        let feat = extract_image_color_features(path, rel, sha, 384);
                        local.push((orig_idx, feat));
                    }
                    local
                }));
            }
            for handle in handles {
                if let Ok(local) = handle.join() {
                    for (idx, feat) in local {
                        results[idx] = Some(feat);
                    }
                }
            }
        });
    }

    let mut ordered = Vec::with_capacity(entries.len());
    let mut next_cache = BTreeMap::new();
    for (idx, opt) in results.into_iter().enumerate() {
        let feat = opt.unwrap_or_else(|| {
            let (rel, sha, path) = &entries[idx];
            extract_image_color_features(path, rel, sha, 384)
        });
        next_cache.insert(feat.rel_path.clone(), feat.clone());
        ordered.push(feat);
    }
    (ordered, next_cache)
}

#[allow(clippy::too_many_lines)]
pub fn build_calibration_workspace(
    profile_name: &str,
    features: &[ImageColorFeatures],
    tags_by_rel: &BTreeMap<String, BTreeSet<String>>,
    strategy: &str,
    cluster_count: u32,
    overrides: &BTreeMap<String, String>,
) -> Result<ColorCalibrationWorkspace, TrainingError> {
    let clean_name = sanitize_profile_name(profile_name)?;
    let norm_strategy = if strategy == "cluster" {
        "cluster"
    } else {
        "semantic"
    };
    let norm_k = cluster_count.clamp(2, 4);

    let (auto_map, regime_defs): RegimePartition = if norm_strategy == "cluster" {
        classify_cluster_regimes(features, norm_k as usize)
    } else {
        let defs: Vec<(String, String)> = SEMANTIC_REGIMES
            .iter()
            .map(|(id, lbl)| ((*id).to_owned(), (*lbl).to_owned()))
            .collect();
        let mut map = BTreeMap::new();
        for f in features {
            if !f.skipped {
                let tags = tags_by_rel.get(&f.rel_path).cloned().unwrap_or_default();
                map.insert(f.rel_path.clone(), classify_semantic_regime(f, &tags));
            }
        }
        (map, defs)
    };

    let valid_ids: BTreeSet<&str> = regime_defs.iter().map(|(id, _)| id.as_str()).collect();
    let mut grouped: BTreeMap<&str, Vec<&ImageColorFeatures>> = regime_defs
        .iter()
        .map(|(id, _)| (id.as_str(), Vec::new()))
        .collect();
    let mut items_out = Vec::with_capacity(features.len());
    let mut override_count = 0_u32;
    let mut skipped_count = 0_u32;
    let fallback_id = regime_defs
        .first()
        .map_or("soft_indoor", |(id, _)| id.as_str());

    for f in features {
        if f.skipped {
            skipped_count += 1;
            items_out.push(ColorCalibrationItem {
                rel_path: f.rel_path.clone(),
                sha256: f.sha256.clone(),
                auto_regime: None,
                effective_regime: None,
                overridden: false,
                reason: if f.skip_reason.is_empty() {
                    "low_skin_coverage".to_owned()
                } else {
                    f.skip_reason.clone()
                },
                skipped: true,
                skin_coverage: f.skin_coverage,
                bg_l50: f.bg_l50,
                ambient_b: f.ambient_b,
                skin_l50: f.skin_l50,
            });
            continue;
        }

        let (auto_regime, reason) = auto_map
            .get(&f.rel_path)
            .cloned()
            .unwrap_or_else(|| (fallback_id.to_owned(), "默认归类".to_owned()));
        let req_ov = overrides.get(&f.rel_path).map(String::as_str);
        let (effective, overridden) = if let Some(ov) = req_ov
            && valid_ids.contains(ov)
            && ov != auto_regime
        {
            override_count += 1;
            (ov.to_owned(), true)
        } else {
            (auto_regime.clone(), false)
        };

        if let Some(bucket) = grouped.get_mut(effective.as_str()) {
            bucket.push(f);
        }
        items_out.push(ColorCalibrationItem {
            rel_path: f.rel_path.clone(),
            sha256: f.sha256.clone(),
            auto_regime: Some(auto_regime),
            effective_regime: Some(effective),
            overridden,
            reason,
            skipped: false,
            skin_coverage: f.skin_coverage,
            bg_l50: f.bg_l50,
            ambient_b: f.ambient_b,
            skin_l50: f.skin_l50,
        });
    }

    let regimes: Vec<ColorCalibrationRegime> = regime_defs
        .iter()
        .filter_map(|(id, label)| {
            let members = grouped.get(id.as_str())?;
            (!members.is_empty()).then(|| aggregate_regime(id, label, members))
        })
        .collect();
    let available_regimes: Vec<ColorCalibrationRegimeOption> = regime_defs
        .into_iter()
        .map(|(id, label)| ColorCalibrationRegimeOption { id, label })
        .collect();
    let source_count = u32::try_from(features.len()).unwrap_or(u32::MAX);
    let used_count = source_count.saturating_sub(skipped_count);

    Ok(ColorCalibrationWorkspace {
        profile: ColorCalibrationProfile {
            version: 1,
            name: clean_name,
            strategy: norm_strategy.to_owned(),
            cluster_count: norm_k,
            created_at: Utc::now(),
            source_count,
            used_count,
            skipped_count,
            override_count,
            regimes,
        },
        available_regimes,
        items: items_out,
        published_paths: Vec::new(),
    })
}

/// Export a version-1 CIELAB calibration profile JSON into target directories.
pub fn publish_color_profile_json(
    profile: &ColorCalibrationProfile,
    target_dirs: &[PathBuf],
) -> Result<Vec<String>, TrainingError> {
    let clean_name = sanitize_profile_name(&profile.name)?;
    let mut seen = BTreeSet::new();
    let mut written = Vec::new();
    for dir in target_dirs {
        let key = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.clone());
        if !seen.insert(key) {
            continue;
        }
        let dest = dir.join(format!("{clean_name}.json"));
        atomic_write_json(&dest, profile)?;
        written.push(dest.to_string_lossy().into_owned());
    }
    Ok(written)
}

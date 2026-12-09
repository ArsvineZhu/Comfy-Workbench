use std::collections::BTreeMap;
use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageReader};
use serde::{Deserialize, Serialize};

use crate::calibration_math::{
    estimate_halation_score, estimate_skin_mask_lab, median_of, quantile_sorted, round3, round4,
    srgb_u8_to_lab,
};

const QUANTILE_BOUNDS: [f64; 6] = [0.0, 0.20, 0.40, 0.62, 0.84, 1.0];
pub(crate) const QUANTILE_MIDS: [f64; 5] = [0.10, 0.30, 0.51, 0.73, 0.92];
const FEATURE_WEIGHTS: [f64; 7] = [1.6, 1.2, 1.1, 0.8, 1.2, 1.3, 0.7];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageColorFeatures {
    pub rel_path: String,
    pub sha256: String,
    pub bg_l10: f64,
    pub bg_l50: f64,
    pub bg_l90: f64,
    pub highlight_ratio: f64,
    pub ambient_a: f64,
    pub ambient_b: f64,
    pub black_floor_l: f64,
    pub highlight_ceiling_l: f64,
    pub halation_score: f64,
    pub skin_coverage: f64,
    pub skipped: bool,
    pub skip_reason: String,
    pub skin_l50: f64,
    pub skin_contrast: f64,
    pub skin_l: Vec<f64>,
    pub skin_c: Vec<f64>,
    pub skin_h: Vec<f64>,
}

impl ImageColorFeatures {
    fn skipped(rel_path: String, sha256: String, reason: &str, bg_l50: f64) -> Self {
        Self {
            rel_path,
            sha256,
            bg_l10: 0.0,
            bg_l50: round3(bg_l50),
            bg_l90: 0.0,
            highlight_ratio: 0.0,
            ambient_a: 0.0,
            ambient_b: 0.0,
            black_floor_l: 0.0,
            highlight_ceiling_l: 0.0,
            halation_score: 0.0,
            skin_coverage: 0.0,
            skipped: true,
            skip_reason: reason.to_owned(),
            skin_l50: round3(bg_l50),
            skin_contrast: 0.0,
            skin_l: Vec::new(),
            skin_c: Vec::new(),
            skin_h: Vec::new(),
        }
    }
}

/// Extract per-image CIELAB scene photometry and unshifted 5-quantile skin anchors.
#[allow(clippy::too_many_lines)]
pub fn extract_image_color_features(
    path: &Path,
    rel_path: &str,
    sha256: &str,
    max_side: u32,
) -> ImageColorFeatures {
    let decoded = (|| -> Result<DynamicImage, Box<dyn std::error::Error>> {
        let reader = ImageReader::open(path)?.with_guessed_format()?;
        let mut decoder = reader.into_decoder()?;
        let orientation = decoder.orientation().ok();
        let mut img = DynamicImage::from_decoder(decoder)?;
        if let Some(ori) = orientation {
            img.apply_orientation(ori);
        }
        if max_side > 0 && img.width().max(img.height()) > max_side {
            img = img.resize(max_side, max_side, FilterType::Triangle);
        }
        Ok(img)
    })();

    let img = match decoded {
        Ok(i) => i,
        Err(err) => {
            return ImageColorFeatures::skipped(
                rel_path.to_owned(),
                sha256.to_owned(),
                &format!("decode_error: {err}"),
                0.0,
            );
        }
    };

    let rgb = img.to_rgb8();
    let w = rgb.width() as usize;
    let h = rgb.height() as usize;
    let total = w.saturating_mul(h);
    if total == 0 {
        return ImageColorFeatures::skipped(
            rel_path.to_owned(),
            sha256.to_owned(),
            "empty_image",
            0.0,
        );
    }

    let lab: Vec<[f32; 3]> = rgb
        .pixels()
        .map(|px| srgb_u8_to_lab(px[0], px[1], px[2]))
        .collect();
    let skin_mask = estimate_skin_mask_lab(&lab, w, h);

    let mut all_luma = Vec::with_capacity(total);
    let mut bg_luma = Vec::with_capacity(total);
    let mut skin_indices = Vec::new();
    let mut hi_count = 0_usize;

    for (i, &[l, _, _]) in lab.iter().enumerate() {
        let lf = f64::from(l);
        all_luma.push(lf);
        if l > 90.0 {
            hi_count += 1;
        }
        if skin_mask[i] < 0.25 {
            bg_luma.push(lf);
        }
        if skin_mask[i] > 0.35 && l > 16.0 {
            skin_indices.push(i);
        }
    }

    let skin_coverage = skin_indices.len() as f64 / total as f64;
    let use_all_for_bg = (bg_luma.len() as f64 / total as f64) < 0.12;
    let bg_slice = if use_all_for_bg { &all_luma } else { &bg_luma };
    let mut sorted_bg = bg_slice.clone();
    sorted_bg.sort_by(f64::total_cmp);
    let bg_l10 = quantile_sorted(&sorted_bg, 0.10);
    let bg_l50 = quantile_sorted(&sorted_bg, 0.50);
    let bg_l90 = quantile_sorted(&sorted_bg, 0.90);

    let mut amb_a = Vec::new();
    let mut amb_b = Vec::new();
    let mut amb_fallback_a = Vec::new();
    let mut amb_fallback_b = Vec::new();
    for (i, &[l, a, b]) in lab.iter().enumerate() {
        if use_all_for_bg || skin_mask[i] < 0.25 {
            amb_fallback_a.push(f64::from(a));
            amb_fallback_b.push(f64::from(b));
            if (14.0..=92.0).contains(&l) {
                amb_a.push(f64::from(a));
                amb_b.push(f64::from(b));
            }
        }
    }
    let ambient_a = if amb_a.len() >= 24 {
        median_of(&amb_a)
    } else {
        median_of(&amb_fallback_a)
    };
    let ambient_b = if amb_b.len() >= 24 {
        median_of(&amb_b)
    } else {
        median_of(&amb_fallback_b)
    };

    let highlight_ratio = hi_count as f64 / total as f64;
    let mut sorted_all = all_luma;
    sorted_all.sort_by(f64::total_cmp);
    let black_floor_l = quantile_sorted(&sorted_all, 0.01);
    let highlight_ceiling_l = quantile_sorted(&sorted_all, 0.98);
    let halation_score = estimate_halation_score(&lab, &skin_mask, w, h);

    if skin_indices.len() < 96 || skin_coverage < 0.015 {
        let mut skipped = ImageColorFeatures::skipped(
            rel_path.to_owned(),
            sha256.to_owned(),
            "low_skin_coverage",
            bg_l50,
        );
        skipped.bg_l10 = round3(bg_l10);
        skipped.bg_l90 = round3(bg_l90);
        skipped.highlight_ratio = round4(highlight_ratio);
        skipped.ambient_a = round3(ambient_a);
        skipped.ambient_b = round3(ambient_b);
        skipped.black_floor_l = round3(black_floor_l);
        skipped.highlight_ceiling_l = round3(highlight_ceiling_l);
        skipped.halation_score = round4(halation_score);
        skipped.skin_coverage = round4(skin_coverage);
        return skipped;
    }

    let mut s_luma: Vec<f64> = skin_indices.iter().map(|&i| f64::from(lab[i][0])).collect();
    s_luma.sort_by(f64::total_cmp);
    let edges: Vec<f64> = QUANTILE_BOUNDS
        .iter()
        .map(|&q| quantile_sorted(&s_luma, q))
        .collect();
    let mut skin_luma: Vec<f64> = QUANTILE_MIDS
        .iter()
        .map(|&q| quantile_sorted(&s_luma, q))
        .collect();
    for i in 1..skin_luma.len() {
        if skin_luma[i] < skin_luma[i - 1] {
            skin_luma[i] = skin_luma[i - 1];
        }
    }

    let mut skin_chroma = Vec::with_capacity(5);
    let mut skin_hue = Vec::with_capacity(5);
    let skin_total_f = skin_indices.len() as f64;
    let (total_lab_a, total_lab_b) = skin_indices.iter().fold((0.0_f64, 0.0_f64), |acc, &i| {
        (acc.0 + f64::from(lab[i][1]), acc.1 + f64::from(lab[i][2]))
    });

    for idx in 0..5 {
        let lo = edges[idx];
        let hi = edges[idx + 1];
        let mut sum_a = 0.0_f64;
        let mut sum_b = 0.0_f64;
        let mut cnt = 0_usize;
        for &i in &skin_indices {
            let l = f64::from(lab[i][0]);
            if l >= lo && l <= hi {
                sum_a += f64::from(lab[i][1]);
                sum_b += f64::from(lab[i][2]);
                cnt += 1;
            }
        }
        let (ma, mb) = if cnt >= 4 {
            (sum_a / cnt as f64, sum_b / cnt as f64)
        } else {
            (total_lab_a / skin_total_f, total_lab_b / skin_total_f)
        };
        skin_chroma.push(round3(ma.hypot(mb)));
        skin_hue.push(round3(mb.atan2(ma).to_degrees().rem_euclid(360.0)));
    }

    let skin_l50 = skin_luma[2];
    let skin_contrast = skin_luma[4] - skin_luma[0];
    ImageColorFeatures {
        rel_path: rel_path.to_owned(),
        sha256: sha256.to_owned(),
        bg_l10: round3(bg_l10),
        bg_l50: round3(bg_l50),
        bg_l90: round3(bg_l90),
        highlight_ratio: round4(highlight_ratio),
        ambient_a: round3(ambient_a),
        ambient_b: round3(ambient_b),
        black_floor_l: round3(black_floor_l),
        highlight_ceiling_l: round3(highlight_ceiling_l),
        halation_score: round4(halation_score),
        skin_coverage: round4(skin_coverage),
        skipped: false,
        skip_reason: String::new(),
        skin_l50: round3(skin_l50),
        skin_contrast: round3(skin_contrast),
        skin_l: skin_luma.into_iter().map(round3).collect(),
        skin_c: skin_chroma,
        skin_h: skin_hue,
    }
}

fn feature_vec(f: &ImageColorFeatures) -> [f64; 7] {
    [
        f.bg_l50,
        f.bg_l90,
        f.highlight_ratio * 100.0,
        f.ambient_a,
        f.ambient_b,
        f.skin_l50,
        f.skin_contrast,
    ]
}

fn splitmix_f64(state: &mut u64) -> f64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    (z >> 11) as f64 / ((1_u64 << 53) as f64)
}

fn sq_dist_7(a: &[f64; 7], b: &[f64; 7]) -> f64 {
    (0..7).map(|i| (a[i] - b[i]).powi(2)).sum()
}

fn cluster_label(l50: f64, amb_b: f64, hi_ratio: f64) -> &'static str {
    if l50 < 45.0 {
        "低照度暗光"
    } else if amb_b > 8.5 && l50 < 78.0 {
        "暖调光影"
    } else if l50 >= 66.0 || hi_ratio >= 0.12 {
        "高亮光影"
    } else {
        "柔和中调"
    }
}

pub(crate) type RegimePartition = (BTreeMap<String, (String, String)>, Vec<(String, String)>);

#[allow(clippy::too_many_lines)]
pub(crate) fn classify_cluster_regimes(
    features: &[ImageColorFeatures],
    cluster_count: usize,
) -> RegimePartition {
    let active: Vec<&ImageColorFeatures> = features.iter().filter(|f| !f.skipped).collect();
    if active.is_empty() {
        return (
            BTreeMap::new(),
            vec![("cluster_0".to_owned(), "柔和中调".to_owned())],
        );
    }

    let n = active.len();
    let k = cluster_count.clamp(1, 4).min(n);
    let raw: Vec<[f64; 7]> = active.iter().map(|f| feature_vec(f)).collect();

    let mut mean = [0.0_f64; 7];
    for row in &raw {
        for d in 0..7 {
            mean[d] += row[d];
        }
    }
    for m in &mut mean {
        *m /= n as f64;
    }

    let mut std_dev = [0.0_f64; 7];
    for row in &raw {
        for d in 0..7 {
            std_dev[d] += (row[d] - mean[d]).powi(2);
        }
    }
    for s in &mut std_dev {
        *s = (*s / n as f64).sqrt().max(1e-3);
    }

    let scaled: Vec<[f64; 7]> = raw
        .iter()
        .map(|row| {
            let mut out = [0.0_f64; 7];
            for d in 0..7 {
                out[d] = ((row[d] - mean[d]) / std_dev[d]) * FEATURE_WEIGHTS[d];
            }
            out
        })
        .collect();

    let first_idx = raw
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a[0].total_cmp(&b[0]))
        .map_or(0, |(i, _)| i);
    let mut centers = vec![scaled[first_idx]];
    let mut min_d2: Vec<f64> = scaled.iter().map(|p| sq_dist_7(p, &centers[0])).collect();
    let mut rng_state = 42_u64;

    while centers.len() < k {
        let total: f64 = min_d2.iter().sum();
        if total <= 1e-12 {
            break;
        }
        let target = splitmix_f64(&mut rng_state) * total;
        let mut accum = 0.0_f64;
        let mut chosen = n - 1;
        for (i, &d2) in min_d2.iter().enumerate() {
            accum += d2;
            if accum >= target {
                chosen = i;
                break;
            }
        }
        centers.push(scaled[chosen]);
        for (i, d2) in min_d2.iter_mut().enumerate() {
            *d2 = d2.min(sq_dist_7(&scaled[i], &scaled[chosen]));
        }
    }

    let k_eff = centers.len();
    let mut labels = vec![0_usize; n];
    for _ in 0..32 {
        let mut changed = false;
        for (i, p) in scaled.iter().enumerate() {
            let best = centers
                .iter()
                .enumerate()
                .min_by(|(_, ca), (_, cb)| sq_dist_7(p, ca).total_cmp(&sq_dist_7(p, cb)))
                .map_or(0, |(ci, _)| ci);
            if labels[i] != best {
                labels[i] = best;
                changed = true;
            }
        }
        if !changed {
            break;
        }
        for (ci, center) in centers.iter_mut().enumerate() {
            let mut sum = [0.0_f64; 7];
            let mut cnt = 0_usize;
            for (i, &lbl) in labels.iter().enumerate() {
                if lbl == ci {
                    cnt += 1;
                    for d in 0..7 {
                        sum[d] += scaled[i][d];
                    }
                }
            }
            if cnt > 0 {
                for d in 0..7 {
                    center[d] = sum[d] / cnt as f64;
                }
            }
        }
    }

    let mut groups: Vec<(f64, f64, f64, Vec<usize>)> = Vec::new();
    for ci in 0..k_eff {
        let idxs: Vec<usize> = labels
            .iter()
            .enumerate()
            .filter_map(|(i, &l)| (l == ci).then_some(i))
            .collect();
        if idxs.is_empty() {
            continue;
        }
        let l50_vals: Vec<f64> = idxs.iter().map(|&i| raw[i][0]).collect();
        let b_vals: Vec<f64> = idxs.iter().map(|&i| raw[i][4]).collect();
        let hi_vals: Vec<f64> = idxs.iter().map(|&i| raw[i][2]).collect();
        groups.push((
            median_of(&l50_vals),
            median_of(&b_vals),
            median_of(&hi_vals) / 100.0,
            idxs,
        ));
    }
    groups.sort_by(|a, b| b.0.total_cmp(&a.0));

    let mut assignments = BTreeMap::new();
    let mut regime_defs = Vec::new();
    let mut seen_labels: BTreeMap<&'static str, usize> = BTreeMap::new();
    for (rank, (c_l50, c_b, c_hi, idxs)) in groups.into_iter().enumerate() {
        let cid = format!("cluster_{rank}");
        let base_lbl = cluster_label(c_l50, c_b, c_hi);
        let cnt = seen_labels.entry(base_lbl).or_insert(0);
        *cnt += 1;
        let final_lbl = if *cnt == 1 {
            base_lbl.to_owned()
        } else {
            format!("{base_lbl} #{cnt}")
        };
        regime_defs.push((cid.clone(), final_lbl));
        for idx in idxs {
            let f = active[idx];
            assignments.insert(
                f.rel_path.clone(),
                (
                    cid.clone(),
                    format!("聚类 #{} · L50={:.0}", rank + 1, f.bg_l50),
                ),
            );
        }
    }
    (assignments, regime_defs)
}

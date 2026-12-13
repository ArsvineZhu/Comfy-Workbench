use std::collections::BTreeMap;
use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageReader};
use serde::{Deserialize, Serialize};

const LAB_EPS: f64 = 216.0 / 24389.0;
const LAB_KAPPA: f64 = 24389.0 / 27.0;
const LAB_DELTA: f64 = 6.0 / 29.0;
const WHITE_D65: [f64; 3] = [0.950_470_0, 1.000_000_1, 1.088_830_0];

#[must_use]
pub fn srgb_to_linear(v: f64) -> f64 {
    let c = v.clamp(0.0, 1.0);
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

#[must_use]
pub fn linear_to_srgb(v: f64) -> f64 {
    let c = v.clamp(0.0, 1.0);
    if c <= 0.003_130_8 {
        c * 12.92
    } else {
        1.055 * c.max(1e-12).powf(1.0 / 2.4) - 0.055
    }
}

#[must_use]
pub fn srgb_u8_to_lab(red: u8, green: u8, blue: u8) -> [f32; 3] {
    let rl = srgb_to_linear(f64::from(red) / 255.0);
    let gl = srgb_to_linear(f64::from(green) / 255.0);
    let bl = srgb_to_linear(f64::from(blue) / 255.0);

    let cx = (0.412_456_4 * rl + 0.357_576_1 * gl + 0.180_437_5 * bl) / WHITE_D65[0];
    let cy = (0.212_672_9 * rl + 0.715_152_2 * gl + 0.072_175_0 * bl) / WHITE_D65[1];
    let cz = (0.019_333_9 * rl + 0.119_192_0 * gl + 0.950_304_1 * bl) / WHITE_D65[2];

    let transfer = |val: f64| {
        if val > LAB_EPS {
            val.cbrt()
        } else {
            (LAB_KAPPA * val + 16.0) / 116.0
        }
    };
    let fx = transfer(cx);
    let fy = transfer(cy);
    let fz = transfer(cz);
    [
        (116.0 * fy - 16.0) as f32,
        (500.0 * (fx - fy)) as f32,
        (200.0 * (fy - fz)) as f32,
    ]
}

#[must_use]
pub fn lab_to_linear_rgb(lab: [f64; 3]) -> [f64; 3] {
    let fy = (lab[0] + 16.0) / 116.0;
    let fx = lab[1] / 500.0 + fy;
    let fz = fy - lab[2] / 200.0;
    let inv = |v: f64| {
        if v > LAB_DELTA {
            v * v * v
        } else {
            (116.0 * v - 16.0) / LAB_KAPPA
        }
    };
    let x = inv(fx) * WHITE_D65[0];
    let y = inv(fy) * WHITE_D65[1];
    let z = inv(fz) * WHITE_D65[2];
    [
        3.240_454_836_021_408_7 * x - 1.537_138_850_102_575_1 * y - 0.498_531_546_868_481 * z,
        -0.969_266_389_875_653_8 * x + 1.876_010_928_842_491 * y + 0.041_556_082_346_673_545 * z,
        0.055_643_419_604_213_67 * x - 0.204_025_854_267_698_18 * y + 1.057_225_162_457_929 * z,
    ]
}

#[must_use]
pub fn lch_to_srgb_hex(luma: f64, chroma: f64, hue_deg: f64) -> String {
    let rad = hue_deg.to_radians();
    let (sin_h, cos_h) = rad.sin_cos();
    let probe = |scale: f64| {
        let c = chroma.max(0.0) * scale;
        lab_to_linear_rgb([luma, c * cos_h, c * sin_h])
    };
    let in_gamut = |rgb: [f64; 3]| rgb.iter().all(|&v| (-1e-6..=1.0 + 1e-6).contains(&v));
    let mut lin = probe(1.0);
    if !in_gamut(lin) {
        let mut lo = 0.0_f64;
        let mut hi = 1.0_f64;
        for _ in 0..20 {
            let mid = f64::midpoint(lo, hi);
            if in_gamut(probe(mid)) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        lin = probe(lo);
    }
    let r = (linear_to_srgb(lin[0]) * 255.0).round().clamp(0.0, 255.0) as u8;
    let g = (linear_to_srgb(lin[1]) * 255.0).round().clamp(0.0, 255.0) as u8;
    let b = (linear_to_srgb(lin[2]) * 255.0).round().clamp(0.0, 255.0) as u8;
    format!("#{r:02X}{g:02X}{b:02X}")
}

pub(crate) fn quantile_of(vals: &[f64], q: f64) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let mut sorted = vals.to_vec();
    sorted.sort_by(f64::total_cmp);
    quantile_sorted(&sorted, q)
}

pub(crate) fn quantile_sorted(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let pos = q.clamp(0.0, 1.0) * (sorted.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    let frac = pos - lo as f64;
    sorted[lo] * (1.0 - frac) + sorted[hi] * frac
}

pub(crate) fn median_of(vals: &[f64]) -> f64 {
    quantile_of(vals, 0.5)
}

pub(crate) fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

pub(crate) fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn smoothstep(v: f32) -> f32 {
    let t = v.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn box_blur_2d(channel: &[f32], w: usize, h: usize, radius: usize) -> Vec<f32> {
    if radius == 0 || w == 0 || h == 0 {
        return channel.to_vec();
    }
    let k = (2 * radius + 1) as f64;
    let mut horiz = vec![0.0_f64; w * h];
    let mut row_pref = vec![0.0_f64; w + 2 * radius + 1];
    for y in 0..h {
        let row = &channel[y * w..(y + 1) * w];
        row_pref[0] = 0.0;
        for px in 0..(w + 2 * radius) {
            let sx = px.saturating_sub(radius).min(w - 1);
            row_pref[px + 1] = row_pref[px] + f64::from(row[sx]);
        }
        for x in 0..w {
            horiz[y * w + x] = (row_pref[x + 2 * radius + 1] - row_pref[x]) / k;
        }
    }

    let mut out = vec![0.0_f32; w * h];
    let mut col_pref = vec![0.0_f64; h + 2 * radius + 1];
    for x in 0..w {
        col_pref[0] = 0.0;
        for py in 0..(h + 2 * radius) {
            let sy = py.saturating_sub(radius).min(h - 1);
            col_pref[py + 1] = col_pref[py] + horiz[sy * w + x];
        }
        for y in 0..h {
            out[y * w + x] = ((col_pref[y + 2 * radius + 1] - col_pref[y]) / k) as f32;
        }
    }
    out
}

fn estimate_ambient_cast(lab: &[[f32; 3]], width: usize, height: usize) -> (f64, f64, f64) {
    let bh = (height / 7).max(1);
    let bw = (width / 7).max(1);
    let mut border_l = Vec::new();
    let mut border_all_l = Vec::new();
    let mut cast_a = Vec::new();
    let mut cast_b = Vec::new();
    let mut frame_a = Vec::new();
    let mut frame_b = Vec::new();

    for py in 0..height {
        let on_y = py < bh || py >= height - bh;
        for px in 0..width {
            let is_border = on_y || px < bw || px >= width - bw;
            let [luma, ca, cb] = lab[py * width + px];
            let chroma = ca.hypot(cb);
            if is_border {
                border_all_l.push(f64::from(luma));
                if chroma <= 55.0 {
                    border_l.push(f64::from(luma));
                }
                if (4.0..=92.0).contains(&luma) && chroma <= 48.0 {
                    cast_a.push(f64::from(ca));
                    cast_b.push(f64::from(cb));
                }
            }
            if (4.0..=92.0).contains(&luma) && chroma <= 45.0 {
                frame_a.push(f64::from(ca));
                frame_b.push(f64::from(cb));
            }
        }
    }

    let bg_l50 = if border_l.len() >= 32 {
        median_of(&border_l)
    } else {
        median_of(&border_all_l)
    };
    if cast_a.len() >= 32 {
        (bg_l50, median_of(&cast_a), median_of(&cast_b))
    } else if frame_a.len() >= 16 {
        (bg_l50, median_of(&frame_a), median_of(&frame_b))
    } else {
        (bg_l50, 0.0, 0.0)
    }
}

pub(crate) fn estimate_skin_mask_lab(lab: &[[f32; 3]], w: usize, h: usize) -> Vec<f32> {
    let (bg_l50, amb_a, amb_b) = estimate_ambient_cast(lab, w, h);
    let dark_factor = ((48.0 - bg_l50) / 22.0).clamp(0.0, 1.0);
    let cool_factor =
        ((60.0 - bg_l50) / 14.0).clamp(0.0, 1.0) * ((-amb_b - 3.5) / 12.0).clamp(0.0, 1.0);
    let dim_cool = dark_factor.max(cool_factor);

    let shift_a = (0.55 * dim_cool * amb_a.min(0.0)).max(-12.0) as f32;
    let shift_b = (0.72 * dim_cool * amb_b.min(0.0)).max(-18.0) as f32;
    let luma_cut = (24.0 - 8.0 * dim_cool) as f32;

    lab.iter()
        .map(|&[l, a, b]| {
            let det_a = a - shift_a;
            let det_b = b - shift_b;
            let det_c = det_a.hypot(det_b);
            let det_h = det_b.atan2(det_a).to_degrees().rem_euclid(360.0);

            let warm_hue =
                smoothstep((det_h - 4.0) / 10.0) * (1.0 - smoothstep((det_h - 78.0) / 14.0));
            let chroma_gate =
                smoothstep((det_c - 2.5) / 5.0) * (1.0 - smoothstep((det_c - 48.0) / 12.0));
            let a_gate = smoothstep((det_a - 0.5) / 2.2);
            let warm_skin = warm_hue * chroma_gate * a_gate;

            let highlight_allow = smoothstep((l - 82.0) / 6.0)
                * (1.0 - smoothstep((-det_b - 0.8) / 2.0))
                * smoothstep(f32::midpoint(det_a, 0.5))
                * 0.85;
            let gate = warm_skin.max(highlight_allow);
            let luma_floor = smoothstep((l - luma_cut) / 12.0);
            let no_green = 1.0 - smoothstep((-det_a - 0.5) / 2.0);
            let no_cool_blue =
                1.0 - smoothstep((-det_b - 1.5) / 2.0) * (1.0 - smoothstep((det_a - 4.0) / 3.0));
            (gate * luma_floor * no_green * no_cool_blue).clamp(0.0, 1.0)
        })
        .collect()
}

pub(crate) fn estimate_halation_score(
    lab: &[[f32; 3]],
    skin_mask: &[f32],
    width: usize,
    height: usize,
) -> f64 {
    let sun_core: Vec<f32> = lab
        .iter()
        .map(|&[luma, _, _]| smoothstep((luma - 90.0) / 5.0))
        .collect();
    let core_frac =
        sun_core.iter().map(|&v| f64::from(v)).sum::<f64>() / sun_core.len().max(1) as f64;
    if core_frac < 0.004 {
        return 0.0;
    }
    let radius = (width.min(height) / 45).max(2);
    let halo = box_blur_2d(&sun_core, width, height, radius);
    let mut ring_warmth = Vec::new();
    for idx in 0..lab.len() {
        let [luma, ca, cb] = lab[idx];
        if halo[idx] > 0.08 && sun_core[idx] < 0.25 && luma > 30.0 && skin_mask[idx] < 0.35 {
            ring_warmth.push(0.7 * f64::from(ca) + 0.5 * f64::from(cb));
        }
    }
    if ring_warmth.len() < 24 {
        return round4((0.25 + core_frac * 0.8).min(0.65));
    }
    let warmth = median_of(&ring_warmth);
    round4(((warmth - 1.0) / 18.0 + core_frac * 0.35).clamp(0.0, 0.65))
}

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

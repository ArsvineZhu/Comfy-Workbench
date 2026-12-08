use std::path::Path;

use chrono::Utc;
use image::imageops::FilterType;
use serde::{Deserialize, Serialize};
use workbench_contracts::ColorCalibrationProfile;
use workbench_platform::files::atomic_write_json;

use crate::error::TrainingError;

const LAB_EPS: f64 = 216.0 / 24389.0;
const LAB_KAPPA: f64 = 24389.0 / 27.0;
const LAB_DELTA: f64 = 6.0 / 29.0;
const WHITE_D65: [f64; 3] = [0.950_470_0, 1.000_000_1, 1.088_830_0];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageLabStats {
    pub l_mean: f64,
    pub a_mean: f64,
    pub b_mean: f64,
    pub l_std: f64,
    pub a_std: f64,
    pub b_std: f64,
    pub skin_coverage: f64,
    pub pixel_count: usize,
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
pub fn srgb_u8_to_lab(red: u8, green: u8, blue: u8) -> [f64; 3] {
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
    [116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)]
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
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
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
            let mid = 0.5 * (lo + hi);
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

fn is_warm_skin_lab(l: f64, a: f64, b: f64) -> bool {
    if l < 24.0 || a < 0.5 || b < -1.5 {
        return false;
    }
    let chroma = a.hypot(b);
    if !(2.5..=52.0).contains(&chroma) {
        return false;
    }
    let hue = b.atan2(a).to_degrees().rem_euclid(360.0);
    (4.0..=82.0).contains(&hue)
}

#[allow(clippy::cast_precision_loss)]
pub fn extract_image_lab_stats(path: &Path, max_side: u32) -> Result<ImageLabStats, TrainingError> {
    let opened = crate::audit_image::open_image_from_path(path)?;
    let resized = if opened.width().max(opened.height()) > max_side && max_side > 0 {
        opened.resize(max_side, max_side, FilterType::Triangle)
    } else {
        opened
    };
    let rgb = resized.to_rgb8();
    let total = (rgb.width() as usize).saturating_mul(rgb.height() as usize);
    if total == 0 {
        return Err(TrainingError::InvalidInput("empty image".to_owned()));
    }

    let mut skin_samples = Vec::new();
    let mut all_samples = Vec::with_capacity(total);
    for px in rgb.pixels() {
        let lab = srgb_u8_to_lab(px[0], px[1], px[2]);
        all_samples.push(lab);
        if is_warm_skin_lab(lab[0], lab[1], lab[2]) {
            skin_samples.push(lab);
        }
    }

    let skin_coverage = skin_samples.len() as f64 / total as f64;
    let active = if skin_samples.len() >= 32 {
        &skin_samples
    } else {
        &all_samples
    };
    let n = active.len() as f64;
    let l_mean = active.iter().map(|p| p[0]).sum::<f64>() / n;
    let a_mean = active.iter().map(|p| p[1]).sum::<f64>() / n;
    let b_mean = active.iter().map(|p| p[2]).sum::<f64>() / n;

    let l_std = (active.iter().map(|p| (p[0] - l_mean).powi(2)).sum::<f64>() / n).sqrt();
    let a_std = (active.iter().map(|p| (p[1] - a_mean).powi(2)).sum::<f64>() / n).sqrt();
    let b_std = (active.iter().map(|p| (p[2] - b_mean).powi(2)).sum::<f64>() / n).sqrt();

    Ok(ImageLabStats {
        l_mean,
        a_mean,
        b_mean,
        l_std,
        a_std,
        b_std,
        skin_coverage,
        pixel_count: active.len(),
    })
}

fn median(mut values: Vec<f64>) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(f64::total_cmp);
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        values[mid]
    } else {
        0.5 * (values[mid - 1] + values[mid])
    }
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// Compute a CIELAB color calibration profile v1 from target corpus images (and optional source baseline images).
pub fn compute_color_calibration_profile(
    profile_name: &str,
    target_paths: &[&Path],
    source_baseline_paths: Option<&[&Path]>,
) -> Result<ColorCalibrationProfile, TrainingError> {
    let clean_name = sanitize_profile_name(profile_name)?;
    if target_paths.is_empty() {
        return Err(TrainingError::InvalidInput(
            "at least one target image is required for CIELAB calibration".to_owned(),
        ));
    }

    let mut target_stats = Vec::with_capacity(target_paths.len());
    for path in target_paths {
        target_stats.push(extract_image_lab_stats(path, 384)?);
    }

    let target_mean = [
        median(target_stats.iter().map(|s| s.l_mean).collect()),
        median(target_stats.iter().map(|s| s.a_mean).collect()),
        median(target_stats.iter().map(|s| s.b_mean).collect()),
    ];
    let target_std = [
        median(target_stats.iter().map(|s| s.l_std).collect()).max(1e-3),
        median(target_stats.iter().map(|s| s.a_std).collect()).max(1e-3),
        median(target_stats.iter().map(|s| s.b_std).collect()).max(1e-3),
    ];

    // Neutral anime skin baseline in CIELAB D65 when no explicit source reference images are provided.
    let (source_mean, source_std) = if let Some(src_paths) = source_baseline_paths
        && !src_paths.is_empty()
    {
        let mut src_stats = Vec::with_capacity(src_paths.len());
        for path in src_paths {
            src_stats.push(extract_image_lab_stats(path, 384)?);
        }
        (
            [
                median(src_stats.iter().map(|s| s.l_mean).collect()),
                median(src_stats.iter().map(|s| s.a_mean).collect()),
                median(src_stats.iter().map(|s| s.b_mean).collect()),
            ],
            [
                median(src_stats.iter().map(|s| s.l_std).collect()).max(1e-3),
                median(src_stats.iter().map(|s| s.a_std).collect()).max(1e-3),
                median(src_stats.iter().map(|s| s.b_std).collect()).max(1e-3),
            ],
        )
    } else {
        ([74.0, 12.0, 14.0], [10.0, 4.0, 5.0])
    };

    Ok(ColorCalibrationProfile {
        schema_version: 1,
        name: clean_name,
        sample_count: u32::try_from(target_stats.len()).unwrap_or(u32::MAX),
        target_l_mean: round3(target_mean[0]),
        target_a_mean: round3(target_mean[1]),
        target_b_mean: round3(target_mean[2]),
        target_l_std: round3(target_std[0]),
        target_a_std: round3(target_std[1]),
        target_b_std: round3(target_std[2]),
        source_l_mean: round3(source_mean[0]),
        source_a_mean: round3(source_mean[1]),
        source_b_mean: round3(source_mean[2]),
        source_l_std: round3(source_std[0]),
        source_a_std: round3(source_std[1]),
        source_b_std: round3(source_std[2]),
        l_shift: round3(target_mean[0] - source_mean[0]),
        a_shift: round3(target_mean[1] - source_mean[1]),
        b_shift: round3(target_mean[2] - source_mean[2]),
        l_scale: round3((target_std[0] / source_std[0]).clamp(0.5, 2.0)),
        a_scale: round3((target_std[1] / source_std[1]).clamp(0.5, 2.0)),
        b_scale: round3((target_std[2] / source_std[2]).clamp(0.5, 2.0)),
        created_at: Utc::now(),
    })
}

/// Export a calibration profile purely as an output JSON artifact (never mutates external ComfyUI directories).
pub fn export_calibration_profile_json(
    profile: &ColorCalibrationProfile,
    dest_path: &Path,
) -> Result<(), TrainingError> {
    atomic_write_json(dest_path, profile)?;
    Ok(())
}

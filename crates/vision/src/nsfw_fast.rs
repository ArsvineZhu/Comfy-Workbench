use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageReader};
use workbench_assets::AssetService;
use workbench_contracts::AssetNsfwVerdict;
use workbench_dictionary::{is_nsfw_tag, normalize_space_tag};
use workbench_platform::files::validate_sha256;
use workbench_platform::store::StudioStore;

use crate::VisionError;
use crate::nsfw_eval::{EXPLICIT_PREFIXES, EXPLICIT_SET, EvaluatedNsfw, evaluate_tags_nsfw};
pub use crate::nsfw_png::extract_png_prompt_text;
use crate::store_ops::{load_asset_tags, load_nsfw_verdict};

const FAST_SIDE: usize = 96;

fn strip_angle_tag_syntax(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut depth = 0_usize;
    for ch in input.chars() {
        if ch == '<' {
            depth += 1;
            out.push(' ');
        } else if ch == '>' && depth > 0 {
            depth -= 1;
        } else if depth == 0 {
            out.push(ch);
        }
    }
    out
}

fn unwrap_weighted_token(raw: &str) -> String {
    let mut tok = raw.trim().to_owned();
    loop {
        if !(tok.starts_with('(') && tok.ends_with(')')) {
            break;
        }
        let inner = &tok[1..tok.len() - 1];
        let Some((lhs, rhs)) = inner.rsplit_once(':') else {
            break;
        };
        let weight_ok = !rhs.trim().is_empty() && rhs.trim().parse::<f64>().is_ok();
        if !weight_ok {
            break;
        }
        tok = lhs.trim().to_owned();
    }
    tok.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | ' '))
        .to_owned()
}

/// Check prompt keywords for explicit/questionable cues when image metadata is available.
#[must_use]
pub fn evaluate_prompt_text_nsfw(prompt_text: &str) -> Option<EvaluatedNsfw> {
    let cleaned = strip_angle_tag_syntax(prompt_text);
    if cleaned.trim().is_empty() {
        return None;
    }
    let mut has_questionable = false;
    for raw_part in cleaned.split([',', ';', '\n', '|']) {
        let tok = unwrap_weighted_token(raw_part);
        if tok.is_empty() || tok.eq_ignore_ascii_case("BREAK") {
            continue;
        }
        let norm = normalize_space_tag(&tok);
        if norm.is_empty() {
            continue;
        }
        if EXPLICIT_SET.contains(norm.as_str())
            || EXPLICIT_PREFIXES.iter().any(|pfx| norm.starts_with(pfx))
        {
            return Some(EvaluatedNsfw {
                is_nsfw: true,
                level: "explicit",
                score: 0.92,
                source: "prompt_meta",
            });
        }
        if is_nsfw_tag(&norm, "") {
            has_questionable = true;
        }
    }
    if has_questionable {
        return Some(EvaluatedNsfw {
            is_nsfw: false,
            level: "questionable",
            score: 0.52,
            source: "prompt_meta",
        });
    }
    None
}

struct FastVisualBuffers {
    luma: Vec<f32>,
    skin: Vec<bool>,
    skin_ratio: f64,
}

fn extract_fast_visual_buffers(raw: &[u8]) -> FastVisualBuffers {
    let total = FAST_SIDE * FAST_SIDE;
    let mut luma = vec![0.0_f32; total];
    let mut skin = vec![false; total];
    let mut skin_count = 0_usize;

    for idx in 0..total {
        let base = idx * 3;
        let r = f32::from(raw[base]);
        let g = f32::from(raw[base + 1]);
        let b = f32::from(raw[base + 2]);
        let max_c = r.max(g).max(b);
        let min_c = r.min(g).min(b);
        let l = 0.299 * r + 0.587 * g + 0.114 * b;
        luma[idx] = l;
        let is_skin = r > 88.0
            && (72.0..=248.0).contains(&l)
            && (max_c - min_c) >= 9.0
            && (r - g) >= -4.0
            && (r - b) >= 10.0
            && g > b * 0.72;
        if is_skin {
            skin[idx] = true;
            skin_count += 1;
        }
    }

    FastVisualBuffers {
        luma,
        skin,
        skin_ratio: skin_count as f64 / total as f64,
    }
}

fn score_fast_visual_regions(buf: &FastVisualBuffers) -> EvaluatedNsfw {
    let grad_at = |y: usize, x: usize| -> f32 {
        let cur = buf.luma[y * FAST_SIDE + x];
        let dx = if x > 0 {
            (cur - buf.luma[y * FAST_SIDE + (x - 1)]).abs()
        } else {
            0.0
        };
        let dy = if y > 0 {
            (cur - buf.luma[(y - 1) * FAST_SIDE + x]).abs()
        } else {
            0.0
        };
        dx + dy
    };

    let mut torso_skin = 0_usize;
    let mut smooth_torso = 0_usize;
    let torso_pixels = f64::from((86_u32 - 30) * (80 - 16));
    for y in 30..86 {
        for x in 16..80 {
            let idx = y * FAST_SIDE + x;
            if buf.skin[idx] {
                torso_skin += 1;
                if grad_at(y, x) < 22.0 {
                    smooth_torso += 1;
                }
            }
        }
    }
    let torso_ratio = torso_skin as f64 / torso_pixels;
    let smooth_torso_ratio = smooth_torso as f64 / torso_pixels;

    let mut face_skin = 0_usize;
    let mut face_edges = 0_usize;
    let face_pixels = f64::from((36_u32 - 6) * (74 - 22));
    for y in 6..36 {
        for x in 22..74 {
            let idx = y * FAST_SIDE + x;
            if buf.skin[idx] {
                face_skin += 1;
            }
            if grad_at(y, x) > 26.0 {
                face_edges += 1;
            }
        }
    }
    let face_ratio = face_skin as f64 / face_pixels;
    let face_detail = face_edges as f64 / face_pixels;

    let portrait_damp = if face_ratio > 0.24 && face_detail > 0.12 && torso_ratio < 0.28 {
        0.16
    } else {
        0.0
    };
    let raw_score =
        0.45 * buf.skin_ratio + 0.65 * torso_ratio + 0.55 * smooth_torso_ratio - portrait_damp;
    let score = round4(raw_score.clamp(0.0, 0.99));
    if score >= 0.62 && torso_ratio >= 0.34 {
        EvaluatedNsfw {
            is_nsfw: true,
            level: "explicit",
            score,
            source: "fast_visual",
        }
    } else if score >= 0.42 {
        EvaluatedNsfw {
            is_nsfw: false,
            level: "questionable",
            score,
            source: "fast_visual",
        }
    } else {
        EvaluatedNsfw {
            is_nsfw: false,
            level: "safe",
            score,
            source: "fast_visual",
        }
    }
}

/// Sub-2ms native Rust 96x96 anime skin/torso exposure estimator for uncached thumbnails.
#[must_use]
pub fn evaluate_image_fast_visual(path: &Path) -> Option<EvaluatedNsfw> {
    let reader = ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    let mut decoder = reader.into_decoder().ok()?;
    let orientation = decoder.orientation().ok();
    let mut img = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(ori) = orientation {
        img.apply_orientation(ori);
    }
    let resized = img
        .resize_exact(FAST_SIDE as u32, FAST_SIDE as u32, FilterType::Triangle)
        .to_rgb8();
    let raw = resized.as_raw();
    if raw.len() < FAST_SIDE * FAST_SIDE * 3 {
        return None;
    }
    let buf = extract_fast_visual_buffers(raw);
    if buf.skin_ratio < 0.18 {
        return Some(EvaluatedNsfw {
            is_nsfw: false,
            level: "safe",
            score: round4(buf.skin_ratio * 0.8),
            source: "fast_visual",
        });
    }
    Some(score_fast_visual_regions(&buf))
}

/// Evaluate an uncached image file via PNG prompt metadata first, falling back to 96x96 fast visual.
#[must_use]
pub fn evaluate_fast_file_nsfw(path: &Path) -> Option<EvaluatedNsfw> {
    if let Some(prompt_text) = extract_png_prompt_text(path)
        && let Some(verdict) = evaluate_prompt_text_nsfw(&prompt_text)
        && verdict.is_nsfw
    {
        return Some(verdict);
    }
    evaluate_image_fast_visual(path)
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

/// Resolve a persisted `media_nsfw_cache` verdict or derive one from SQLite `asset_tags`.
/// When `include_fast_visual` is false, heuristic `"fast_visual"` cache hits are ignored
/// so deep PixAI scans can upgrade them cleanly.
pub(crate) fn resolve_stored_or_tag_nsfw(
    store: &StudioStore,
    assets: &AssetService,
    sha256: &str,
    include_fast_visual: bool,
) -> Result<Option<AssetNsfwVerdict>, VisionError> {
    let valid_sha = validate_sha256(sha256)?;
    if let Some(verdict) = load_nsfw_verdict(store, valid_sha)?
        && (include_fast_visual || verdict.source != "fast_visual")
    {
        return Ok(Some(verdict));
    }
    let existing_tags = load_asset_tags(store, valid_sha)?;
    if existing_tags.is_empty() {
        return Ok(None);
    }
    let flat: Vec<(String, String, f64)> = existing_tags
        .into_iter()
        .map(|t| (t.category, t.tag, t.score))
        .collect();
    if let Some(eval) = evaluate_tags_nsfw(&flat) {
        let verdict = assets.set_nsfw_verdict(
            valid_sha,
            eval.is_nsfw,
            eval.level,
            eval.score,
            eval.source,
        )?;
        return Ok(Some(verdict));
    }
    Ok(None)
}

/// Evaluate a batch of SHA-256 assets in native Rust (cached/tags -> PNG prompt metadata -> 96x96 fast visual)
/// and persist new verdicts in `media_nsfw_cache`.
pub(crate) fn evaluate_fast_nsfw_batch(
    store: &StudioStore,
    assets: &AssetService,
    shas: &[String],
) -> Result<BTreeMap<String, Option<AssetNsfwVerdict>>, VisionError> {
    let mut results = BTreeMap::new();
    let mut uncached: Vec<(String, PathBuf)> = Vec::new();

    for raw in shas {
        let Ok(valid) = validate_sha256(raw.trim()) else {
            continue;
        };
        if let Some(cached) = resolve_stored_or_tag_nsfw(store, assets, valid, true)? {
            results.insert(valid.to_owned(), Some(cached));
            continue;
        }
        let disk = assets.blob_disk_path(valid)?;
        if disk.is_file() {
            uncached.push((valid.to_owned(), disk));
        } else {
            results.insert(valid.to_owned(), None);
        }
    }

    if uncached.is_empty() {
        return Ok(results);
    }

    let worker_count = std::thread::available_parallelism()
        .map_or(4, std::num::NonZeroUsize::get)
        .clamp(1, 8)
        .min(uncached.len());
    let next_idx = AtomicUsize::new(0);
    let computed: Vec<Option<EvaluatedNsfw>> = std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(worker_count);
        let uncached_ref = &uncached;
        let idx_ref = &next_idx;
        for _ in 0..worker_count {
            handles.push(scope.spawn(move || {
                let mut local = Vec::new();
                loop {
                    let i = idx_ref.fetch_add(1, Ordering::Relaxed);
                    if i >= uncached_ref.len() {
                        break;
                    }
                    let eval = evaluate_fast_file_nsfw(&uncached_ref[i].1);
                    local.push((i, eval));
                }
                local
            }));
        }
        let mut merged = vec![None; uncached.len()];
        for handle in handles {
            if let Ok(local) = handle.join() {
                for (i, eval) in local {
                    merged[i] = eval;
                }
            }
        }
        merged
    });

    for ((sha, _), eval_opt) in uncached.into_iter().zip(computed) {
        if let Some(eval) = eval_opt {
            if eval.source == "fast_visual"
                && let Some(existing) = load_nsfw_verdict(store, &sha)?
                && existing.source != "fast_visual"
            {
                results.insert(sha, Some(existing));
                continue;
            }
            let verdict =
                assets.set_nsfw_verdict(&sha, eval.is_nsfw, eval.level, eval.score, eval.source)?;
            results.insert(sha, Some(verdict));
        } else {
            results.insert(sha, None);
        }
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use std::error::Error;
    use std::io::Write;

    use flate2::Compression;
    use flate2::write::ZlibEncoder;
    use image::{ImageBuffer, Rgb};
    use tempfile::TempDir;

    use super::{evaluate_fast_file_nsfw, evaluate_image_fast_visual, evaluate_prompt_text_nsfw};

    #[test]
    fn prompt_text_detects_explicit_and_ignores_loras() -> Result<(), Box<dyn Error>> {
        let safe = evaluate_prompt_text_nsfw("<lora:style_v1:0.8>, 1girl, blue_sky, smile");
        assert!(safe.is_none());

        let v = evaluate_prompt_text_nsfw("<lora:foo:1.0>, 1girl, (nude:1.2), silver hair")
            .ok_or("expected explicit prompt verdict")?;
        assert!(v.is_nsfw);
        assert_eq!(v.level, "explicit");
        assert_eq!(v.source, "prompt_meta");
        Ok(())
    }

    #[test]
    fn fast_visual_distinguishes_blue_landscape_from_skin_exposure() -> Result<(), Box<dyn Error>> {
        let tmp = TempDir::new()?;
        let blue_path = tmp.path().join("blue.png");
        let blue_img = ImageBuffer::from_pixel(128, 128, Rgb([40_u8, 120_u8, 220_u8]));
        blue_img.save(&blue_path)?;
        let blue_v = evaluate_image_fast_visual(&blue_path).ok_or("blue eval failed")?;
        assert!(!blue_v.is_nsfw);
        assert_eq!(blue_v.level, "safe");
        assert_eq!(blue_v.source, "fast_visual");

        let skin_path = tmp.path().join("skin.png");
        let skin_img = ImageBuffer::from_pixel(128, 128, Rgb([238_u8, 196_u8, 174_u8]));
        skin_img.save(&skin_path)?;
        let skin_v = evaluate_image_fast_visual(&skin_path).ok_or("skin eval failed")?;
        assert!(skin_v.is_nsfw);
        assert_eq!(skin_v.level, "explicit");
        assert_eq!(skin_v.source, "fast_visual");
        Ok(())
    }

    #[test]
    fn png_ztxt_prompt_metadata_short_circuits_before_visual() -> Result<(), Box<dyn Error>> {
        let tmp = TempDir::new()?;
        let png_path = tmp.path().join("meta.png");
        let img = ImageBuffer::from_pixel(64, 64, Rgb([30_u8, 90_u8, 200_u8]));
        img.save(&png_path)?;

        let raw = std::fs::read(&png_path)?;
        let iend_offset = raw.len() - 12;
        let prompt_json = serde_json::json!({
            "1": {
                "class_type": "PromptIDE",
                "inputs": {
                    "positive": "1girl, completely nude",
                    "negative": "lowres"
                }
            }
        })
        .to_string();

        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(prompt_json.as_bytes())?;
        let compressed = encoder.finish()?;

        let mut payload = Vec::new();
        payload.extend_from_slice(b"prompt\0\0");
        payload.extend_from_slice(&compressed);

        let mut out = Vec::new();
        out.extend_from_slice(&raw[..iend_offset]);
        out.extend_from_slice(&u32::try_from(payload.len())?.to_be_bytes());
        out.extend_from_slice(b"zTXt");
        out.extend_from_slice(&payload);
        out.extend_from_slice(&[0_u8; 4]);
        out.extend_from_slice(&raw[iend_offset..]);
        std::fs::write(&png_path, &out)?;

        let verdict = evaluate_fast_file_nsfw(&png_path).ok_or("fast file eval failed")?;
        assert!(verdict.is_nsfw);
        assert_eq!(verdict.source, "prompt_meta");
        Ok(())
    }
}

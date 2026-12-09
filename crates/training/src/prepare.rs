use std::collections::BTreeSet;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use flate2::Compression;
use flate2::write::GzEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, Rgb, RgbImage, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use workbench_contracts::WatermarkRegionRect;
use workbench_platform::files::{atomic_write_json, atomic_write_text};

use crate::audit::{AuditConfig, AuditInputItem, build_effective_caption_tags};
use crate::error::TrainingError;
use crate::quick_tags::{QuickTagGroup, build_effective_blacklist};

pub fn validate_mask_rect(rect: &WatermarkRegionRect) -> Result<(), TrainingError> {
    if !(rect.x.is_finite() && rect.y.is_finite() && rect.w.is_finite() && rect.h.is_finite()) {
        return Err(TrainingError::InvalidInput(
            "mask rect coordinates must be finite".to_owned(),
        ));
    }
    if rect.x < 0.0 || rect.y < 0.0 || rect.w <= 0.0 || rect.h <= 0.0 {
        return Err(TrainingError::InvalidInput(
            "mask rect must have x>=0, y>=0, w>0, h>0".to_owned(),
        ));
    }
    if rect.x > 1.0 || rect.y > 1.0 || rect.w > 1.0 || rect.h > 1.0 {
        return Err(TrainingError::InvalidInput(
            "mask rect coordinates must be normalized in [0, 1]".to_owned(),
        ));
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PrepareItemInput {
    pub audit: AuditInputItem,
    pub stem_hint: String,
    pub mask_rects: Vec<WatermarkRegionRect>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedManifestItem {
    pub dataset_stem: String,
    pub group_folder: String,
    pub sha256: String,
    pub width: u32,
    pub height: u32,
    pub tag_count: usize,
    pub mask_count: usize,
    pub mask_rects: Vec<WatermarkRegionRect>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareManifest {
    pub project: String,
    pub has_alpha_masks: bool,
    pub masked_count: usize,
    pub items: Vec<PreparedManifestItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareSummary {
    pub prepared_count: usize,
    pub skipped_excluded: usize,
    pub skipped_corrupt: usize,
    pub downscaled_count: usize,
    pub masked_count: usize,
    pub has_alpha_masks: bool,
    pub dataset_dir: PathBuf,
    pub manifest_path: PathBuf,
}

impl PrepareSummary {
    #[must_use]
    pub fn to_contract(
        &self,
        expose_paths: bool,
    ) -> workbench_contracts::PrepareLoraProjectSummary {
        workbench_contracts::PrepareLoraProjectSummary {
            prepared_count: self.prepared_count,
            skipped_excluded: self.skipped_excluded,
            skipped_corrupt: self.skipped_corrupt,
            downscaled_count: self.downscaled_count,
            masked_count: self.masked_count,
            has_alpha_masks: self.has_alpha_masks,
            dataset_dir: if expose_paths {
                self.dataset_dir.to_string_lossy().into_owned()
            } else {
                String::new()
            },
            manifest_path: if expose_paths {
                self.manifest_path.to_string_lossy().into_owned()
            } else {
                String::new()
            },
        }
    }
}

fn safe_stem(hint: &str) -> String {
    let mut out = String::with_capacity(hint.len().min(48));
    let mut prev_under = false;
    for ch in hint.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
            prev_under = false;
        } else if !prev_under {
            out.push('_');
            prev_under = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches(|c: char| matches!(c, '.' | '_' | '-'));
    if trimmed.is_empty() {
        "image".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Flatten any alpha channel onto pure white RGB (`#FFFFFF`) before optional watermark-mask baking.
#[must_use]
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn to_rgb_clean(img: &DynamicImage) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();
    let mut out = RgbImage::new(width, height);
    for (px_x, px_y, px) in rgba.enumerate_pixels() {
        let alpha = f32::from(px[3]) / 255.0;
        let inv = 1.0 - alpha;
        let red = (f32::from(px[0]) * alpha + 255.0 * inv)
            .round()
            .clamp(0.0, 255.0) as u8;
        let green = (f32::from(px[1]) * alpha + 255.0 * inv)
            .round()
            .clamp(0.0, 255.0) as u8;
        let blue = (f32::from(px[2]) * alpha + 255.0 * inv)
            .round()
            .clamp(0.0, 255.0) as u8;
        out.put_pixel(px_x, px_y, Rgb([red, green, blue]));
    }
    out
}

/// Bake normalized watermark/exclusion rectangles into RGBA alpha=0 (ignored) while keeping alpha=255 elsewhere.
#[must_use]
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss
)]
pub fn apply_watermark_alpha_mask(rgb: &RgbImage, rects: &[WatermarkRegionRect]) -> RgbaImage {
    let (w, h) = rgb.dimensions();
    let mut rgba = RgbaImage::from_fn(w, h, |x, y| {
        let p = rgb.get_pixel(x, y);
        Rgba([p[0], p[1], p[2], 255])
    });
    if rects.is_empty() || w == 0 || h == 0 {
        return rgba;
    }
    let wf = f64::from(w);
    let hf = f64::from(h);
    for rect in rects {
        let x0 = ((rect.x * wf).floor().max(0.0) as u32).min(w - 1);
        let y0 = ((rect.y * hf).floor().max(0.0) as u32).min(h - 1);
        let x1 = (((rect.x + rect.w) * wf).ceil().max(0.0) as u32).clamp(x0 + 1, w);
        let y1 = (((rect.y + rect.h) * hf).ceil().max(0.0) as u32).clamp(y0 + 1, h);
        for y in y0..y1 {
            for x in x0..x1 {
                rgba.get_pixel_mut(x, y)[3] = 0;
            }
        }
    }
    rgba
}

fn clear_stale_files(dir: &Path) -> Result<(), TrainingError> {
    fs::create_dir_all(dir)?;
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_file() {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss
)]
fn maybe_downscale(rgb: RgbImage, max_long_side: u32) -> (RgbImage, bool) {
    let (w, h) = rgb.dimensions();
    let long = w.max(h);
    if long <= max_long_side || max_long_side == 0 {
        return (rgb, false);
    }
    let scale = f64::from(max_long_side) / f64::from(long);
    let nw = ((f64::from(w) * scale).round() as u32).max(1);
    let nh = ((f64::from(h) * scale).round() as u32).max(1);
    let resized = DynamicImage::ImageRgb8(rgb)
        .resize_exact(nw, nh, FilterType::Lanczos3)
        .to_rgb8();
    (resized, true)
}

/// Export deterministic SDXL training dataset (`.png`, `.txt`, `manifest.json`) as a pure build artifact.
pub fn prepare_dataset_artifacts(
    items: &[PrepareItemInput],
    cfg: &AuditConfig,
    subset_dir: &Path,
    manifest_path: &Path,
    allow_untagged: bool,
) -> Result<PrepareSummary, TrainingError> {
    let blacklist: BTreeSet<String> =
        build_effective_blacklist(&cfg.extra_blacklist, &cfg.keep_tags);
    let active_items: Vec<&PrepareItemInput> = items.iter().filter(|i| !i.audit.excluded).collect();
    let skipped_excluded = items.len().saturating_sub(active_items.len());

    if !allow_untagged {
        let untagged = active_items
            .iter()
            .filter(|i| {
                i.audit.caption_override.is_none()
                    && i.audit.raw_general_tags.is_empty()
                    && i.audit.user_added_tags.is_empty()
            })
            .count();
        if untagged > 0 {
            return Err(TrainingError::InvalidInput(format!(
                "{untagged} active images have no tags yet; run tagging first or pass allow_untagged=true"
            )));
        }
    }

    clear_stale_files(subset_dir)?;
    let has_alpha_masks = active_items.iter().any(|i| !i.mask_rects.is_empty());

    let mut manifest_items = Vec::with_capacity(active_items.len());
    let mut skipped_corrupt = 0_usize;
    let mut downscaled_count = 0_usize;
    let mut masked_count = 0_usize;
    let mut seq = 0_usize;

    for item in active_items {
        let Ok(opened) = crate::audit_image::open_image_from_path(&item.audit.disk_path) else {
            skipped_corrupt += 1;
            continue;
        };
        seq += 1;
        let out_base = format!("{seq:04}_{}", safe_stem(&item.stem_hint));
        let out_img = subset_dir.join(format!("{out_base}.png"));
        let out_txt = subset_dir.join(format!("{out_base}.txt"));

        let clean_rgb = to_rgb_clean(&opened);
        let (rgb, did_downscale) = maybe_downscale(clean_rgb, cfg.max_long_side);
        if did_downscale {
            downscaled_count += 1;
        }
        let (w, h) = rgb.dimensions();

        if has_alpha_masks {
            let rgba = apply_watermark_alpha_mask(&rgb, &item.mask_rects);
            rgba.save_with_format(&out_img, ImageFormat::Png)?;
            if !item.mask_rects.is_empty() {
                masked_count += 1;
            }
        } else {
            rgb.save_with_format(&out_img, ImageFormat::Png)?;
        }

        let tags = build_effective_caption_tags(&item.audit, cfg, &blacklist);
        let caption_text = if tags.is_empty() {
            String::new()
        } else {
            format!("{}\n", tags.join(", "))
        };
        atomic_write_text(&out_txt, &caption_text)?;

        manifest_items.push(PreparedManifestItem {
            dataset_stem: out_base,
            group_folder: item.audit.group_folder.clone(),
            sha256: item.audit.sha256.clone(),
            width: w,
            height: h,
            tag_count: tags.len(),
            mask_count: item.mask_rects.len(),
            mask_rects: item.mask_rects.clone(),
        });
    }

    let manifest = PrepareManifest {
        project: cfg.project_name.clone(),
        has_alpha_masks,
        masked_count,
        items: manifest_items,
    };
    atomic_write_json(manifest_path, &manifest)?;

    Ok(PrepareSummary {
        prepared_count: seq,
        skipped_excluded,
        skipped_corrupt,
        downscaled_count,
        masked_count,
        has_alpha_masks,
        dataset_dir: subset_dir.to_path_buf(),
        manifest_path: manifest_path.to_path_buf(),
    })
}

/// Archive a prepared dataset directory (and optional extra files like `project.toml`) into a `.tar.gz` bundle.
pub fn build_dataset_tar_gz(
    subset_dir: &Path,
    extra_files: &[(&str, &Path)],
    archive_path: &Path,
) -> Result<u64, TrainingError> {
    if let Some(parent) = archive_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = File::create(archive_path)?;
    let encoder = GzEncoder::new(file, Compression::default());
    let mut tar = tar::Builder::new(encoder);

    let mut entries: Vec<PathBuf> = fs::read_dir(subset_dir)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    entries.sort();

    for path in entries {
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            let archive_name = format!("02_dataset/1_subject/{name}");
            tar.append_path_with_name(&path, &archive_name)?;
        }
    }
    for (archive_name, src_path) in extra_files {
        if src_path.is_file() {
            tar.append_path_with_name(src_path, archive_name)?;
        }
    }

    let encoder = tar.into_inner()?;
    let _file = encoder.finish()?;
    Ok(fs::metadata(archive_path)?.len())
}

/// Emit `project.toml` purely as a build artifact for remote Colab `run_train.py` consumption.
#[allow(clippy::too_many_arguments)]
pub fn export_project_toml_artifact(
    name: &str,
    preset: &str,
    base_model: &str,
    prediction_type: &str,
    trigger_word: &str,
    target_steps: u32,
    quick_tag_groups: Option<&[QuickTagGroup]>,
    dest_path: &Path,
) -> Result<(), TrainingError> {
    let mut table = toml::Table::new();
    table.insert("name".to_owned(), toml::Value::String(name.to_owned()));
    table.insert("preset".to_owned(), toml::Value::String(preset.to_owned()));
    table.insert(
        "base_model".to_owned(),
        toml::Value::String(base_model.to_owned()),
    );
    table.insert(
        "prediction_type".to_owned(),
        toml::Value::String(prediction_type.to_owned()),
    );
    table.insert(
        "trigger_word".to_owned(),
        toml::Value::String(trigger_word.to_owned()),
    );
    table.insert(
        "target_steps".to_owned(),
        toml::Value::Integer(i64::from(target_steps)),
    );
    if let Some(groups) = quick_tag_groups {
        let arr: Vec<toml::Value> = groups
            .iter()
            .map(|g| {
                let mut entry = toml::Table::new();
                entry.insert("name".to_owned(), toml::Value::String(g.name.clone()));
                entry.insert(
                    "tags".to_owned(),
                    toml::Value::Array(g.tags.iter().cloned().map(toml::Value::String).collect()),
                );
                toml::Value::Table(entry)
            })
            .collect();
        table.insert("quick_tag_groups".to_owned(), toml::Value::Array(arr));
    }
    atomic_write_text(dest_path, &toml::to_string_pretty(&table)?)?;
    Ok(())
}

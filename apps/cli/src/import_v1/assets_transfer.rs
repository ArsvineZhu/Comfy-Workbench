use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use walkdir::WalkDir;
use workbench_platform::files::{blob_path, fs_path, mask_path, safe_rel_path, validate_sha256};

use crate::error::CliError;
use crate::import_v1::ImportV1Report;

fn extract_blob_sha256(name: &str) -> Option<&str> {
    if let Ok(valid) = validate_sha256(name) {
        return Some(valid);
    }
    let (stem, ext) = name.split_once('.')?;
    let valid = validate_sha256(stem).ok()?;
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif"
    )
    .then_some(valid)
}

fn resolve_legacy_asset_source(legacy_dir: &Path, raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if Path::new(trimmed).is_relative() {
        safe_rel_path(trimmed, Some(legacy_dir))
            .ok()
            .and_then(|(_, resolved)| resolved)?
    } else {
        fs_path(Path::new(trimmed))
    };
    fs::symlink_metadata(&candidate)
        .ok()
        .is_some_and(|meta| meta.is_file())
        .then_some(candidate)
}

fn copy_if_missing(src: &Path, dest: &Path, dry_run: bool) -> Result<(), CliError> {
    if !dry_run {
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(fs_path(parent))?;
        }
        if !dest.exists() {
            fs::copy(fs_path(src), dest)?;
        }
    }
    Ok(())
}

pub(crate) fn transfer_blobs_and_masks(
    legacy_dir: &Path,
    target_dir: &Path,
    asset_sources: &[(String, String)],
    dry_run: bool,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    let mut seen_blobs = HashSet::new();
    let blobs_root = legacy_dir.join("assets").join("blobs");
    if blobs_root.is_dir() {
        for entry in WalkDir::new(&blobs_root).follow_links(false) {
            let entry = entry.map_err(|err| CliError::Io(std::io::Error::other(err)))?;
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str() else {
                continue;
            };
            let Some(valid_sha) = extract_blob_sha256(name) else {
                continue;
            };
            if !seen_blobs.insert(valid_sha.to_owned()) {
                continue;
            }
            let dest = blob_path(target_dir, valid_sha)?;
            copy_if_missing(entry.path(), &dest, dry_run)?;
            report.blobs_copied += 1;
        }
    }

    for (sha, raw_source_path) in asset_sources {
        if seen_blobs.contains(sha) {
            continue;
        }
        let Some(resolved) = resolve_legacy_asset_source(legacy_dir, raw_source_path) else {
            report.missing_asset_blobs += 1;
            continue;
        };
        let dest = blob_path(target_dir, sha)?;
        copy_if_missing(&resolved, &dest, dry_run)?;
        seen_blobs.insert(sha.clone());
        report.blobs_copied += 1;
    }
    if report.missing_asset_blobs > 0 {
        report.warnings.push(format!(
            "{} asset(s) had no image file on disk",
            report.missing_asset_blobs
        ));
    }

    let masks_root = legacy_dir.join("assets").join("masks");
    if masks_root.is_dir() {
        for entry in WalkDir::new(&masks_root).max_depth(1).follow_links(false) {
            let entry = entry.map_err(|err| CliError::Io(std::io::Error::other(err)))?;
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str() else {
                continue;
            };
            let Some(stem) = name.strip_suffix(".png") else {
                continue;
            };
            let Ok(valid_sha) = validate_sha256(stem) else {
                continue;
            };
            let dest = mask_path(target_dir, valid_sha)?;
            copy_if_missing(entry.path(), &dest, dry_run)?;
            report.masks_copied += 1;
        }
    }
    Ok(())
}

/// Carry over downloaded vision weights (`models/` -> `vision_models/`), custom tag whitelists
/// (`tags/`), and CIELAB calibration profiles (`color_profiles/`).
pub(crate) fn transfer_auxiliary_dirs(
    legacy_dir: &Path,
    target_dir: &Path,
    dry_run: bool,
    report: &mut ImportV1Report,
) -> Result<(), CliError> {
    report.vision_model_files_copied += copy_dir_tree(
        &legacy_dir.join("models"),
        &target_dir.join("vision_models"),
        dry_run,
    )?;
    for rel_dir in ["tags", "color_profiles"] {
        report.auxiliary_files_copied += copy_dir_tree(
            &legacy_dir.join(rel_dir),
            &target_dir.join(rel_dir),
            dry_run,
        )?;
    }
    Ok(())
}

fn copy_dir_tree(src_root: &Path, dst_root: &Path, dry_run: bool) -> Result<usize, CliError> {
    if !src_root.is_dir() {
        return Ok(0);
    }
    let mut copied = 0_usize;
    for entry in WalkDir::new(src_root).follow_links(false) {
        let entry = entry.map_err(|err| CliError::Io(std::io::Error::other(err)))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let is_transient = entry
            .path()
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "part" | "tmp"));
        if is_transient {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(src_root)
            .map_err(|err| CliError::Io(std::io::Error::other(err)))?;
        let dest = fs_path(dst_root.join(rel));
        copy_if_missing(entry.path(), &dest, dry_run)?;
        copied += 1;
    }
    Ok(copied)
}

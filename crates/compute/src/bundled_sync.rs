use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use walkdir::WalkDir;
use workbench_platform::config::{BundledNodeSyncSpec, Manifest};

use crate::provider::ComputeError;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BundledSyncReport {
    pub synced_nodes: BTreeMap<String, Vec<String>>,
}

/// Selects runtime files for every node declared under `[sync.bundled_nodes]` in `manifest.toml`,
/// skipping `__pycache__`, `.pyc`/`.pyo`, symlinks, and all `exclude_globs`
/// (including `prompt_ide/color_profiles/*.json`).
pub fn select_bundled_node_files(
    manifest: &Manifest,
    repo_root: &Path,
) -> Result<BTreeMap<String, Vec<(PathBuf, String)>>, ComputeError> {
    let mut selected_all = BTreeMap::new();
    for (name, spec) in &manifest.sync.bundled_nodes {
        let node_root = repo_root.join("custom_nodes").join(name);
        if !node_root.join("__init__.py").is_file() {
            return Err(ComputeError::NotFound(format!(
                "bundled node '{name}' missing __init__.py"
            )));
        }
        let files = collect_node_files(&node_root, spec);
        selected_all.insert(name.clone(), files);
    }
    Ok(selected_all)
}

/// Installs declarative bundled nodes into `target_dir` while preserving untracked excluded files
/// (such as user-generated `prompt_ide/color_profiles/*.json`) and preventing overwrites of the
/// repository's own `custom_nodes/` tree.
pub fn install_bundled_nodes(
    manifest: &Manifest,
    repo_root: &Path,
    target_dir: &Path,
) -> Result<BundledSyncReport, ComputeError> {
    let source_root = repo_root
        .join("custom_nodes")
        .canonicalize()
        .unwrap_or_else(|_| repo_root.join("custom_nodes"));
    fs::create_dir_all(target_dir)?;
    let canonical_target = target_dir
        .canonicalize()
        .unwrap_or_else(|_| target_dir.to_path_buf());
    if canonical_target.starts_with(&source_root) {
        return Err(ComputeError::InvalidInput(
            "cannot install bundled nodes inside repository custom_nodes source tree".to_owned(),
        ));
    }

    let selected = select_bundled_node_files(manifest, repo_root)?;
    let mut report = BundledSyncReport::default();

    for (name, files) in selected {
        let spec = manifest
            .sync
            .bundled_nodes
            .get(&name)
            .cloned()
            .unwrap_or_default();
        let node_target = target_dir.join(&name);
        sync_node_dir(&node_target, &files, &spec.exclude_globs)?;
        report
            .synced_nodes
            .insert(name, files.into_iter().map(|(_, rel)| rel).collect());
    }
    Ok(report)
}

fn collect_node_files(node_root: &Path, spec: &BundledNodeSyncSpec) -> Vec<(PathBuf, String)> {
    let mut candidates = BTreeSet::new();
    candidates.insert(node_root.join("__init__.py"));
    for file in &spec.files {
        candidates.insert(node_root.join(file));
    }
    for dir in &spec.dirs {
        let dir_path = node_root.join(dir);
        if !dir_path.is_dir() {
            continue;
        }
        for entry in WalkDir::new(&dir_path).into_iter().flatten() {
            if entry.file_type().is_file() && !entry.file_type().is_symlink() {
                candidates.insert(entry.into_path());
            }
        }
    }

    let mut out = Vec::new();
    for path in candidates {
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        let Ok(rel) = path.strip_prefix(node_root) else {
            continue;
        };
        if is_runtime_excluded(rel, &spec.exclude_globs) {
            continue;
        }
        let rel_posix = rel.to_string_lossy().replace('\\', "/");
        out.push((path, rel_posix));
    }
    out
}

fn sync_node_dir(
    target: &Path,
    files: &[(PathBuf, String)],
    exclude_globs: &[String],
) -> Result<(), ComputeError> {
    fs::create_dir_all(target)?;
    let mut expected = BTreeSet::new();
    for (src, rel_posix) in files {
        expected.insert(rel_posix.clone());
        let dst = target.join(rel_posix);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(src, dst)?;
    }

    // Remove stale synced files while preserving excluded files (e.g., color_profiles/*.json)
    // and __pycache__.
    let mut stale_files = Vec::new();
    for entry in WalkDir::new(target).into_iter().flatten() {
        let path = entry.path();
        if !entry.file_type().is_file() && !entry.file_type().is_symlink() {
            continue;
        }
        let Ok(rel) = path.strip_prefix(target) else {
            continue;
        };
        if is_runtime_excluded(rel, exclude_globs) {
            continue;
        }
        let rel_posix = rel.to_string_lossy().replace('\\', "/");
        if !expected.contains(&rel_posix) {
            stale_files.push(path.to_path_buf());
        }
    }
    for stale in stale_files {
        let _ = fs::remove_file(stale);
    }
    Ok(())
}

fn is_runtime_excluded(rel: &Path, exclude_globs: &[String]) -> bool {
    if rel
        .components()
        .any(|c| c.as_os_str().to_str() == Some("__pycache__"))
    {
        return true;
    }
    if matches!(
        rel.extension().and_then(|e| e.to_str()),
        Some("pyc" | "pyo")
    ) {
        return true;
    }
    let rel_posix = rel.to_string_lossy().replace('\\', "/");
    exclude_globs
        .iter()
        .any(|pattern| glob_matches(pattern, &rel_posix))
}

/// Lightweight POSIX glob matcher supporting `*`, `?`, and `**`.
pub fn glob_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    glob_match_slice(&p, &t)
}

fn glob_match_slice(pattern: &[char], text: &[char]) -> bool {
    match (pattern.first(), text.first()) {
        (None, None) => true,
        (Some('*'), _) => {
            glob_match_slice(&pattern[1..], text)
                || (!text.is_empty() && glob_match_slice(pattern, &text[1..]))
        }
        (Some('?'), Some(_)) => glob_match_slice(&pattern[1..], &text[1..]),
        (Some(a), Some(b)) if a == b => glob_match_slice(&pattern[1..], &text[1..]),
        _ => false,
    }
}

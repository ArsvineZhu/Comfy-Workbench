use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use walkdir::WalkDir;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LruEvictionReport {
    pub removed_files: usize,
    pub removed_bytes: u64,
    pub remaining_files: usize,
    pub remaining_bytes: u64,
}

#[derive(Debug)]
struct CacheEntry {
    path: PathBuf,
    size_bytes: u64,
    last_used: SystemTime,
}

/// Evict oldest files (by access time, falling back to mtime) from a cache directory
/// until both total bytes `<= max_bytes` and file count `<= max_files`.
pub fn evict_lru_cache_dir(
    dir: impl AsRef<Path>,
    max_bytes: u64,
    max_files: usize,
) -> Result<LruEvictionReport, io::Error> {
    let root = super::fs_path(dir.as_ref());
    if !root.is_dir() {
        return Ok(LruEvictionReport::default());
    }

    let mut entries = Vec::new();
    let mut total_bytes = 0_u64;
    for entry in WalkDir::new(&root).min_depth(1).into_iter().flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let size = meta.len();
        let last_used = meta
            .accessed()
            .or_else(|_| meta.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        total_bytes = total_bytes.saturating_add(size);
        entries.push(CacheEntry {
            path: entry.into_path(),
            size_bytes: size,
            last_used,
        });
    }

    if total_bytes <= max_bytes && entries.len() <= max_files {
        return Ok(LruEvictionReport {
            removed_files: 0,
            removed_bytes: 0,
            remaining_files: entries.len(),
            remaining_bytes: total_bytes,
        });
    }

    entries.sort_by(|a, b| {
        a.last_used
            .cmp(&b.last_used)
            .then_with(|| a.path.cmp(&b.path))
    });

    let mut remaining_files = entries.len();
    let mut remaining_bytes = total_bytes;
    let mut removed_files = 0_usize;
    let mut removed_bytes = 0_u64;

    for entry in entries {
        if remaining_bytes <= max_bytes && remaining_files <= max_files {
            break;
        }
        if fs::remove_file(&entry.path).is_ok() {
            removed_files += 1;
            removed_bytes = removed_bytes.saturating_add(entry.size_bytes);
            remaining_files = remaining_files.saturating_sub(1);
            remaining_bytes = remaining_bytes.saturating_sub(entry.size_bytes);
        }
    }

    Ok(LruEvictionReport {
        removed_files,
        removed_bytes,
        remaining_files,
        remaining_bytes,
    })
}

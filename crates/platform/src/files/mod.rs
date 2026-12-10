pub mod fingerprint;
pub mod lru;

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use thiserror::Error;
use workbench_contracts::{ApiError, ErrorCode};

pub use fingerprint::{FileFingerprint, file_fingerprint};
pub use lru::{LruEvictionReport, evict_lru_cache_dir};

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Error)]
pub enum FileError {
    #[error("i/o error: {0}")]
    Io(#[from] io::Error),
    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid sha256 digest: {0}")]
    InvalidSha256(String),
    #[error("invalid slug or filename '{0}': {1}")]
    InvalidSlug(String, &'static str),
    #[error("invalid relative path '{0}': {1}")]
    InvalidPath(String, &'static str),
}

impl FileError {
    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        ApiError::new(ErrorCode::BadRequest, self.to_string())
    }
}

pub fn validate_sha256(sha: &str) -> Result<&str, FileError> {
    if sha.len() == 64
        && sha
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(sha)
    } else {
        Err(FileError::InvalidSha256(sha.to_owned()))
    }
}

pub fn sha256_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub fn sha256_file(path: impl AsRef<Path>) -> Result<String, io::Error> {
    let mut file = File::open(fs_path(path))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Normalize long Windows filesystem paths (`>= 240` chars) with the verbatim `\\?\` prefix
/// so content-addressed 64-char SHA-256 paths never fail with `ERROR_PATH_NOT_FOUND` (`MAX_PATH`).
#[must_use]
pub fn fs_path(path: impl AsRef<Path>) -> PathBuf {
    let path_ref = path.as_ref();
    #[cfg(windows)]
    {
        let abs = std::path::absolute(path_ref).unwrap_or_else(|_| path_ref.to_path_buf());
        let raw = abs.to_string_lossy();
        if !raw.starts_with(r"\\?\") && raw.len() >= 240 {
            let normalized = raw.replace('/', "\\");
            if let Some(unc) = normalized.strip_prefix(r"\\") {
                return PathBuf::from(format!(r"\\?\UNC\{unc}"));
            }
            return PathBuf::from(format!(r"\\?\{normalized}"));
        }
    }
    path_ref.to_path_buf()
}

/// Content-addressed blob path: `<data_dir>/assets/blobs/<sha[0..2]>/<sha>`.
pub fn blob_path(data_dir: impl AsRef<Path>, sha256: &str) -> Result<PathBuf, FileError> {
    let valid = validate_sha256(sha256)?;
    Ok(fs_path(
        data_dir
            .as_ref()
            .join("assets")
            .join("blobs")
            .join(&valid[..2])
            .join(valid),
    ))
}

/// Content-addressed relative blob path stored in SQLite (`assets/blobs/<sha[0..2]>/<sha>`).
pub fn blob_rel_path(sha256: &str) -> Result<String, FileError> {
    let valid = validate_sha256(sha256)?;
    Ok(format!("assets/blobs/{}/{}", &valid[..2], valid))
}

/// Content-addressed subject mask path: `<data_dir>/assets/masks/<sha>.png`.
pub fn mask_path(data_dir: impl AsRef<Path>, sha256: &str) -> Result<PathBuf, FileError> {
    let valid = validate_sha256(sha256)?;
    Ok(fs_path(
        data_dir
            .as_ref()
            .join("assets")
            .join("masks")
            .join(format!("{valid}.png")),
    ))
}

/// Validate a safe single path segment (project/group/file slug), rejecting
/// traversal tokens, Windows reserved device names (`CON`, `PRN`, `COM1..9`, etc.),
/// and trailing dots or spaces.
pub fn validate_safe_slug(raw: &str) -> Result<&str, FileError> {
    if raw.is_empty() || raw.len() > 128 {
        return Err(FileError::InvalidSlug(
            raw.to_owned(),
            "slug must be 1..=128 characters",
        ));
    }
    if raw == "." || raw == ".." || raw.ends_with('.') || raw.ends_with(' ') {
        return Err(FileError::InvalidSlug(
            raw.to_owned(),
            "slug cannot be dot-relative or end with '.' or space",
        ));
    }
    if !raw
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err(FileError::InvalidSlug(
            raw.to_owned(),
            "slug contains unsupported characters",
        ));
    }
    let stem = raw.split('.').next().unwrap_or(raw).to_ascii_uppercase();
    if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
        return Err(FileError::InvalidSlug(
            raw.to_owned(),
            "slug uses a Windows reserved device name",
        ));
    }
    Ok(raw)
}

pub fn is_windows_reserved_name(name: &str) -> bool {
    let trimmed = name.trim_end_matches(['.', ' ']);
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_uppercase();
    WINDOWS_RESERVED_NAMES.contains(&stem.as_str())
}

/// Normalize a relative POSIX path and verify strict containment under `root` when provided.
pub fn safe_rel_path(
    raw_path: &str,
    root: Option<&Path>,
) -> Result<(String, Option<PathBuf>), FileError> {
    let trimmed = raw_path.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.contains('\0') {
        return Err(FileError::InvalidPath(
            raw_path.to_owned(),
            "must be a non-empty relative path without NUL bytes",
        ));
    }
    let mut parts = Vec::new();
    for component in Path::new(&trimmed).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(seg) => {
                let text = seg.to_str().ok_or_else(|| {
                    FileError::InvalidPath(raw_path.to_owned(), "non-UTF-8 segment")
                })?;
                if text.ends_with('.') || text.ends_with(' ') || is_windows_reserved_name(text) {
                    return Err(FileError::InvalidPath(
                        raw_path.to_owned(),
                        "segment violates Windows filename rules",
                    ));
                }
                parts.push(text.to_owned());
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(FileError::InvalidPath(
                    raw_path.to_owned(),
                    "path traversal or absolute prefix is forbidden",
                ));
            }
        }
    }
    if parts.is_empty() {
        return Err(FileError::InvalidPath(
            raw_path.to_owned(),
            "path resolves to empty",
        ));
    }
    let normalized = parts.join("/");
    let resolved = match root {
        None => None,
        Some(base) => {
            let canonical_base = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
            let candidate = canonical_base.join(&normalized);
            let check_path = if candidate.exists() {
                candidate.canonicalize()?
            } else {
                candidate.clone()
            };
            if check_path == canonical_base || !check_path.starts_with(&canonical_base) {
                return Err(FileError::InvalidPath(
                    raw_path.to_owned(),
                    "path escapes allowed root directory",
                ));
            }
            Some(candidate)
        }
    };
    Ok((normalized, resolved))
}

/// Atomically write bytes via a sibling temporary file + `persist` (Windows `MoveFileExW` / POSIX `rename`).
pub fn atomic_write_bytes(path: impl AsRef<Path>, data: &[u8]) -> Result<(), io::Error> {
    let target = fs_path(path);
    let parent = fs_path(target.parent().unwrap_or_else(|| Path::new(".")));
    fs::create_dir_all(&parent)?;
    let mut temp = NamedTempFile::new_in(&parent)?;
    temp.write_all(data)?;
    temp.as_file().sync_all()?;
    temp.persist(&target).map_err(|err| err.error)?;
    Ok(())
}

pub fn atomic_write_text(path: impl AsRef<Path>, text: &str) -> Result<(), io::Error> {
    let normalized = text.replace("\r\n", "\n");
    atomic_write_bytes(path, normalized.as_bytes())
}

pub fn atomic_write_json<T: Serialize>(
    path: impl AsRef<Path>,
    payload: &T,
) -> Result<(), io::Error> {
    let mut encoded = serde_json::to_string_pretty(payload)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    encoded.push('\n');
    atomic_write_bytes(path, encoded.as_bytes())
}

/// Atomically replace `dest` with `source` (overwriting `dest` if it already exists,
/// including on Windows where `std::fs::rename` fails with `AlreadyExists`).
pub fn atomic_replace_file(
    source: impl AsRef<Path>,
    target: impl AsRef<Path>,
) -> Result<(), io::Error> {
    let src = fs_path(source);
    let dst = fs_path(target);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(fs_path(parent))?;
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };

        let src_wide: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst_wide: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: Both `src_wide` and `dst_wide` are valid NUL-terminated UTF-16 paths
        // living for the entire duration of the `MoveFileExW` call.
        let ok = unsafe {
            MoveFileExW(
                src_wide.as_ptr(),
                dst_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        fs::rename(src, dst)
    }
}

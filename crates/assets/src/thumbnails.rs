use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use image::{ImageFormat, ImageReader};
use workbench_platform::files::{
    LruEvictionReport, atomic_write_bytes, evict_lru_cache_dir, fs_path, validate_sha256,
};

use crate::error::AssetError;

const LRU_EVICT_EVERY_N_WRITES: usize = 32;
static THUMB_WRITES_COUNTER: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThumbnailConfig {
    pub max_bytes: u64,
    pub max_files: usize,
    pub format: ThumbnailFormat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThumbnailFormat {
    Webp,
    Png,
}

impl ThumbnailFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Webp => "webp",
            Self::Png => "png",
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Webp => "image/webp",
            Self::Png => "image/png",
        }
    }

    fn image_format(self) -> ImageFormat {
        match self {
            Self::Webp => ImageFormat::WebP,
            Self::Png => ImageFormat::Png,
        }
    }
}

impl Default for ThumbnailConfig {
    fn default() -> Self {
        Self {
            max_bytes: 256 * 1024 * 1024,
            max_files: 4096,
            format: ThumbnailFormat::Webp,
        }
    }
}

pub(crate) fn inspect_image(bytes: &[u8]) -> Result<(u32, u32, &'static str), AssetError> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|err| AssetError::Image(err.to_string()))?;
    let format = reader.format().ok_or(AssetError::UnsupportedFormat)?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::WebP => "image/webp",
        _ => return Err(AssetError::UnsupportedFormat),
    };
    let (width, height) = reader
        .into_dimensions()
        .map_err(|err| AssetError::Image(err.to_string()))?;
    Ok((width, height, mime))
}

pub(crate) fn thumbs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(".cache").join("thumbs")
}

pub(crate) fn try_read_cached_thumbnail(
    data_dir: &Path,
    sha256: &str,
    max_dim: u32,
    config: ThumbnailConfig,
) -> Result<Option<(Vec<u8>, String)>, AssetError> {
    let valid_sha = validate_sha256(sha256)?;
    let clamped_dim = max_dim.clamp(32, 2048);
    let dir = fs_path(thumbs_dir(data_dir));
    let cache_path = fs_path(dir.join(format!(
        "{valid_sha}_{clamped_dim}.{}",
        config.format.extension()
    )));
    if cache_path.is_file() {
        let cached = fs::read(&cache_path)?;
        return Ok(Some((cached, config.format.mime_type().to_owned())));
    }
    Ok(None)
}

pub(crate) fn get_or_build_thumbnail(
    data_dir: &Path,
    sha256: &str,
    blob_bytes: &[u8],
    max_dim: u32,
    config: ThumbnailConfig,
) -> Result<(Vec<u8>, String, Option<LruEvictionReport>), AssetError> {
    let valid_sha = validate_sha256(sha256)?;
    let clamped_dim = max_dim.clamp(32, 2048);
    let dir = fs_path(thumbs_dir(data_dir));
    let cache_path = fs_path(dir.join(format!(
        "{valid_sha}_{clamped_dim}.{}",
        config.format.extension()
    )));
    if cache_path.is_file() {
        let cached = fs::read(&cache_path)?;
        return Ok((cached, config.format.mime_type().to_owned(), None));
    }

    let decoded =
        image::load_from_memory(blob_bytes).map_err(|err| AssetError::Image(err.to_string()))?;
    let resized = decoded.thumbnail(clamped_dim, clamped_dim);
    let mut encoded = Cursor::new(Vec::new());
    resized
        .write_to(&mut encoded, config.format.image_format())
        .map_err(|err| AssetError::Image(err.to_string()))?;
    let out_bytes = encoded.into_inner();
    atomic_write_bytes(&cache_path, &out_bytes)?;
    let write_num = THUMB_WRITES_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
    let should_evict = config.max_files < 64 || write_num.is_multiple_of(LRU_EVICT_EVERY_N_WRITES);
    let eviction = if should_evict {
        Some(evict_lru_cache_dir(
            &dir,
            config.max_bytes,
            config.max_files,
        )?)
    } else {
        None
    };
    Ok((out_bytes, config.format.mime_type().to_owned(), eviction))
}

pub(crate) fn remove_thumbnails_for_sha(data_dir: &Path, sha256: &str) {
    let dir = thumbs_dir(data_dir);
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let prefix = format!("{sha256}_");
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().starts_with(&prefix) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

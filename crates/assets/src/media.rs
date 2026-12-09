use std::fs;

use chrono::Utc;
use workbench_contracts::{
    AccessLevel, AssetNsfwVerdict, DomainEvent, MediaPolicy, Principal, ResourceKind, ResourceRef,
    Sensitivity,
};
use workbench_platform::files::{blob_path, validate_sha256};
use workbench_platform::store::{StoreError, params};

use crate::error::AssetError;
use crate::service::AssetService;
use crate::store_ops::{fetch_asset_summary, fetch_nsfw_verdict};
use crate::thumbnails::{get_or_build_thumbnail, try_read_cached_thumbnail};

impl AssetService {
    pub fn read_bytes(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let scope = self.auth().check_access(
            principal,
            ResourceKind::Asset,
            valid_sha,
            AccessLevel::Read,
        )?;
        self.read_bytes_under_policy(valid_sha, scope.is_owner, scope.media_policy)
    }

    pub fn read_bytes_signed(
        &self,
        sha256: &str,
        policy: MediaPolicy,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.read_bytes_under_policy(valid_sha, false, policy)
    }

    /// Enforce signed `MediaPolicy` + NSFW gating without reading raw image bytes from disk.
    pub fn check_signed_media_access(
        &self,
        sha256: &str,
        policy: MediaPolicy,
    ) -> Result<String, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.enforce_media_policy(valid_sha, false, policy)
    }

    pub fn thumbnail_bytes(
        &self,
        principal: &Principal,
        sha256: &str,
        max_dim: u32,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let scope = self.auth().check_access(
            principal,
            ResourceKind::Asset,
            valid_sha,
            AccessLevel::Read,
        )?;
        self.thumbnail_under_policy(valid_sha, scope.is_owner, scope.media_policy, max_dim)
    }

    pub fn thumbnail_bytes_signed(
        &self,
        sha256: &str,
        policy: MediaPolicy,
        max_dim: u32,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.thumbnail_under_policy(valid_sha, false, policy, max_dim)
    }

    pub fn set_nsfw_verdict(
        &self,
        sha256: &str,
        is_nsfw: bool,
        level: &str,
        score: f64,
        source: &str,
    ) -> Result<AssetNsfwVerdict, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let disk = blob_path(self.data_dir(), valid_sha)?;
        let (mtime_ns, size_bytes) = fs::metadata(&disk).map_or((0_i64, 0_i64), |meta| {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0_i64, |d| d.as_nanos() as i64);
            (mtime, meta.len() as i64)
        });
        let now = Utc::now();
        let now_str = now.to_rfc3339();

        if source == "fast_visual" {
            let preserved: Option<AssetNsfwVerdict> = self.store().with_write(|tx| {
                let changed = tx
                    .execute(
                        "INSERT INTO media_nsfw_cache (cache_key, mtime_ns, size_bytes, is_nsfw, level, score, source, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                         ON CONFLICT (cache_key) DO UPDATE SET mtime_ns = excluded.mtime_ns, size_bytes = excluded.size_bytes, \
                             is_nsfw = excluded.is_nsfw, level = excluded.level, score = excluded.score, \
                             source = excluded.source, updated_at = excluded.updated_at \
                         WHERE media_nsfw_cache.source = 'fast_visual'",
                        params![
                            valid_sha,
                            mtime_ns,
                            size_bytes,
                            i64::from(is_nsfw),
                            level,
                            score,
                            source,
                            &now_str
                        ],
                    )
                    .map_err(StoreError::from)?;
                if changed == 0 {
                    return fetch_nsfw_verdict(tx, valid_sha);
                }
                Ok::<_, AssetError>(None)
            })?;
            if let Some(existing) = preserved {
                return Ok(existing);
            }
        } else {
            self.store().with_write(|tx| {
                tx.execute(
                    "INSERT INTO media_nsfw_cache (cache_key, mtime_ns, size_bytes, is_nsfw, level, score, source, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                     ON CONFLICT (cache_key) DO UPDATE SET mtime_ns = excluded.mtime_ns, size_bytes = excluded.size_bytes, \
                         is_nsfw = excluded.is_nsfw, level = excluded.level, score = excluded.score, \
                         source = excluded.source, updated_at = excluded.updated_at",
                    params![
                        valid_sha,
                        mtime_ns,
                        size_bytes,
                        i64::from(is_nsfw),
                        level,
                        score,
                        source,
                        &now_str
                    ],
                )
                .map_err(StoreError::from)?;
                Ok::<_, AssetError>(())
            })?;
        }

        self.events().publish(
            Some(ResourceRef {
                kind: ResourceKind::Asset,
                id: valid_sha.to_owned(),
            }),
            Sensitivity::UserContent,
            DomainEvent::NsfwVerdictResolved {
                cache_key: valid_sha.to_owned(),
                is_nsfw,
                level: level.to_owned(),
                score,
                source: source.to_owned(),
            },
        );

        Ok(AssetNsfwVerdict {
            is_nsfw,
            level: level.to_owned(),
            score,
            source: source.to_owned(),
            updated_at: now,
        })
    }

    pub fn is_nsfw(&self, sha256: &str) -> Result<bool, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.store().with_read(|conn| {
            Ok(fetch_nsfw_verdict(conn, valid_sha)?.is_some_and(|verdict| verdict.is_nsfw))
        })
    }

    pub fn nsfw_verdict(&self, sha256: &str) -> Result<Option<AssetNsfwVerdict>, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.store()
            .with_read(|conn| fetch_nsfw_verdict(conn, valid_sha))
    }

    fn enforce_media_policy(
        &self,
        valid_sha: &str,
        is_owner: bool,
        policy: MediaPolicy,
    ) -> Result<String, AssetError> {
        let (mime_type, is_nsfw) = self.store().with_read(|conn| {
            let summary = fetch_asset_summary(conn, valid_sha)?
                .ok_or_else(|| AssetError::NotFound(valid_sha.to_owned()))?;
            let nsfw = summary.nsfw.as_ref().is_some_and(|v| v.is_nsfw);
            Ok::<_, AssetError>((summary.mime_type, nsfw))
        })?;

        let allowed = if is_owner {
            true
        } else {
            match policy {
                MediaPolicy::MetadataOnly => false,
                MediaPolicy::SafeImagesOnly => !is_nsfw,
                MediaPolicy::IncludeNsfw => true,
            }
        };
        if !allowed {
            return Err(AssetError::MediaRedacted {
                sha256: valid_sha.to_owned(),
                policy,
                is_nsfw,
            });
        }
        Ok(mime_type)
    }

    fn read_bytes_under_policy(
        &self,
        valid_sha: &str,
        is_owner: bool,
        policy: MediaPolicy,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let mime_type = self.enforce_media_policy(valid_sha, is_owner, policy)?;
        let path = blob_path(self.data_dir(), valid_sha)?;
        let bytes = fs::read(&path)?;
        Ok((bytes, mime_type))
    }

    fn thumbnail_under_policy(
        &self,
        valid_sha: &str,
        is_owner: bool,
        policy: MediaPolicy,
        max_dim: u32,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let _ = self.enforce_media_policy(valid_sha, is_owner, policy)?;
        if let Some(cached) =
            try_read_cached_thumbnail(self.data_dir(), valid_sha, max_dim, self.thumb_config())?
        {
            return Ok(cached);
        }
        let path = blob_path(self.data_dir(), valid_sha)?;
        let raw_bytes = fs::read(&path)?;
        let (thumb, mime, _) = get_or_build_thumbnail(
            self.data_dir(),
            valid_sha,
            &raw_bytes,
            max_dim,
            self.thumb_config(),
        )?;
        Ok((thumb, mime))
    }
}

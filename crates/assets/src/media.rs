use std::fs;

use chrono::Utc;
use workbench_contracts::{
    AccessLevel, AssetNsfwVerdict, DomainEvent, MediaPolicy, Principal, ResourceKind, ResourceRef,
    Sensitivity,
};
use workbench_platform::files::{blob_path, mask_path, validate_sha256};

use crate::error::AssetError;
use crate::service::AssetService;
use crate::store_ops::{
    NsfwVerdictWrite, fetch_asset_summary, fetch_nsfw_verdict, upsert_nsfw_verdict_tx,
};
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

    pub async fn read_bytes_signed_async(
        &self,
        sha256: String,
        policy: MediaPolicy,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let svc = self.clone();
        tokio::task::spawn_blocking(move || svc.read_bytes_signed(&sha256, policy))
            .await
            .map_err(|err| AssetError::Io(std::io::Error::other(err.to_string())))?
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

    pub fn read_mask_bytes_signed(
        &self,
        sha256: &str,
        policy: MediaPolicy,
    ) -> Result<Vec<u8>, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let _ = self.enforce_media_policy(valid_sha, false, policy)?;
        let path = mask_path(self.data_dir(), valid_sha)?;
        if !path.is_file() {
            return Err(AssetError::NotFound(format!(
                "subject mask not found for '{valid_sha}'"
            )));
        }
        Ok(fs::read(&path)?)
    }

    pub async fn read_mask_bytes_signed_async(
        &self,
        sha256: String,
        policy: MediaPolicy,
    ) -> Result<Vec<u8>, AssetError> {
        let svc = self.clone();
        tokio::task::spawn_blocking(move || svc.read_mask_bytes_signed(&sha256, policy))
            .await
            .map_err(|err| AssetError::Io(std::io::Error::other(err.to_string())))?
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

    pub async fn thumbnail_bytes_signed_async(
        &self,
        sha256: String,
        policy: MediaPolicy,
        max_dim: u32,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let svc = self.clone();
        tokio::task::spawn_blocking(move || svc.thumbnail_bytes_signed(&sha256, policy, max_dim))
            .await
            .map_err(|err| AssetError::Io(std::io::Error::other(err.to_string())))?
    }

    pub fn blob_mtime_size(&self, valid_sha: &str) -> (i64, i64) {
        let Ok(disk) = blob_path(self.data_dir(), valid_sha) else {
            return (0, 0);
        };
        fs::metadata(&disk).map_or((0_i64, 0_i64), |meta| {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0_i64, |d| d.as_nanos() as i64);
            (mtime, meta.len() as i64)
        })
    }

    pub fn publish_nsfw_verdict_event(&self, valid_sha: &str, verdict: &AssetNsfwVerdict) {
        self.events().publish(
            Some(ResourceRef {
                kind: ResourceKind::Asset,
                id: valid_sha.to_owned(),
            }),
            Sensitivity::UserContent,
            DomainEvent::NsfwVerdictResolved {
                cache_key: valid_sha.to_owned(),
                is_nsfw: verdict.is_nsfw,
                level: verdict.level.clone(),
                score: verdict.score,
                source: verdict.source.clone(),
            },
        );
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
        let (mtime_ns, size_bytes) = self.blob_mtime_size(valid_sha);
        let now = Utc::now();

        let (verdict, changed) = self.store().with_write(|tx| {
            upsert_nsfw_verdict_tx(
                tx,
                &NsfwVerdictWrite {
                    sha256: valid_sha,
                    mtime_ns,
                    size_bytes,
                    is_nsfw,
                    level,
                    score,
                    source,
                    now,
                },
            )
        })?;

        if changed {
            self.publish_nsfw_verdict_event(valid_sha, &verdict);
        }
        Ok(verdict)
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

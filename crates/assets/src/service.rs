use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use workbench_auth::{AuthError, AuthService, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, AssetDetail, AssetSummary, AssetUserTag, AssetUserTagState,
    Principal, ResourceKind, SignedAssetSummary,
};
use workbench_platform::events::EventBus;
use workbench_platform::files::{
    atomic_write_bytes, blob_path, blob_rel_path, mask_path, sha256_bytes, validate_sha256,
};
use workbench_platform::store::{OptionalExtension, StoreError, StudioStore, params};

use crate::error::AssetError;
use crate::store_ops::{
    RawAssetSummaryRow, decode_joined_asset_summary, ensure_asset_exists, fetch_asset_summary,
    fetch_asset_tags, fetch_character_colors, fetch_palettes, fetch_user_tags, upsert_user_tag_tx,
};
use crate::thumbnails::{ThumbnailConfig, inspect_image};

const DEFAULT_MEDIA_URL_TTL: Duration = Duration::from_mins(15);

#[derive(Clone)]
pub struct AssetService {
    data_dir: PathBuf,
    store: StudioStore,
    auth: AuthService,
    events: EventBus,
    signer: MediaUrlSigner,
    thumb_config: ThumbnailConfig,
}

impl AssetService {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        store: StudioStore,
        auth: AuthService,
        events: EventBus,
        signer: MediaUrlSigner,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            store,
            auth,
            events,
            signer,
            thumb_config: ThumbnailConfig::default(),
        }
    }

    pub fn with_thumbnail_config(mut self, config: ThumbnailConfig) -> Self {
        self.thumb_config = config;
        self
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub(crate) fn store(&self) -> &StudioStore {
        &self.store
    }

    pub(crate) fn auth(&self) -> &AuthService {
        &self.auth
    }

    pub(crate) fn events(&self) -> &EventBus {
        &self.events
    }

    pub(crate) fn thumb_config(&self) -> ThumbnailConfig {
        self.thumb_config
    }

    /// Internal disk path helper for local Rust services and Python compute workers.
    /// Never expose this path in any HTTP/MCP DTO.
    pub fn blob_disk_path(&self, sha256: &str) -> Result<PathBuf, AssetError> {
        Ok(blob_path(&self.data_dir, sha256)?)
    }

    /// Content-addressed image intake: SHA-256 -> atomic blob write -> image metadata -> SQLite upsert.
    pub fn import_bytes(&self, bytes: &[u8]) -> Result<AssetSummary, AssetError> {
        let (width, height, mime_type) = inspect_image(bytes)?;
        let sha256 = sha256_bytes(bytes);
        let rel_path = blob_rel_path(&sha256)?;
        let disk_path = blob_path(&self.data_dir, &sha256)?;
        if !disk_path.is_file() {
            atomic_write_bytes(&disk_path, bytes)?;
        }

        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let size_i64 = i64::try_from(bytes.len()).unwrap_or(i64::MAX);

        self.store.with_write(|tx| {
            tx.execute(
                "INSERT INTO assets (sha256, rel_path, width, height, mime_type, size_bytes, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) \
                 ON CONFLICT (sha256) DO UPDATE SET rel_path = excluded.rel_path, width = excluded.width, \
                     height = excluded.height, mime_type = excluded.mime_type, size_bytes = excluded.size_bytes, \
                     updated_at = excluded.updated_at",
                params![
                    &sha256,
                    &rel_path,
                    i64::from(width),
                    i64::from(height),
                    mime_type,
                    size_i64,
                    &now_str
                ],
            )
            .map_err(StoreError::from)?;
            fetch_asset_summary(tx, &sha256)?.ok_or_else(|| AssetError::NotFound(sha256.clone()))
        })
    }

    /// Async wrapper running image inspection, SHA-256 hashing, atomic disk write, and SQLite
    /// upsert on a blocking pool thread.
    pub async fn import_bytes_async(&self, bytes: Vec<u8>) -> Result<AssetSummary, AssetError> {
        let svc = self.clone();
        tokio::task::spawn_blocking(move || svc.import_bytes(&bytes))
            .await
            .map_err(|err| AssetError::Io(std::io::Error::other(err.to_string())))?
    }

    pub fn list_summaries(
        &self,
        principal: &Principal,
        vision_only: bool,
    ) -> Result<Vec<AssetSummary>, AssetError> {
        if !principal.is_owner() && !principal.has_capability(AgentCapability::AssetRead) {
            return Err(AssetError::Auth(AuthError::Forbidden(
                "Agent lacks AssetRead capability".to_owned(),
            )));
        }
        let allowed_ids: Option<HashSet<String>> = self
            .auth
            .granted_resource_ids(principal, ResourceKind::Asset)?
            .map(|ids| ids.into_iter().collect());

        self.store.with_read(|conn| {
            let sql = if vision_only {
                "SELECT a.sha256, a.width, a.height, a.mime_type, a.size_bytes, a.created_at, a.updated_at, 1, \
                 m.is_nsfw, m.level, m.score, m.source, m.updated_at \
                 FROM assets a \
                 JOIN vision_workspace w ON w.sha256 = a.sha256 \
                 LEFT JOIN media_nsfw_cache m ON m.cache_key = a.sha256 \
                 ORDER BY w.added_at DESC, a.sha256"
            } else {
                "SELECT a.sha256, a.width, a.height, a.mime_type, a.size_bytes, a.created_at, a.updated_at, \
                 EXISTS(SELECT 1 FROM vision_workspace w WHERE w.sha256 = a.sha256), \
                 m.is_nsfw, m.level, m.score, m.source, m.updated_at \
                 FROM assets a \
                 LEFT JOIN media_nsfw_cache m ON m.cache_key = a.sha256 \
                 ORDER BY a.created_at DESC, a.sha256"
            };
            let mut stmt = conn.prepare(sql).map_err(StoreError::from)?;
            let rows: Vec<RawAssetSummaryRow> = stmt
                .query_map([], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get::<_, i64>(7)? != 0,
                        r.get(8)?,
                        r.get(9)?,
                        r.get(10)?,
                        r.get(11)?,
                        r.get(12)?,
                    ))
                })
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;

            let mut out = Vec::new();
            for row in rows {
                if let Some(allowed) = &allowed_ids
                    && !allowed.contains(&row.0)
                {
                    continue;
                }
                out.push(decode_joined_asset_summary(row)?);
            }
            Ok(out)
        })
    }

    pub fn get_detail(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<AssetDetail, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let scope =
            self.auth
                .check_access(principal, ResourceKind::Asset, valid_sha, AccessLevel::Read)?;

        let (summary, tags, user_tags, palettes, character_colors) =
            self.store.with_read(|conn| {
                let summary = fetch_asset_summary(conn, valid_sha)?
                    .ok_or_else(|| AssetError::NotFound(valid_sha.to_owned()))?;
                let tags = fetch_asset_tags(conn, valid_sha)?;
                let user_tags = fetch_user_tags(conn, valid_sha)?;
                let palettes = fetch_palettes(conn, valid_sha)?;
                let colors = fetch_character_colors(conn, valid_sha)?;
                Ok::<_, AssetError>((summary, tags, user_tags, palettes, colors))
            })?;

        let is_nsfw = summary.nsfw.as_ref().is_some_and(|v| v.is_nsfw);
        let can_view_pixels = scope.can_read_image_bytes(is_nsfw);
        let (media_url, thumb_url, mask_url) = if can_view_pixels {
            let has_mask = mask_path(&self.data_dir, valid_sha).is_ok_and(|p| p.is_file());
            let urls = self.signer.sign_asset_urls(
                valid_sha,
                scope.media_policy,
                DEFAULT_MEDIA_URL_TTL,
                has_mask,
            )?;
            (Some(urls.blob_url), Some(urls.thumb_url), urls.mask_url)
        } else {
            (None, None, None)
        };

        Ok(AssetDetail {
            summary,
            tags,
            user_tags,
            palettes,
            character_colors,
            redacted: !can_view_pixels,
            media_url,
            thumb_url,
            mask_url,
        })
    }

    pub fn has_subject_mask(&self, sha256: &str) -> bool {
        mask_path(&self.data_dir, sha256).is_ok_and(|path| path.is_file())
    }

    pub fn sign_summary(
        &self,
        principal: &Principal,
        summary: AssetSummary,
    ) -> Result<SignedAssetSummary, AssetError> {
        let mut signed = self.sign_summaries(principal, vec![summary])?;
        signed
            .pop()
            .ok_or_else(|| AssetError::NotFound("asset summary".to_owned()))
    }

    pub fn sign_summaries(
        &self,
        principal: &Principal,
        summaries: Vec<AssetSummary>,
    ) -> Result<Vec<SignedAssetSummary>, AssetError> {
        if summaries.is_empty() {
            return Ok(Vec::new());
        }
        let shas: Vec<String> = summaries.iter().map(|s| s.sha256.clone()).collect();
        let scopes = self
            .auth
            .check_read_batch(principal, ResourceKind::Asset, &shas)?;
        let mut out = Vec::with_capacity(summaries.len());
        for summary in summaries {
            let is_nsfw = summary.nsfw.as_ref().is_some_and(|v| v.is_nsfw);
            let scope = scopes.get(&summary.sha256);
            if let Some(scope) = scope
                && scope.can_read_image_bytes(is_nsfw)
            {
                let has_mask = self.has_subject_mask(&summary.sha256);
                let urls = self.signer.sign_asset_urls(
                    &summary.sha256,
                    scope.media_policy,
                    DEFAULT_MEDIA_URL_TTL,
                    has_mask,
                )?;
                out.push(SignedAssetSummary {
                    summary,
                    image_url: Some(urls.blob_url),
                    thumb_url: Some(urls.thumb_url),
                    mask_url: urls.mask_url,
                });
            } else {
                out.push(SignedAssetSummary {
                    summary,
                    image_url: None,
                    thumb_url: None,
                    mask_url: None,
                });
            }
        }
        Ok(out)
    }

    pub fn add_to_vision_workspace(&self, sha256: &str) -> Result<(), AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let now_str = Utc::now().to_rfc3339();
        self.store.with_write(|tx| {
            let exists: Option<String> = tx
                .query_row(
                    "SELECT sha256 FROM assets WHERE sha256 = ?1",
                    params![valid_sha],
                    |r| r.get(0),
                )
                .optional()
                .map_err(StoreError::from)?;
            if exists.is_none() {
                return Err(AssetError::NotFound(valid_sha.to_owned()));
            }
            tx.execute(
                "INSERT INTO vision_workspace (sha256, added_at) VALUES (?1, ?2) \
                 ON CONFLICT (sha256) DO UPDATE SET added_at = excluded.added_at",
                params![valid_sha, &now_str],
            )
            .map_err(StoreError::from)?;
            Ok::<_, AssetError>(())
        })
    }

    pub fn remove_from_vision_workspace(&self, sha256: &str) -> Result<bool, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.store.with_write(|tx| {
            let removed = tx
                .execute(
                    "DELETE FROM vision_workspace WHERE sha256 = ?1",
                    params![valid_sha],
                )
                .map_err(StoreError::from)?;
            Ok::<_, AssetError>(removed > 0)
        })
    }

    pub fn set_user_tag(
        &self,
        sha256: &str,
        tag: &str,
        state: AssetUserTagState,
    ) -> Result<AssetUserTag, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let clean_tag = tag.trim().to_owned();
        let now = Utc::now();
        let now_str = now.to_rfc3339();

        self.store.with_write(|tx| {
            ensure_asset_exists(tx, valid_sha)?;
            upsert_user_tag_tx(tx, valid_sha, &clean_tag, state, &now_str)
        })?;

        Ok(AssetUserTag {
            tag: clean_tag,
            state,
            updated_at: now,
        })
    }

    pub fn clear_user_tag(&self, sha256: &str, tag: &str) -> Result<bool, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let clean_tag = tag.trim();
        self.store.with_write(|tx| {
            let deleted = tx
                .execute(
                    "DELETE FROM asset_user_tags WHERE sha256 = ?1 AND tag = ?2",
                    params![valid_sha, clean_tag],
                )
                .map_err(StoreError::from)?;
            Ok::<_, AssetError>(deleted > 0)
        })
    }

    pub fn get_summary(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<AssetSummary, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let _scope =
            self.auth
                .check_access(principal, ResourceKind::Asset, valid_sha, AccessLevel::Read)?;
        self.store.with_read(|conn| {
            fetch_asset_summary(conn, valid_sha)?
                .ok_or_else(|| AssetError::NotFound(valid_sha.to_owned()))
        })
    }
}

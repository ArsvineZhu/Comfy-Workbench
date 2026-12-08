use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use workbench_auth::{AuthError, AuthService, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, AssetDetail, AssetNsfwVerdict, AssetSummary, AssetUserTag,
    AssetUserTagState, DomainEvent, MediaPolicy, Principal, ResourceKind, ResourceRef, Sensitivity,
};
use workbench_platform::events::EventBus;
use workbench_platform::files::{
    atomic_write_bytes, blob_path, blob_rel_path, sha256_bytes, validate_sha256,
};
use workbench_platform::store::{OptionalExtension, StoreError, StudioStore, params};

use crate::error::AssetError;
use crate::store_ops::{
    RawAssetRow, decode_asset_summary, fetch_asset_summary, fetch_asset_tags,
    fetch_character_colors, fetch_nsfw_verdict, fetch_palettes, fetch_user_tags,
    user_tag_state_to_str,
};
use crate::thumbnails::{ThumbnailConfig, get_or_build_thumbnail, inspect_image};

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
            Ok::<_, AssetError>(())
        })?;

        self.store.with_read(|conn| {
            fetch_asset_summary(conn, &sha256)?.ok_or_else(|| AssetError::NotFound(sha256.clone()))
        })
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
        let allowed_ids = self
            .auth
            .granted_resource_ids(principal, ResourceKind::Asset)?;

        self.store.with_read(|conn| {
            let sql = if vision_only {
                "SELECT a.sha256, a.width, a.height, a.mime_type, a.size_bytes, a.created_at, a.updated_at, 1 \
                 FROM assets a JOIN vision_workspace w ON w.sha256 = a.sha256 \
                 ORDER BY w.added_at DESC, a.sha256"
            } else {
                "SELECT a.sha256, a.width, a.height, a.mime_type, a.size_bytes, a.created_at, a.updated_at, \
                 EXISTS(SELECT 1 FROM vision_workspace w WHERE w.sha256 = a.sha256) \
                 FROM assets a ORDER BY a.created_at DESC, a.sha256"
            };
            let mut stmt = conn.prepare(sql).map_err(StoreError::from)?;
            let rows: Vec<RawAssetRow> = stmt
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
                out.push(decode_asset_summary(conn, row)?);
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
        let (media_url, thumb_url) = if can_view_pixels {
            let media = self.signer.sign_media_path(
                &format!("/api/v2/assets/{valid_sha}/bytes"),
                valid_sha,
                scope.media_policy,
                DEFAULT_MEDIA_URL_TTL,
            )?;
            let thumb = self.signer.sign_media_path(
                &format!("/api/v2/assets/{valid_sha}/thumb"),
                valid_sha,
                scope.media_policy,
                DEFAULT_MEDIA_URL_TTL,
            )?;
            (Some(media), Some(thumb))
        } else {
            (None, None)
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
        })
    }

    pub fn read_bytes(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let scope =
            self.auth
                .check_access(principal, ResourceKind::Asset, valid_sha, AccessLevel::Read)?;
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

    pub fn thumbnail_bytes(
        &self,
        principal: &Principal,
        sha256: &str,
        max_dim: u32,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let (raw_bytes, _) = self.read_bytes(principal, valid_sha)?;
        let (thumb, mime, _) = get_or_build_thumbnail(
            &self.data_dir,
            valid_sha,
            &raw_bytes,
            max_dim,
            self.thumb_config,
        )?;
        Ok((thumb, mime))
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
        let state_str = user_tag_state_to_str(state);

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
                "INSERT INTO asset_user_tags (sha256, tag, state, updated_at) VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT (sha256, tag) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
                params![valid_sha, &clean_tag, state_str, &now_str],
            )
            .map_err(StoreError::from)?;
            Ok::<_, AssetError>(())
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

    pub fn set_nsfw_verdict(
        &self,
        sha256: &str,
        is_nsfw: bool,
        level: &str,
        score: f64,
        source: &str,
    ) -> Result<AssetNsfwVerdict, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let disk = blob_path(&self.data_dir, valid_sha)?;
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

        self.store.with_write(|tx| {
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

        self.events.publish(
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
        self.store.with_read(|conn| {
            Ok(fetch_nsfw_verdict(conn, valid_sha)?.is_some_and(|verdict| verdict.is_nsfw))
        })
    }

    pub fn nsfw_verdict(&self, sha256: &str) -> Result<Option<AssetNsfwVerdict>, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.store
            .with_read(|conn| fetch_nsfw_verdict(conn, valid_sha))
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

    fn read_bytes_under_policy(
        &self,
        valid_sha: &str,
        is_owner: bool,
        policy: MediaPolicy,
    ) -> Result<(Vec<u8>, String), AssetError> {
        let (mime_type, is_nsfw) = self.store.with_read(|conn| {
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

        let path = blob_path(&self.data_dir, valid_sha)?;
        let bytes = fs::read(&path)?;
        Ok((bytes, mime_type))
    }
}

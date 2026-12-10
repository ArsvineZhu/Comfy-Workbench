use std::fs;

use workbench_platform::files::{blob_path, mask_path, validate_sha256};
use workbench_platform::store::{StoreError, params};

use crate::error::AssetError;
use crate::service::AssetService;
use crate::thumbnails::remove_thumbnails_for_sha;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetReferences {
    pub in_vision_workspace: bool,
    pub run_ids: Vec<String>,
    pub lora_projects: Vec<String>,
}

impl AssetReferences {
    pub fn is_referenced(&self) -> bool {
        self.in_vision_workspace || !self.run_ids.is_empty() || !self.lora_projects.is_empty()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GcReport {
    pub removed_assets: Vec<String>,
    pub reclaimed_bytes: u64,
}

impl AssetService {
    pub fn find_references(&self, sha256: &str) -> Result<AssetReferences, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        self.store().with_read(|conn| {
            let in_vision: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM vision_workspace WHERE sha256 = ?1",
                    params![valid_sha],
                    |r| r.get(0),
                )
                .map_err(StoreError::from)?;

            let mut run_stmt = conn
                .prepare("SELECT DISTINCT run_id FROM run_outputs WHERE asset_sha256 = ?1 ORDER BY run_id")
                .map_err(StoreError::from)?;
            let run_ids = run_stmt
                .query_map(params![valid_sha], |r| r.get::<_, String>(0))
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;

            let mut lora_stmt = conn
                .prepare("SELECT DISTINCT project_name FROM lora_project_items WHERE sha256 = ?1 ORDER BY project_name")
                .map_err(StoreError::from)?;
            let lora_projects = lora_stmt
                .query_map(params![valid_sha], |r| r.get::<_, String>(0))
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;

            Ok(AssetReferences {
                in_vision_workspace: in_vision > 0,
                run_ids,
                lora_projects,
            })
        })
    }

    pub fn delete_asset(&self, sha256: &str) -> Result<bool, AssetError> {
        let valid_sha = validate_sha256(sha256)?;
        let deleted = self.store().with_write(|tx| {
            let rows = tx
                .execute("DELETE FROM assets WHERE sha256 = ?1", params![valid_sha])
                .map_err(StoreError::from)?;
            tx.execute(
                "DELETE FROM media_nsfw_cache WHERE cache_key = ?1",
                params![valid_sha],
            )
            .map_err(StoreError::from)?;
            Ok::<_, AssetError>(rows > 0)
        })?;
        self.remove_disk_artifacts(valid_sha);
        Ok(deleted)
    }

    pub fn gc_orphans(&self) -> Result<GcReport, AssetError> {
        const ORPHAN_PREDICATE: &str = "\
             NOT EXISTS (SELECT 1 FROM vision_workspace w WHERE w.sha256 = assets.sha256) \
             AND NOT EXISTS (SELECT 1 FROM run_outputs r WHERE r.asset_sha256 = assets.sha256) \
             AND NOT EXISTS (SELECT 1 FROM lora_project_items l WHERE l.sha256 = assets.sha256)";

        let orphans: Vec<(String, u64)> = self.store().with_write(|tx| {
            let select_sql =
                format!("SELECT sha256, size_bytes FROM assets WHERE {ORPHAN_PREDICATE}");
            let mut stmt = tx.prepare(&select_sql).map_err(StoreError::from)?;
            let found = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        u64::try_from(r.get::<_, i64>(1)?.max(0)).unwrap_or(0),
                    ))
                })
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;

            if !found.is_empty() {
                tx.execute(
                    &format!("DELETE FROM assets WHERE {ORPHAN_PREDICATE}"),
                    [],
                )
                .map_err(StoreError::from)?;
                tx.execute(
                    "DELETE FROM media_nsfw_cache \
                     WHERE NOT EXISTS (SELECT 1 FROM assets a WHERE a.sha256 = media_nsfw_cache.cache_key)",
                    [],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, AssetError>(found)
        })?;

        let mut report = GcReport::default();
        for (sha, size) in orphans {
            self.remove_disk_artifacts(&sha);
            report.removed_assets.push(sha);
            report.reclaimed_bytes = report.reclaimed_bytes.saturating_add(size);
        }
        Ok(report)
    }

    fn remove_disk_artifacts(&self, valid_sha: &str) {
        if let Ok(path) = blob_path(self.data_dir(), valid_sha)
            && path.is_file()
        {
            let _ = fs::remove_file(path);
        }
        if let Ok(mpath) = mask_path(self.data_dir(), valid_sha)
            && mpath.is_file()
        {
            let _ = fs::remove_file(mpath);
        }
        remove_thumbnails_for_sha(self.data_dir(), valid_sha);
    }
}

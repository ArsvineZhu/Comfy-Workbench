use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use workbench_contracts::{ModelEntry, ModelVerifyStatus};
use workbench_platform::config::{Manifest, ModelSpec, VisionModelSpec};
use workbench_platform::files::sha256_file;
use workbench_platform::store::{OptionalExtension, StoreError, StudioStore, params};

use crate::error::ModelError;

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteCatalogEntry {
    pub kind: String,
    pub target: String,
    pub payload: serde_json::Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) enum ResolvedModelSpec {
    Comfy(ModelSpec),
    Vision(VisionModelSpec),
}

impl ResolvedModelSpec {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Comfy(spec) => &spec.id,
            Self::Vision(spec) => &spec.id,
        }
    }

    pub(crate) fn name(&self) -> &str {
        match self {
            Self::Comfy(spec) => &spec.save_as,
            Self::Vision(spec) => &spec.name,
        }
    }

    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Comfy(_) => "comfy",
            Self::Vision(_) => "vision",
        }
    }

    pub(crate) fn group(&self) -> &str {
        match self {
            Self::Comfy(spec) => &spec.group,
            Self::Vision(_) => "vision",
        }
    }

    pub(crate) fn source(&self) -> &str {
        match self {
            Self::Comfy(spec) => &spec.source,
            Self::Vision(_) => "hf",
        }
    }

    pub(crate) fn url(&self) -> &str {
        match self {
            Self::Comfy(spec) => &spec.url,
            Self::Vision(spec) => &spec.url,
        }
    }

    pub(crate) fn expected_bytes(&self) -> Option<u64> {
        match self {
            Self::Comfy(spec) => (spec.bytes > 0).then_some(spec.bytes),
            Self::Vision(spec) => spec.size_bytes,
        }
    }

    pub(crate) fn expected_sha256(&self) -> Option<&str> {
        match self {
            Self::Comfy(spec) => (!spec.sha256.is_empty()).then_some(spec.sha256.as_str()),
            Self::Vision(spec) => spec.sha256.as_deref(),
        }
    }

    pub(crate) fn sub_dest_and_save_as(&self) -> (String, String) {
        match self {
            Self::Comfy(spec) => (comfy_sub_dest(&spec.dest).to_owned(), spec.save_as.clone()),
            Self::Vision(spec) => {
                let p = Path::new(&spec.path);
                let sub = p
                    .parent()
                    .map(|parent| parent.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_default();
                let file = p.file_name().map_or_else(
                    || spec.path.clone(),
                    |name| name.to_string_lossy().into_owned(),
                );
                (sub, file)
            }
        }
    }

    pub(crate) fn primary_path(&self, models_root: &Path, vision_root: &Path) -> PathBuf {
        match self {
            Self::Comfy(spec) => models_root
                .join(comfy_sub_dest(&spec.dest))
                .join(&spec.save_as),
            Self::Vision(spec) => vision_root.join(&spec.path),
        }
    }

    pub(crate) fn probe_existing_path(
        &self,
        models_root: &Path,
        vision_root: &Path,
        external_roots: &[PathBuf],
    ) -> Option<PathBuf> {
        let primary = self.primary_path(models_root, vision_root);
        if primary.is_file() {
            return Some(primary);
        }
        for root in external_roots {
            let candidate = match self {
                Self::Comfy(spec) => root.join(comfy_sub_dest(&spec.dest)).join(&spec.save_as),
                Self::Vision(spec) => root.join(&spec.path),
            };
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    pub(crate) fn optional(&self) -> bool {
        match self {
            Self::Comfy(spec) => spec.group != "core",
            Self::Vision(_) => false,
        }
    }
}

fn comfy_sub_dest(dest: &str) -> &str {
    let trimmed = dest.trim().trim_matches('/');
    trimmed.strip_prefix("models/").unwrap_or(trimmed)
}

pub(crate) fn collect_manifest_specs(
    manifest: &Manifest,
    group: Option<&str>,
) -> Vec<ResolvedModelSpec> {
    let filter = group.filter(|g| !g.is_empty() && *g != "all");
    let mut specs = Vec::new();
    for spec in &manifest.models {
        if filter.is_none_or(|g| g == spec.group) {
            specs.push(ResolvedModelSpec::Comfy(spec.clone()));
        }
    }
    if filter.is_none_or(|g| g == "vision") {
        for spec in manifest.all_vision_models().into_values() {
            specs.push(ResolvedModelSpec::Vision(spec));
        }
    }
    specs
}

pub(crate) fn find_spec_by_id(manifest: &Manifest, model_id: &str) -> Option<ResolvedModelSpec> {
    if let Some(found) = manifest
        .models
        .iter()
        .find(|m| m.id == model_id || m.save_as == model_id)
    {
        return Some(ResolvedModelSpec::Comfy(found.clone()));
    }
    manifest
        .all_vision_models()
        .remove(model_id)
        .map(ResolvedModelSpec::Vision)
}

pub(crate) fn verify_spec(
    spec: &ResolvedModelSpec,
    models_root: &Path,
    vision_root: &Path,
    external_roots: &[PathBuf],
    full_sha256: bool,
) -> Result<ModelEntry, ModelError> {
    let (sub_dest, save_as) = spec.sub_dest_and_save_as();
    let expected_bytes = spec.expected_bytes();
    let expected_sha256 = spec.expected_sha256().map(str::to_ascii_lowercase);

    let Some(path) = spec.probe_existing_path(models_root, vision_root, external_roots) else {
        return Ok(ModelEntry {
            id: spec.id().to_owned(),
            name: spec.name().to_owned(),
            kind: spec.kind().to_owned(),
            group: spec.group().to_owned(),
            sub_dest,
            save_as,
            source: spec.source().to_owned(),
            expected_bytes,
            expected_sha256,
            actual_bytes: None,
            actual_sha256: None,
            status: ModelVerifyStatus::Missing,
            optional: spec.optional(),
        });
    };

    let actual_bytes = std::fs::metadata(&path)?.len();
    if let Some(exp_len) = expected_bytes
        && actual_bytes != exp_len
    {
        return Ok(ModelEntry {
            id: spec.id().to_owned(),
            name: spec.name().to_owned(),
            kind: spec.kind().to_owned(),
            group: spec.group().to_owned(),
            sub_dest,
            save_as,
            source: spec.source().to_owned(),
            expected_bytes,
            expected_sha256,
            actual_bytes: Some(actual_bytes),
            actual_sha256: None,
            status: ModelVerifyStatus::SizeMismatch,
            optional: spec.optional(),
        });
    }

    let (status, actual_sha256) = if full_sha256 {
        let digest = sha256_file(&path)?;
        let st = match expected_sha256.as_deref() {
            Some(exp) if exp != digest => ModelVerifyStatus::Sha256Mismatch,
            _ => ModelVerifyStatus::Ok,
        };
        (st, Some(digest))
    } else {
        (ModelVerifyStatus::Ok, None)
    };

    Ok(ModelEntry {
        id: spec.id().to_owned(),
        name: spec.name().to_owned(),
        kind: spec.kind().to_owned(),
        group: spec.group().to_owned(),
        sub_dest,
        save_as,
        source: spec.source().to_owned(),
        expected_bytes,
        expected_sha256,
        actual_bytes: Some(actual_bytes),
        actual_sha256,
        status,
        optional: spec.optional(),
    })
}

pub(crate) fn upsert_remote_catalog(
    store: &StudioStore,
    kind: &str,
    target: &str,
    payload: &serde_json::Value,
) -> Result<(), ModelError> {
    let encoded = serde_json::to_string(payload)?;
    let now_str = Utc::now().to_rfc3339();
    store.with_write(|tx| {
        tx.execute(
            "INSERT INTO remote_model_catalogs (kind, target, payload_json, updated_at) \
             VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT (kind, target) DO UPDATE SET payload_json = excluded.payload_json, \
                 updated_at = excluded.updated_at",
            params![kind, target, &encoded, &now_str],
        )
        .map_err(StoreError::from)?;
        Ok::<_, ModelError>(())
    })
}

pub(crate) fn fetch_remote_catalog(
    store: &StudioStore,
    kind: &str,
    target: &str,
) -> Result<Option<RemoteCatalogEntry>, ModelError> {
    let row: Option<(String, String)> = store.with_read(|conn| {
        conn.query_row(
            "SELECT payload_json, updated_at FROM remote_model_catalogs WHERE kind = ?1 AND target = ?2",
            params![kind, target],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    let Some((raw_json, updated_raw)) = row else {
        return Ok(None);
    };
    let updated_at = DateTime::parse_from_rfc3339(&updated_raw)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|err| {
            ModelError::Store(StoreError::InvalidData(format!(
                "invalid remote catalog timestamp '{updated_raw}': {err}"
            )))
        })?;
    Ok(Some(RemoteCatalogEntry {
        kind: kind.to_owned(),
        target: target.to_owned(),
        payload: serde_json::from_str(&raw_json)?,
        updated_at,
    }))
}

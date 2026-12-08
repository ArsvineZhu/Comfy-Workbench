use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use uuid::Uuid;
use workbench_contracts::Principal;

use crate::documents::{CollectionBundle, validate_uuid};
use crate::error::WorkflowError;
use crate::store::WorkflowDocumentStore;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportCollisionStrategy {
    Copy,
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedItem {
    pub kind: String,
    pub source_id: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedItem {
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBundleResult {
    pub imported: Vec<ImportedItem>,
    pub skipped: Vec<SkippedItem>,
}

fn validate_bundle_header_and_ids(bundle: &CollectionBundle) -> Result<(), WorkflowError> {
    if bundle.kind != "prompt-ide.bundle" || bundle.schema_version != 2 {
        return Err(WorkflowError::Validation(
            "bundle must have kind='prompt-ide.bundle' and schemaVersion=2".to_owned(),
        ));
    }
    let mut seen_presets = BTreeSet::new();
    for stored in &bundle.presets {
        let pid = validate_uuid(&stored.preset.id, "preset.id")?;
        if !seen_presets.insert(pid) {
            return Err(WorkflowError::Validation(
                "duplicate preset id in bundle".to_owned(),
            ));
        }
    }
    let mut seen_cols = BTreeSet::new();
    for col in &bundle.collections {
        let cid = validate_uuid(&col.id, "collection.id")?;
        if !seen_cols.insert(cid) {
            return Err(WorkflowError::Validation(
                "duplicate collection id in bundle".to_owned(),
            ));
        }
    }
    Ok(())
}

impl WorkflowDocumentStore {
    pub fn export_bundle(
        &self,
        principal: &Principal,
        preset_ids: &[String],
        collection_ids: &[String],
    ) -> Result<CollectionBundle, WorkflowError> {
        let mut presets = Vec::with_capacity(preset_ids.len());
        for pid in preset_ids {
            presets.push(self.get_preset(principal, pid)?);
        }
        let mut collections = Vec::with_capacity(collection_ids.len());
        for cid in collection_ids {
            collections.push(self.get_collection(principal, cid)?.collection);
        }
        Ok(CollectionBundle {
            kind: "prompt-ide.bundle".to_owned(),
            schema_version: 2,
            presets,
            collections,
        })
    }

    pub fn import_bundle(
        &self,
        principal: &Principal,
        bundle: &CollectionBundle,
        collisions: ImportCollisionStrategy,
    ) -> Result<ImportBundleResult, WorkflowError> {
        if !principal.is_owner() {
            return Err(WorkflowError::Forbidden(
                "only Owner may import collection bundles".to_owned(),
            ));
        }
        validate_bundle_header_and_ids(bundle)?;

        let mut imported = Vec::new();
        let mut skipped = Vec::new();
        let mut preset_map: BTreeMap<String, String> = BTreeMap::new();

        for stored in &bundle.presets {
            let src_id = stored.preset.id.clone();
            match self.put_preset(principal, &stored.preset, None, true) {
                Ok(saved) => {
                    preset_map.insert(src_id.clone(), saved.preset.id.clone());
                    imported.push(ImportedItem {
                        kind: "preset".to_owned(),
                        source_id: src_id,
                        id: saved.preset.id,
                    });
                }
                Err(WorkflowError::Conflict(_)) => match collisions {
                    ImportCollisionStrategy::Skip => {
                        skipped.push(SkippedItem {
                            kind: "preset".to_owned(),
                            id: src_id,
                        });
                    }
                    ImportCollisionStrategy::Copy => {
                        let mut copy = stored.preset.clone();
                        let next_id = Uuid::new_v4().to_string();
                        copy.id.clone_from(&next_id);
                        let _ = self.put_preset(principal, &copy, None, true)?;
                        preset_map.insert(src_id.clone(), next_id.clone());
                        imported.push(ImportedItem {
                            kind: "preset".to_owned(),
                            source_id: src_id,
                            id: next_id,
                        });
                    }
                },
                Err(err) => return Err(err),
            }
        }

        for col in &bundle.collections {
            let src_id = col.id.clone();
            let mut next_col = col.clone();
            if let Some(base_id) = &next_col.base_preset_id
                && let Some(mapped) = preset_map.get(base_id)
            {
                next_col.base_preset_id = Some(mapped.clone());
            }
            match self.put_collection(principal, &next_col, None, true) {
                Ok(_) => {
                    imported.push(ImportedItem {
                        kind: "collection".to_owned(),
                        source_id: src_id.clone(),
                        id: src_id,
                    });
                }
                Err(WorkflowError::Conflict(_)) => match collisions {
                    ImportCollisionStrategy::Skip => {
                        skipped.push(SkippedItem {
                            kind: "collection".to_owned(),
                            id: src_id,
                        });
                    }
                    ImportCollisionStrategy::Copy => {
                        let next_id = Uuid::new_v4().to_string();
                        next_col.id.clone_from(&next_id);
                        let _ = self.put_collection(principal, &next_col, None, true)?;
                        imported.push(ImportedItem {
                            kind: "collection".to_owned(),
                            source_id: src_id,
                            id: next_id,
                        });
                    }
                },
                Err(err) => return Err(err),
            }
        }

        Ok(ImportBundleResult { imported, skipped })
    }
}

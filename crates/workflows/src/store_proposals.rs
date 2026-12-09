use std::collections::BTreeSet;

use chrono::Utc;
use uuid::Uuid;
use workbench_contracts::{
    AgentProposalPatch, ItemOrigin, Principal, ProposalTagSection, ResourceKind, StoredCollection,
    TagSection, TagToken,
};
use workbench_platform::store::StoreError;

use crate::documents::PromptCollection;
use crate::error::WorkflowError;
use crate::prompt_compile::normalize_token_key;
use crate::store::WorkflowDocumentStore;

fn make_token(raw: &str) -> TagToken {
    TagToken {
        id: Uuid::new_v4().to_string(),
        raw: raw.trim().to_owned(),
        enabled: true,
        redacted: None,
        origin: Some(ItemOrigin::Import {
            source: "agent-proposal".to_owned(),
            field: None,
        }),
    }
}

fn find_or_create_section<'a>(
    sections: &'a mut Vec<TagSection>,
    section_title: Option<&str>,
) -> &'a mut TagSection {
    if let Some(title) = section_title.map(str::trim).filter(|s| !s.is_empty())
        && let Some(idx) = sections
            .iter()
            .position(|sec| sec.title.eq_ignore_ascii_case(title))
    {
        return &mut sections[idx];
    }
    if sections.is_empty() {
        sections.push(TagSection {
            id: Uuid::new_v4().to_string(),
            title: section_title
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Scene")
                .to_owned(),
            enabled: true,
            tokens: Vec::new(),
        });
    }
    &mut sections[0]
}

fn append_unique_tokens(target: &mut Vec<TagToken>, incoming: &[String]) {
    let mut existing: BTreeSet<String> = target
        .iter()
        .map(|tok| normalize_token_key(&tok.raw))
        .filter(|k| !k.is_empty())
        .collect();
    for raw in incoming {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = normalize_token_key(trimmed);
        if key.is_empty() || existing.insert(key) {
            target.push(make_token(trimmed));
        }
    }
}

fn build_sections_from_patch(incoming: &[ProposalTagSection]) -> Vec<TagSection> {
    incoming
        .iter()
        .map(|sec| TagSection {
            id: Uuid::new_v4().to_string(),
            title: if sec.title.trim().is_empty() {
                "Scene".to_owned()
            } else {
                sec.title.trim().to_owned()
            },
            enabled: true,
            tokens: sec
                .tokens
                .iter()
                .map(String::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(make_token)
                .collect(),
        })
        .collect()
}

fn apply_scene_edits(scene: &mut workbench_contracts::PromptScene, patch: &AgentProposalPatch) {
    let AgentProposalPatch::PatchScene {
        title,
        section_title,
        sections,
        positive,
        add_tokens,
        remove_tokens,
        negative,
        add_negative,
        ..
    } = patch
    else {
        return;
    };

    if let Some(new_title) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        new_title.clone_into(&mut scene.title);
    }
    if let Some(new_sections) = sections {
        scene.sections = build_sections_from_patch(new_sections);
    }
    if let Some(pos_tokens) = positive {
        let sec = find_or_create_section(&mut scene.sections, section_title.as_deref());
        sec.tokens = pos_tokens
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(make_token)
            .collect();
    }
    if let Some(added) = add_tokens {
        let sec = find_or_create_section(&mut scene.sections, section_title.as_deref());
        append_unique_tokens(&mut sec.tokens, added);
    }
    if let Some(removed) = remove_tokens {
        let remove_keys: BTreeSet<String> = removed
            .iter()
            .map(|r| normalize_token_key(r))
            .filter(|k| !k.is_empty())
            .collect();
        if !remove_keys.is_empty() {
            for sec in &mut scene.sections {
                sec.tokens
                    .retain(|tok| !remove_keys.contains(&normalize_token_key(&tok.raw)));
            }
        }
    }
    if let Some(neg_tokens) = negative {
        scene.negative = neg_tokens
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(make_token)
            .collect();
    }
    if let Some(added_neg) = add_negative {
        append_unique_tokens(&mut scene.negative, added_neg);
    }
    scene.updated_at = Utc::now().to_rfc3339();
}

impl WorkflowDocumentStore {
    fn find_collection_id_for_scene(&self, scene_id: &str) -> Result<String, WorkflowError> {
        self.store().with_read(|conn| {
            let mut stmt = conn
                .prepare("SELECT id, payload_json FROM studio_collections")
                .map_err(StoreError::from)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(StoreError::from)?;
            for row in rows {
                let (id, payload_json) = row.map_err(StoreError::from)?;
                if let Ok(col) = serde_json::from_str::<PromptCollection>(&payload_json)
                    && col.scenes.iter().any(|s| s.id == scene_id)
                {
                    return Ok(id);
                }
            }
            Err(WorkflowError::NotFound(format!(
                "collection containing scene '{scene_id}'"
            )))
        })
    }

    /// Apply a typed `AgentProposalPatch::PatchScene` directly to SQLite storage (Owner-only).
    pub fn apply_scene_proposal_patch(
        &self,
        principal: &Principal,
        resource_kind: ResourceKind,
        resource_id: &str,
        patch: &AgentProposalPatch,
    ) -> Result<StoredCollection, WorkflowError> {
        if !principal.is_owner() {
            return Err(WorkflowError::Forbidden(
                "only Owner may apply scene proposals".to_owned(),
            ));
        }
        let AgentProposalPatch::PatchScene {
            scene_id,
            collection_title,
            title,
            sections,
            positive,
            add_tokens,
            remove_tokens,
            negative,
            add_negative,
            ..
        } = patch
        else {
            return Err(WorkflowError::Validation(
                "expected patchScene proposal patch".to_owned(),
            ));
        };

        let (collection_id, default_scene_id) = match resource_kind {
            ResourceKind::Collection => (resource_id.to_owned(), scene_id.clone()),
            ResourceKind::Scene => (
                self.find_collection_id_for_scene(resource_id)?,
                scene_id.clone().or_else(|| Some(resource_id.to_owned())),
            ),
            other => {
                return Err(WorkflowError::Validation(format!(
                    "cannot apply scene proposal patch to resource kind {other:?}"
                )));
            }
        };

        let stored = self.get_collection(principal, &collection_id)?;
        let mut collection = stored.collection;
        if let Some(new_col_title) = collection_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            new_col_title.clone_into(&mut collection.title);
        }

        let has_scene_edits = title.is_some()
            || sections.is_some()
            || positive.is_some()
            || add_tokens.is_some()
            || remove_tokens.is_some()
            || negative.is_some()
            || add_negative.is_some();

        if has_scene_edits {
            let target_scene_idx = default_scene_id
                .as_deref()
                .and_then(|sid| collection.scenes.iter().position(|s| s.id == sid))
                .or_else(|| {
                    collection
                        .active_scene_id
                        .as_deref()
                        .and_then(|sid| collection.scenes.iter().position(|s| s.id == sid))
                })
                .or_else(|| (!collection.scenes.is_empty()).then_some(0))
                .ok_or_else(|| {
                    WorkflowError::NotFound(format!("scene in collection '{}'", collection.id))
                })?;

            apply_scene_edits(&mut collection.scenes[target_scene_idx], patch);
        }

        self.put_collection(principal, &collection, Some(&stored.revision), false)
    }
}

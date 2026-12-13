use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use workbench_assets::studio_media::{
    ext_for_mime, extract_png_text_chunks, metadata_response_from_png_chunks, mime_for_rel_path,
    split_rel_media_path, validate_safe_rel_path,
};
use workbench_auth::AuthService;
use workbench_contracts::{
    AgentCapability, AssetSummary, DeleteMediaFileResponse, Principal, StageOutputPayload,
    StageOutputResponse, StudioMediaItem, StudioMediaListResponse, StudioMediaMetadataResponse,
    StudioMediaModelsResponse, StudioModelOption, SyncMediaPayload, SyncMediaResponse,
    UploadMediaResponse, VisionImportPayload,
};
use workbench_platform::config::{ConfigRegistry, ModelSpec};
use workbench_platform::files::validate_sha256;

use crate::error::GenerationError;
use crate::service::GenerationService;

#[derive(Debug, Clone)]
pub struct ListStudioMediaParams {
    pub scope: String,
    pub q: String,
    pub offset: usize,
    pub limit: Option<usize>,
    pub source: String,
    pub instance: Option<String>,
}

fn require_media_read(principal: &Principal) -> Result<(), GenerationError> {
    if principal.is_owner()
        || principal.has_capability(AgentCapability::AssetRead)
        || principal.has_capability(AgentCapability::MetaRead)
    {
        Ok(())
    } else {
        Err(GenerationError::Auth(workbench_auth::AuthError::Forbidden(
            "Agent lacks AssetRead capability".to_owned(),
        )))
    }
}

fn resolve_timeout(key: &str, fallback_secs: u64) -> Duration {
    ConfigRegistry::embedded()
        .ok()
        .map_or(Duration::from_secs(fallback_secs), |reg| {
            reg.resolve_duration_secs(key, None, fallback_secs)
        })
}

fn collect_remote_history_items(history: &Value, scope: &str, q: &str) -> Vec<StudioMediaItem> {
    let Some(entries) = history.as_object() else {
        return Vec::new();
    };
    let (query, want_scope) = (
        q.trim().to_ascii_lowercase(),
        scope.trim().to_ascii_lowercase(),
    );
    let mut seen = BTreeSet::new();
    let mut items = Vec::new();
    for entry in entries.values() {
        let Some(outputs) = entry.get("outputs").and_then(Value::as_object) else {
            continue;
        };
        for img in outputs
            .values()
            .filter_map(|o| o.get("images").and_then(Value::as_array))
            .flatten()
        {
            let Some(filename) = img
                .get("filename")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let img_type = img.get("type").and_then(Value::as_str).unwrap_or("output");
            if want_scope != "all" && !img_type.eq_ignore_ascii_case(&want_scope) {
                continue;
            }
            let sub = img
                .get("subfolder")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim_matches('/');
            let rel_path = if sub.is_empty() {
                filename.to_owned()
            } else {
                format!("{sub}/{filename}")
            };
            if !seen.insert(format!("{img_type}:{rel_path}")) {
                continue;
            }
            if !query.is_empty()
                && !rel_path.to_ascii_lowercase().contains(&query)
                && !filename.to_ascii_lowercase().contains(&query)
            {
                continue;
            }
            items.push(StudioMediaItem {
                name: filename.to_owned(),
                mime_type: mime_for_rel_path(&rel_path).to_owned(),
                path: Some(rel_path),
                sha256: None,
                source: "comfy".to_owned(),
                scope: img_type.to_owned(),
                width: 0,
                height: 0,
                updated_at: String::new(),
                media_url: None,
                thumb_url: None,
                is_nsfw: false,
                nsfw_verdict: None,
                redacted: false,
            });
        }
    }
    items
}

fn fetch_comfy_model_files(object_info: &Value, kind: &str) -> Vec<String> {
    let (node_type, field_name) = match kind.trim().to_ascii_lowercase().as_str() {
        "checkpoint" | "checkpoints" => ("CheckpointLoaderSimple", "ckpt_name"),
        "vae" => ("VAELoader", "vae_name"),
        "unet" | "diffusion" => ("UNETLoader", "unet_name"),
        "clip" | "text_encoder" => ("CLIPLoader", "clip_name"),
        _ => ("LoraLoader", "lora_name"),
    };
    object_info
        .pointer(&format!("/{node_type}/input/required/{field_name}/0"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn upload_field(doc: &Value, key: &str) -> Option<String> {
    doc.get(key).and_then(Value::as_str).map(ToOwned::to_owned)
}

impl GenerationService {
    pub async fn list_studio_media_images(
        &self,
        principal: &Principal,
        comfy_base_url: Option<&str>,
        params: &ListStudioMediaParams,
    ) -> Result<StudioMediaListResponse, GenerationError> {
        require_media_read(principal)?;
        let scope_norm = params.scope.trim().to_ascii_lowercase();
        if scope_norm != "output" && scope_norm != "input" {
            return Err(GenerationError::InvalidRequest(
                "scope must be 'output' or 'input'".to_owned(),
            ));
        }
        let source = params.source.trim().to_ascii_lowercase();
        let mut all_items = Vec::new();
        if matches!(source.as_str(), "all" | "stored") {
            all_items.extend(self.assets().list_stored_studio_media(
                principal,
                &params.scope,
                &params.q,
            )?);
        }
        if matches!(source.as_str(), "all" | "comfy")
            && principal.is_owner()
            && let Some(base_url) = comfy_base_url
            && let Ok(history) = self
                .comfy_client()
                .get_history(base_url, resolve_timeout("comfyHistoryTimeoutSecs", 15))
                .await
        {
            all_items.extend(collect_remote_history_items(
                &history,
                &params.scope,
                &params.q,
            ));
        }
        let total = all_items.len();
        let offset = params.offset.min(total);
        let limit = params.limit.unwrap_or(60).clamp(1, 500);
        let end = (offset + limit).min(total);
        Ok(StudioMediaListResponse {
            items: all_items[offset..end].to_vec(),
            total,
            offset,
            limit,
            has_more: end < total,
            scope: params.scope.clone(),
            source: params.source.clone(),
            instance_url: comfy_base_url.map(ToOwned::to_owned),
        })
    }

    pub async fn remote_studio_media_view(
        &self,
        principal: &Principal,
        comfy_base_url: &str,
        scope: &str,
        rel_path: &str,
    ) -> Result<(Vec<u8>, String), GenerationError> {
        AuthService::require_owner(principal)?;
        let clean_rel = validate_safe_rel_path(rel_path)?;
        let (subfolder, filename) = split_rel_media_path(&clean_rel);
        let image_type = match scope.trim().to_ascii_lowercase().as_str() {
            "output" => "output",
            "input" => "input",
            "temp" => "temp",
            other => {
                return Err(GenerationError::InvalidRequest(format!(
                    "unsupported media scope '{other}'"
                )));
            }
        };
        self.comfy_client()
            .download_view(comfy_base_url, &filename, &subfolder, image_type)
            .await
    }

    pub async fn get_studio_media_metadata(
        &self,
        principal: &Principal,
        comfy_base_url: Option<&str>,
        scope: &str,
        rel_path: &str,
        sha256: &str,
    ) -> Result<StudioMediaMetadataResponse, GenerationError> {
        if !sha256.trim().is_empty() {
            return Ok(self
                .assets()
                .get_stored_studio_media_metadata(principal, sha256)?);
        }
        AuthService::require_owner(principal)?;
        let base_url = comfy_base_url.ok_or_else(|| {
            GenerationError::InvalidRequest(
                "ComfyUI instance URL is required for remote metadata".to_owned(),
            )
        })?;
        let (bytes, _) = self
            .remote_studio_media_view(principal, base_url, scope, rel_path)
            .await?;
        Ok(metadata_response_from_png_chunks(
            None,
            extract_png_text_chunks(&bytes),
        ))
    }

    pub fn delete_studio_media_file(
        &self,
        principal: &Principal,
        local_comfy_dir: Option<&Path>,
        scope: &str,
        rel_path: &str,
        sha256: &str,
    ) -> Result<DeleteMediaFileResponse, GenerationError> {
        AuthService::require_owner(principal)?;
        if !sha256.trim().is_empty() {
            return Ok(self
                .assets()
                .delete_stored_studio_media(principal, sha256)?);
        }
        let clean_rel = validate_safe_rel_path(rel_path)?;
        let comfy_dir = local_comfy_dir.ok_or_else(|| {
            GenerationError::InvalidRequest("local ComfyUI directory is not configured".to_owned())
        })?;
        let folder = if scope.trim().eq_ignore_ascii_case("input") {
            "input"
        } else {
            "output"
        };
        let target = comfy_dir.join(folder).join(clean_rel);
        let deleted = if target.is_file() {
            fs::remove_file(&target)?;
            true
        } else {
            false
        };
        Ok(DeleteMediaFileResponse {
            ok: deleted,
            deleted,
        })
    }

    pub async fn stage_studio_output(
        &self,
        principal: &Principal,
        comfy_base_url: &str,
        payload: StageOutputPayload,
    ) -> Result<StageOutputResponse, GenerationError> {
        AuthService::require_owner(principal)?;
        let (bytes, mime, filename, sha256) = if let Some(sha) =
            payload.sha256.as_deref().filter(|s| !s.trim().is_empty())
        {
            let valid = validate_sha256(sha.trim())
                .map_err(|e| GenerationError::InvalidRequest(e.to_string()))?;
            let (b, m) = self.assets().read_bytes(principal, valid)?;
            let name = format!("{}.{}", &valid[..12.min(valid.len())], ext_for_mime(&m));
            (b, m, name, valid.to_owned())
        } else {
            let clean_rel = validate_safe_rel_path(payload.path.as_deref().unwrap_or_default())?;
            let (_, fname) = split_rel_media_path(&clean_rel);
            let scope = payload.scope.as_deref().unwrap_or("output");
            let (b, m) = self
                .remote_studio_media_view(principal, comfy_base_url, scope, &clean_rel)
                .await?;
            let imported = self.assets().import_bytes_async(b.clone()).await?;
            (b, m, fname, imported.sha256)
        };
        let signed = self
            .assets()
            .get_summary(principal, &sha256)
            .and_then(|s| self.assets().sign_summary(principal, s))
            .ok();
        let uploaded = self
            .comfy_client()
            .upload_image(
                comfy_base_url,
                &filename,
                bytes,
                &mime,
                "workbench_staged",
                true,
            )
            .await?;
        Ok(StageOutputResponse {
            ok: true,
            name: upload_field(&uploaded, "name").unwrap_or(filename),
            subfolder: upload_field(&uploaded, "subfolder")
                .unwrap_or_else(|| "workbench_staged".to_owned()),
            image_type: upload_field(&uploaded, "type").unwrap_or_else(|| "input".to_owned()),
            sha256,
            media_url: signed
                .as_ref()
                .and_then(|s| s.image_url.clone())
                .unwrap_or_default(),
            thumb_url: signed.and_then(|s| s.thumb_url).unwrap_or_default(),
        })
    }

    pub async fn upload_studio_media_bytes(
        &self,
        principal: &Principal,
        comfy_base_url: Option<&str>,
        bytes: Vec<u8>,
    ) -> Result<UploadMediaResponse, GenerationError> {
        AuthService::require_owner(principal)?;
        let summary = self.assets().import_bytes_async(bytes.clone()).await?;
        let signed = self.assets().sign_summary(principal, summary.clone())?;
        let fname = format!(
            "{}.{}",
            &summary.sha256[..12.min(summary.sha256.len())],
            ext_for_mime(&summary.mime_type)
        );
        let uploaded = if let Some(base_url) = comfy_base_url {
            self.comfy_client()
                .upload_image(base_url, &fname, bytes, &summary.mime_type, "", true)
                .await
                .ok()
        } else {
            None
        };
        Ok(UploadMediaResponse {
            ok: true,
            sha256: summary.sha256.clone(),
            media_url: signed.image_url.unwrap_or_default(),
            thumb_url: signed.thumb_url.unwrap_or_default(),
            asset: Some(summary),
            staged: uploaded.is_some(),
            name: uploaded.as_ref().and_then(|v| upload_field(v, "name")),
            subfolder: uploaded.as_ref().and_then(|v| upload_field(v, "subfolder")),
            image_type: uploaded.as_ref().and_then(|v| upload_field(v, "type")),
        })
    }

    pub async fn sync_studio_media(
        &self,
        principal: &Principal,
        comfy_base_url: &str,
        _req: SyncMediaPayload,
    ) -> Result<SyncMediaResponse, GenerationError> {
        AuthService::require_owner(principal)?;
        let history = self
            .comfy_client()
            .get_history(
                comfy_base_url,
                resolve_timeout("comfyHistoryTimeoutSecs", 15),
            )
            .await?;
        let items = collect_remote_history_items(&history, "output", "");
        let total = items.len();
        let mut sha256s = Vec::new();
        for item in items.into_iter().take(100) {
            let Some(rel_path) = item.path.as_deref() else {
                continue;
            };
            let (subfolder, filename) = split_rel_media_path(rel_path);
            if let Ok((bytes, _)) = self
                .comfy_client()
                .download_view(comfy_base_url, &filename, &subfolder, &item.scope)
                .await
                && let Ok(summary) = self.assets().import_bytes_async(bytes).await
            {
                sha256s.push(summary.sha256);
            }
        }
        Ok(SyncMediaResponse {
            ok: true,
            synced: sha256s.len(),
            total,
            sha256s,
        })
    }

    pub async fn import_studio_media_to_vision_asset(
        &self,
        principal: &Principal,
        comfy_base_url: Option<&str>,
        payload: &VisionImportPayload,
    ) -> Result<AssetSummary, GenerationError> {
        AuthService::require_owner(principal)?;
        let summary = if let Some(sha) = payload.sha256.as_deref().filter(|s| !s.trim().is_empty())
        {
            let valid = validate_sha256(sha.trim())
                .map_err(|e| GenerationError::InvalidRequest(e.to_string()))?;
            self.assets().get_summary(principal, valid)?
        } else {
            let base_url = comfy_base_url.ok_or_else(|| {
                GenerationError::InvalidRequest(
                    "ComfyUI instance URL is required when sha256 is absent".to_owned(),
                )
            })?;
            let rel = payload.path.as_deref().unwrap_or_default();
            let scope = payload.scope.as_deref().unwrap_or("output");
            let (bytes, _) = self
                .remote_studio_media_view(principal, base_url, scope, rel)
                .await?;
            self.assets().import_bytes_async(bytes).await?
        };
        self.assets().add_to_vision_workspace(&summary.sha256)?;
        Ok(self.assets().get_summary(principal, &summary.sha256)?)
    }

    pub async fn list_studio_media_models(
        &self,
        principal: &Principal,
        comfy_base_url: Option<&str>,
        manifest_models: &[ModelSpec],
        kind: &str,
        q: &str,
    ) -> Result<StudioMediaModelsResponse, GenerationError> {
        require_media_read(principal)?;
        let mut names = BTreeMap::new();
        let mut online = false;
        if let Some(base_url) = comfy_base_url
            && let Ok(obj_info) = self
                .comfy_client()
                .object_info_with_timeout(base_url, resolve_timeout("comfyHttpTimeoutSecs", 30))
                .await
        {
            online = true;
            for m in fetch_comfy_model_files(&obj_info, kind) {
                names.insert(m, "comfy");
            }
        }
        let want_kind = kind.trim().to_ascii_lowercase();
        for spec in manifest_models {
            let d = spec.dest.to_ascii_lowercase();
            let hit = match want_kind.as_str() {
                "checkpoint" | "checkpoints" => d.contains("checkpoint"),
                "vae" => d.contains("vae"),
                "lora" | "loras" => d.contains("lora"),
                _ => d.contains(&want_kind),
            };
            if hit {
                names.entry(spec.save_as.clone()).or_insert("manifest");
            }
        }
        let query = q.trim().to_ascii_lowercase();
        let items = names
            .into_iter()
            .filter(|(name, _)| query.is_empty() || name.to_ascii_lowercase().contains(&query))
            .map(|(name, source)| StudioModelOption {
                name,
                kind: kind.to_owned(),
                source: source.to_owned(),
            })
            .collect();
        Ok(StudioMediaModelsResponse {
            kind: kind.to_owned(),
            items,
            online,
        })
    }
}

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::Value;
use workbench_contracts::{
    AccessLevel, AddMediaToVisionResponse, AgentCapability, ApiError, DeleteMediaFileResponse,
    ErrorCode, MediaPolicy, Principal, ResourceKind, StageOutputPayload, StageOutputResponse,
    StudioMediaItem, StudioMediaListResponse, StudioMediaMetadataResponse,
    StudioMediaModelsResponse, StudioModelOption, SyncMediaPayload, SyncMediaResponse,
    UploadMediaResponse, VisionImportPayload,
};
use workbench_generation::extract_history_outputs;
use workbench_platform::files::validate_sha256;

use crate::AppServices;
use crate::job_access::{require_meta_read, require_owner};
use crate::studio_media_helpers::{
    build_remote_view_url, ext_for_mime, extract_comfy_model_names, extract_png_text_chunks,
    normalize_remote_view_scope, normalize_scope, split_rel_media_path, validate_safe_rel_path,
};

const SIGNED_TTL: Duration = Duration::from_mins(15);
const REMOTE_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone)]
pub struct ListStudioMediaParams {
    pub scope: String,
    pub q: String,
    pub offset: usize,
    pub limit: Option<usize>,
    pub source: String,
    pub instance: Option<String>,
}

impl AppServices {
    pub async fn list_studio_media_images(
        &self,
        principal: &Principal,
        params: ListStudioMediaParams,
    ) -> Result<StudioMediaListResponse, ApiError> {
        let scope_clean = normalize_scope(&params.scope)?;
        let source = params.source.trim().to_ascii_lowercase();
        let needle = params.q.trim().to_ascii_lowercase();
        let limit = params.limit.unwrap_or(60).clamp(1, 200);

        let mut items = Vec::new();
        if source == "all" || source == "stored" {
            self.collect_stored_media_items(principal, scope_clean, &needle, &mut items)?;
        }

        let mut active_instance_url = None;
        if principal.is_owner()
            && (source == "all" || source == "remote")
            && scope_clean == "output"
        {
            let (target, _) = self
                .resolve_comfy_target(principal, params.instance.as_deref())
                .await;
            active_instance_url = Some(target.url.clone());
            self.collect_remote_history_items(
                &target.url,
                params.instance.as_deref(),
                &needle,
                &mut items,
            )
            .await;
        }

        let total = items.len();
        let sliced: Vec<StudioMediaItem> =
            items.into_iter().skip(params.offset).take(limit).collect();
        let has_more = params.offset.saturating_add(sliced.len()) < total;

        Ok(StudioMediaListResponse {
            items: sliced,
            total,
            offset: params.offset,
            limit,
            has_more,
            scope: scope_clean.to_owned(),
            source,
            instance_url: principal
                .is_owner()
                .then_some(active_instance_url)
                .flatten(),
        })
    }

    pub async fn remote_studio_media_view(
        &self,
        principal: &Principal,
        scope: &str,
        path: &str,
        instance: Option<&str>,
    ) -> Result<(Vec<u8>, String), ApiError> {
        require_owner(principal)?;
        let clean_scope = normalize_remote_view_scope(scope)?;
        let (subfolder, filename) = split_rel_media_path(path)?;
        let (target, _) = self.resolve_comfy_target(principal, instance).await;
        self.generation
            .comfy_client()
            .download_view(&target.url, &filename, &subfolder, clean_scope)
            .await
            .map_err(|e| e.to_api_error())
    }

    pub async fn get_studio_media_metadata(
        &self,
        principal: &Principal,
        scope: &str,
        path: &str,
        sha256: &str,
        instance: Option<&str>,
    ) -> Result<StudioMediaMetadataResponse, ApiError> {
        require_owner(principal)?;
        let bytes = if !sha256.trim().is_empty() {
            let (raw, _) = self
                .assets
                .read_bytes_signed_async(sha256.trim().to_owned(), MediaPolicy::IncludeNsfw)
                .await
                .map_err(|e| e.to_api_error())?;
            raw
        } else if !path.trim().is_empty() {
            let clean_scope = normalize_scope(scope)?;
            let (subfolder, filename) = split_rel_media_path(path)?;
            let (target, _) = self.resolve_comfy_target(principal, instance).await;
            let (raw, _) = self
                .generation
                .comfy_client()
                .download_view(&target.url, &filename, &subfolder, clean_scope)
                .await
                .map_err(|e| e.to_api_error())?;
            raw
        } else {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "Either sha256 or path is required",
            ));
        };

        let raw_text = extract_png_text_chunks(&bytes);
        let prompt = raw_text
            .get("prompt")
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let workflow = raw_text
            .get("workflow")
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let parameters = raw_text.get("parameters").cloned();

        Ok(StudioMediaMetadataResponse {
            sha256: (!sha256.trim().is_empty()).then(|| sha256.trim().to_ascii_lowercase()),
            prompt,
            workflow,
            parameters,
            raw_text,
        })
    }

    pub fn delete_studio_media_file(
        &self,
        principal: &Principal,
        scope: &str,
        path: &str,
        sha256: &str,
    ) -> Result<DeleteMediaFileResponse, ApiError> {
        require_owner(principal)?;
        if !sha256.trim().is_empty() {
            let deleted = self
                .assets
                .delete_asset(sha256.trim())
                .map_err(|e| e.to_api_error())?;
            return Ok(DeleteMediaFileResponse { ok: true, deleted });
        }

        let clean_scope = normalize_scope(scope)?;
        let rel = validate_safe_rel_path(path)?;
        let Some(comfy_root) = self
            .local_overrides
            .local
            .comfy_root
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            return Err(ApiError::new(
                ErrorCode::NotFound,
                "Local ComfyUI root is not configured",
            ));
        };
        let base_dir = PathBuf::from(comfy_root).join(clean_scope);
        let target = base_dir.join(rel);
        if !target.is_file() {
            return Ok(DeleteMediaFileResponse {
                ok: true,
                deleted: false,
            });
        }
        let canon_base = base_dir
            .canonicalize()
            .map_err(|_| ApiError::new(ErrorCode::NotFound, "ComfyUI media directory not found"))?;
        let canon_target = target
            .canonicalize()
            .map_err(|_| ApiError::new(ErrorCode::NotFound, "Media file not found"))?;
        if !canon_target.starts_with(&canon_base) {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "Path escapes ComfyUI media directory",
            ));
        }
        fs::remove_file(canon_target).map_err(|err| {
            ApiError::new(
                ErrorCode::BadRequest,
                format!("Failed to delete file: {err}"),
            )
        })?;
        Ok(DeleteMediaFileResponse {
            ok: true,
            deleted: true,
        })
    }

    pub async fn stage_studio_output(
        &self,
        principal: &Principal,
        payload: StageOutputPayload,
    ) -> Result<StageOutputResponse, ApiError> {
        if !principal.is_owner() && !principal.has_capability(AgentCapability::RunSubmit) {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "Agent lacks RunSubmit capability",
            ));
        }

        let (sha256, bytes, mime, policy) = if let Some(raw_sha) = payload
            .sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let valid_sha = validate_sha256(raw_sha).map_err(|e| e.to_api_error())?;
            let scope = self
                .auth
                .check_access(principal, ResourceKind::Asset, valid_sha, AccessLevel::Read)
                .map_err(|e| e.to_api_error())?;
            let (bytes, mime) = self
                .assets
                .read_bytes_signed_async(valid_sha.to_owned(), scope.media_policy)
                .await
                .map_err(|e| e.to_api_error())?;
            (valid_sha.to_owned(), bytes, mime, scope.media_policy)
        } else {
            require_owner(principal)?;
            let scope = normalize_scope(payload.scope.as_deref().unwrap_or("output"))?;
            let raw_path = payload
                .path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    ApiError::new(ErrorCode::BadRequest, "Either sha256 or path is required")
                })?;
            let (subfolder, filename) = split_rel_media_path(raw_path)?;
            let (src, _) = self
                .resolve_comfy_target(principal, payload.instance.as_deref())
                .await;
            let (bytes, mime) = self
                .generation
                .comfy_client()
                .download_view(&src.url, &filename, &subfolder, scope)
                .await
                .map_err(|e| e.to_api_error())?;
            let imported = self
                .assets
                .import_bytes_async(bytes.clone())
                .await
                .map_err(|e| e.to_api_error())?;
            (imported.sha256, bytes, mime, MediaPolicy::IncludeNsfw)
        };

        let target = self
            .resolve_agent_scoped_target(
                principal,
                payload
                    .target_instance
                    .as_deref()
                    .or(payload.instance.as_deref()),
            )
            .await?;
        let ext = ext_for_mime(&mime);
        let filename = format!("wb_{}.{ext}", &sha256[..16.min(sha256.len())]);
        let uploaded = self
            .generation
            .comfy_client()
            .upload_image(&target.url, &filename, bytes, &mime, "", true)
            .await
            .map_err(|e| e.to_api_error())?;

        let urls = self
            .signer
            .sign_asset_urls(&sha256, policy, SIGNED_TTL, false)
            .map_err(|e| e.to_api_error())?;

        Ok(StageOutputResponse {
            ok: true,
            name: uploaded
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&filename)
                .to_owned(),
            subfolder: uploaded
                .get("subfolder")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            image_type: uploaded
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("input")
                .to_owned(),
            sha256,
            media_url: urls.blob_url,
            thumb_url: urls.thumb_url,
        })
    }

    pub async fn upload_studio_media_bytes(
        &self,
        principal: &Principal,
        body: Vec<u8>,
        instance: Option<&str>,
    ) -> Result<UploadMediaResponse, ApiError> {
        require_owner(principal)?;
        if body.is_empty() {
            return Err(ApiError::new(ErrorCode::BadRequest, "Empty upload payload"));
        }
        let summary = self
            .assets
            .import_bytes_async(body.clone())
            .await
            .map_err(|e| e.to_api_error())?;
        let ext = ext_for_mime(&summary.mime_type);
        let filename = format!(
            "wb_{}.{ext}",
            &summary.sha256[..16.min(summary.sha256.len())]
        );
        let (target, _) = self.resolve_comfy_target(principal, instance).await;
        let uploaded = self
            .generation
            .comfy_client()
            .upload_image(&target.url, &filename, body, &summary.mime_type, "", true)
            .await
            .ok();

        let urls = self
            .signer
            .sign_asset_urls(&summary.sha256, MediaPolicy::IncludeNsfw, SIGNED_TTL, false)
            .map_err(|e| e.to_api_error())?;

        let name = uploaded
            .as_ref()
            .and_then(|v| v.get("name"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let subfolder = uploaded
            .as_ref()
            .and_then(|v| v.get("subfolder"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let image_type = uploaded
            .as_ref()
            .and_then(|v| v.get("type"))
            .and_then(Value::as_str)
            .map(str::to_owned);

        Ok(UploadMediaResponse {
            ok: true,
            sha256: summary.sha256.clone(),
            asset: Some(summary),
            staged: uploaded.is_some(),
            name,
            subfolder,
            image_type,
            media_url: urls.blob_url,
            thumb_url: urls.thumb_url,
        })
    }

    /// Syncs remote ComfyUI history outputs into the local content-addressed asset vault.
    /// Enforces both non-Owner local-only restriction AND `ComfyClient::get_history`
    /// loopback validation (preventing SSRF).
    pub async fn sync_studio_media(
        &self,
        principal: &Principal,
        payload: SyncMediaPayload,
    ) -> Result<SyncMediaResponse, ApiError> {
        if !principal.is_owner() && !principal.has_capability(AgentCapability::RunSubmit) {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "Owner or RunSubmit capability required to sync outputs",
            ));
        }
        let target = self
            .resolve_agent_scoped_target(principal, payload.instance.as_deref())
            .await?;
        let history = self
            .generation
            .comfy_client()
            .get_history(&target.url, Duration::from_secs(10))
            .await
            .map_err(|e| e.to_api_error())?;

        let mut synced_shas = Vec::new();
        let mut seen = 0_usize;
        if let Value::Object(entries) = history {
            for entry in entries.values() {
                for out in extract_history_outputs(entry) {
                    seen += 1;
                    if let Ok((bytes, _)) = self
                        .generation
                        .comfy_client()
                        .download_view(&target.url, &out.filename, &out.subfolder, &out.image_type)
                        .await
                        && let Ok(summary) = self.assets.import_bytes_async(bytes).await
                    {
                        synced_shas.push(summary.sha256);
                    }
                }
            }
        }

        Ok(SyncMediaResponse {
            ok: true,
            synced: synced_shas.len(),
            total: seen,
            sha256s: synced_shas,
        })
    }

    pub async fn add_studio_media_to_vision(
        &self,
        principal: &Principal,
        payload: VisionImportPayload,
    ) -> Result<AddMediaToVisionResponse, ApiError> {
        require_owner(principal)?;
        let sha = if let Some(raw_sha) = payload
            .sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let valid_sha = validate_sha256(raw_sha).map_err(|e| e.to_api_error())?;
            let _ = self
                .assets
                .get_summary(&Principal::Owner, valid_sha)
                .map_err(|e| e.to_api_error())?;
            valid_sha.to_owned()
        } else if let Some(raw_path) = payload
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let scope = normalize_scope(payload.scope.as_deref().unwrap_or("output"))?;
            let (subfolder, filename) = split_rel_media_path(raw_path)?;
            let (target, _) = self
                .resolve_comfy_target(principal, payload.instance.as_deref())
                .await;
            let (bytes, _) = self
                .generation
                .comfy_client()
                .download_view(&target.url, &filename, &subfolder, scope)
                .await
                .map_err(|e| e.to_api_error())?;
            self.assets
                .import_bytes_async(bytes)
                .await
                .map_err(|e| e.to_api_error())?
                .sha256
        } else {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "Either sha256 or path is required",
            ));
        };

        self.assets
            .add_to_vision_workspace(&sha)
            .map_err(|e| e.to_api_error())?;
        let summary = self
            .assets
            .get_summary(&Principal::Owner, &sha)
            .map_err(|e| e.to_api_error())?;
        let signed = self
            .assets
            .sign_summary(&Principal::Owner, summary)
            .map_err(|e| e.to_api_error())?;
        Ok(AddMediaToVisionResponse { asset: signed })
    }

    pub async fn list_studio_media_models(
        &self,
        principal: &Principal,
        raw_kind: &str,
        q: &str,
        instance: Option<&str>,
    ) -> Result<StudioMediaModelsResponse, ApiError> {
        require_meta_read(principal)?;
        let kind = match raw_kind.trim().to_ascii_lowercase().as_str() {
            "lora" | "loras" => "lora",
            "checkpoint" | "checkpoints" => "checkpoint",
            other => {
                return Err(ApiError::new(
                    ErrorCode::BadRequest,
                    format!("invalid model kind '{other}': expected 'lora' or 'checkpoint'"),
                ));
            }
        };
        let needle = q.trim().to_ascii_lowercase();
        let target = self
            .resolve_agent_scoped_target(principal, instance)
            .await?;

        let mut names = BTreeSet::new();
        let mut online = false;
        if let Ok(object_info) = self
            .generation
            .comfy_client()
            .object_info(&target.url)
            .await
        {
            online = true;
            extract_comfy_model_names(&object_info, kind, &mut names);
        } else {
            let sub_dest = if kind == "lora" {
                "loras"
            } else {
                "checkpoints"
            };
            for model in &self.manifest.models {
                if model.dest.eq_ignore_ascii_case(sub_dest) {
                    names.insert(model.save_as.clone());
                }
            }
        }

        let items: Vec<StudioModelOption> = names
            .into_iter()
            .filter(|name| needle.is_empty() || name.to_ascii_lowercase().contains(&needle))
            .map(|name| StudioModelOption {
                name,
                kind: kind.to_owned(),
                source: if online { "comfy" } else { "manifest" }.to_owned(),
            })
            .collect();

        Ok(StudioMediaModelsResponse {
            kind: kind.to_owned(),
            items,
            online,
        })
    }

    fn collect_stored_media_items(
        &self,
        principal: &Principal,
        scope_clean: &str,
        needle: &str,
        out: &mut Vec<StudioMediaItem>,
    ) -> Result<(), ApiError> {
        let filtered: Vec<_> = self
            .assets
            .list_summaries(principal, false)
            .map_err(|e| e.to_api_error())?
            .into_iter()
            .filter(|a| needle.is_empty() || a.sha256.to_ascii_lowercase().contains(needle))
            .collect();
        let signed_items = self
            .assets
            .sign_summaries(principal, filtered)
            .map_err(|e| e.to_api_error())?;

        for signed in signed_items {
            let asset = signed.summary;
            let is_nsfw = asset.nsfw.as_ref().is_some_and(|v| v.is_nsfw);
            let can_view = signed.image_url.is_some();
            let short = &asset.sha256[..12.min(asset.sha256.len())];
            let ext = ext_for_mime(&asset.mime_type);
            out.push(StudioMediaItem {
                source: "stored".to_owned(),
                scope: scope_clean.to_owned(),
                name: format!("{short}.{ext}"),
                path: None,
                sha256: Some(asset.sha256),
                width: asset.width,
                height: asset.height,
                mime_type: asset.mime_type,
                is_nsfw,
                redacted: !can_view,
                media_url: signed.image_url,
                thumb_url: signed.thumb_url,
                updated_at: asset.updated_at.to_rfc3339(),
            });
        }
        Ok(())
    }

    async fn collect_remote_history_items(
        &self,
        base_url: &str,
        requested_instance: Option<&str>,
        needle: &str,
        out: &mut Vec<StudioMediaItem>,
    ) {
        let Ok(Value::Object(map)) = self
            .generation
            .comfy_client()
            .get_history(base_url, REMOTE_PROBE_TIMEOUT)
            .await
        else {
            return;
        };
        let mut seen = BTreeSet::new();
        for entry in map.values() {
            for output in extract_history_outputs(entry) {
                let rel = if output.subfolder.is_empty() {
                    output.filename.clone()
                } else {
                    format!("{}/{}", output.subfolder, output.filename)
                };
                if !seen.insert(rel.clone()) {
                    continue;
                }
                if !needle.is_empty() && !rel.to_ascii_lowercase().contains(needle) {
                    continue;
                }
                let view_url = build_remote_view_url(&output.image_type, &rel, requested_instance);
                out.push(StudioMediaItem {
                    source: "remote".to_owned(),
                    scope: output.image_type,
                    name: output.filename,
                    path: Some(rel),
                    sha256: None,
                    width: 0,
                    height: 0,
                    mime_type: "image/png".to_owned(),
                    is_nsfw: false,
                    redacted: false,
                    media_url: Some(view_url.clone()),
                    thumb_url: Some(view_url),
                    updated_at: chrono::Utc::now().to_rfc3339(),
                });
            }
        }
    }
}

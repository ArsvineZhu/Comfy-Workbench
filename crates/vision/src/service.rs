use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use tokio_util::sync::CancellationToken;
use workbench_assets::AssetService;
use workbench_auth::AuthService;
use workbench_compute::ColabRemoteOps;
use workbench_contracts::{
    AccessLevel, AssetNsfwVerdict, AssetPalette, CharacterColorDto, CvExtractCharacterColorsParams,
    MediaPolicy, Principal, ResourceKind, VisionAnalysisResult, VisionAnalyzeRequest,
    VisionDetectWatermarksParams, VisionOklabParams, VisionSubjectMaskParams, VisionTagParams,
    WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_dictionary::DictionaryIndex;
use workbench_models::ModelService;
use workbench_platform::files::{atomic_replace_file, mask_path, validate_sha256};
use workbench_platform::store::StudioStore;

use crate::cloud::run_cloud_vision_batch;
use crate::error::VisionError;
use crate::nsfw_eval::evaluate_tags_nsfw;
use crate::store_ops::{
    dismiss_watermark_candidates, ensure_asset_exists, load_asset_tags, load_character_colors,
    load_nsfw_verdict, replace_asset_tags, save_character_colors, save_watermark_candidates,
    save_watermark_regions, upsert_asset_palette, validate_watermark_regions,
};
use crate::workers::VisionWorkerOps;

pub const MODEL_PIXAI_ONNX: &str = "pixai_onnx";
pub const MODEL_PIXAI_CONFIG: &str = "pixai_config";
pub const MODEL_U2NET: &str = "u2net";
pub const MODEL_WATERMARK_DETECTOR: &str = "watermark_detector";
const DEFAULT_RAW_THRESHOLD: f64 = 0.10;

#[derive(Clone)]
pub struct VisionService {
    data_dir: PathBuf,
    store: StudioStore,
    auth: AuthService,
    assets: AssetService,
    models: ModelService,
    dictionary: Arc<RwLock<DictionaryIndex>>,
    workers: Arc<dyn VisionWorkerOps>,
    colab: Option<Arc<dyn ColabRemoteOps>>,
}

impl VisionService {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        data_dir: impl Into<PathBuf>,
        store: StudioStore,
        auth: AuthService,
        assets: AssetService,
        models: ModelService,
        dictionary: Arc<RwLock<DictionaryIndex>>,
        workers: Arc<dyn VisionWorkerOps>,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            store,
            auth,
            assets,
            models,
            dictionary,
            workers,
            colab: None,
        }
    }

    pub fn with_colab(mut self, colab: Arc<dyn ColabRemoteOps>) -> Self {
        self.colab = Some(colab);
        self
    }

    pub(crate) fn store(&self) -> &StudioStore {
        &self.store
    }
    pub(crate) fn auth(&self) -> &AuthService {
        &self.auth
    }
    pub(crate) fn assets(&self) -> &AssetService {
        &self.assets
    }
    pub(crate) fn models(&self) -> &ModelService {
        &self.models
    }
    pub(crate) fn workers(&self) -> &Arc<dyn VisionWorkerOps> {
        &self.workers
    }

    pub(crate) fn read_dictionary(
        &self,
    ) -> Result<std::sync::RwLockReadGuard<'_, DictionaryIndex>, VisionError> {
        self.dictionary
            .read()
            .map_err(|_| VisionError::Internal("dictionary lock poisoned".to_owned()))
    }

    fn require_local_model(&self, model_id: &str) -> Result<String, VisionError> {
        let path = self
            .models
            .resolve_local_path(model_id)
            .ok_or_else(|| VisionError::ModelMissing(model_id.to_owned()))?;
        Ok(path.to_string_lossy().into_owned())
    }

    pub(crate) fn authorize_asset<'a>(
        &self,
        principal: &Principal,
        sha256: &'a str,
        level: AccessLevel,
    ) -> Result<(&'a str, bool, MediaPolicy), VisionError> {
        let valid_sha = validate_sha256(sha256)?;
        let scope = self
            .auth
            .check_access(principal, ResourceKind::Asset, valid_sha, level)?;
        ensure_asset_exists(&self.store, valid_sha)?;
        Ok((valid_sha, scope.is_owner, scope.media_policy))
    }

    fn resolve_existing_blob(&self, valid_sha: &str) -> Result<String, VisionError> {
        let image_path = self.assets.blob_disk_path(valid_sha)?;
        if !image_path.is_file() {
            return Err(VisionError::NotFound(valid_sha.to_owned()));
        }
        Ok(image_path.to_string_lossy().into_owned())
    }

    /// Analyze an asset via local Python workers (or optional Colab cloud fallback),
    /// persist tags/palettes/colors/watermarks/NSFW verdict in SQLite, and enforce
    /// `&Principal` + `MediaPolicy` redaction.
    pub async fn analyze_asset(
        &self,
        principal: &Principal,
        sha256: &str,
        req: &VisionAnalyzeRequest,
        cancel: CancellationToken,
    ) -> Result<VisionAnalysisResult, VisionError> {
        let (valid_sha, is_owner, media_policy) =
            self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        let image_path_str = self.resolve_existing_blob(valid_sha)?;

        let (used_cloud, tagged_via_cloud, palette_via_cloud) = self
            .maybe_run_cloud(valid_sha, &image_path_str, req, cancel.clone())
            .await?;

        if req.tag && !tagged_via_cloud {
            self.run_local_tag(
                valid_sha,
                &image_path_str,
                req.raw_threshold,
                cancel.clone(),
            )
            .await?;
        }
        if req.palette && !palette_via_cloud {
            let _ = self
                .run_local_palette(
                    valid_sha,
                    &image_path_str,
                    req.use_subject_mask,
                    None,
                    req.color_count,
                    cancel.clone(),
                )
                .await?;
        }
        if req.character_colors {
            let _ = self
                .run_local_character_colors(
                    valid_sha,
                    &image_path_str,
                    req.color_count,
                    cancel.clone(),
                )
                .await?;
        }
        if req.watermarks {
            let _ = self
                .run_local_watermarks(valid_sha, &image_path_str, req.watermark_threshold, cancel)
                .await?;
        }

        self.load_analysis_result(valid_sha, is_owner, media_policy, used_cloud)
    }

    async fn maybe_run_cloud(
        &self,
        valid_sha: &str,
        image_path_str: &str,
        req: &VisionAnalyzeRequest,
        cancel: CancellationToken,
    ) -> Result<(bool, bool, bool), VisionError> {
        if !(req.prefer_cloud && (req.tag || req.palette)) {
            return Ok((false, false, false));
        }
        let Some(ref colab) = self.colab else {
            return Ok((false, false, false));
        };
        let batch_res = match run_cloud_vision_batch(
            colab,
            &self.models,
            &self.data_dir,
            valid_sha,
            image_path_str,
            req,
            cancel.clone(),
        )
        .await
        {
            Ok(res) => res,
            Err(err) if err.is_cancelled() || cancel.is_cancelled() => {
                return Err(VisionError::Cancelled);
            }
            Err(_) => return Ok((false, false, false)),
        };

        let mut tagged = false;
        let mut paletted = false;
        if let Some(item) = batch_res.results.get(valid_sha) {
            if req.tag {
                self.persist_categories_and_nsfw(valid_sha, &item.categories)?;
                tagged = true;
            }
            if req.palette
                && let Some(ref pal) = item.palette
            {
                let _ = upsert_asset_palette(&self.store, valid_sha, pal)?;
                paletted = true;
            }
            if let Some(ref src_str) = item.mask_path {
                let src = Path::new(src_str);
                let dest = mask_path(&self.data_dir, valid_sha)?;
                if src != dest.as_path() && src.is_file() {
                    atomic_replace_file(src, &dest)
                        .map_err(workbench_platform::files::FileError::Io)?;
                }
            }
        }
        Ok((true, tagged, paletted))
    }

    async fn run_local_tag(
        &self,
        sha256: &str,
        image_path: &str,
        raw_threshold: Option<f64>,
        cancel: CancellationToken,
    ) -> Result<(), VisionError> {
        let model_path = self.require_local_model(MODEL_PIXAI_ONNX)?;
        let config_path = self.require_local_model(MODEL_PIXAI_CONFIG)?;
        let tag_res = self
            .workers
            .tag(
                VisionTagParams {
                    image_path: image_path.to_owned(),
                    model_path,
                    config_path,
                    raw_threshold: Some(raw_threshold.unwrap_or(DEFAULT_RAW_THRESHOLD)),
                    prefer_gpu: Some(false),
                    allow_directml: Some(false),
                },
                cancel,
            )
            .await?;
        let _ = self.persist_categories_and_nsfw(sha256, &tag_res.categories)?;
        Ok(())
    }

    async fn run_local_character_colors(
        &self,
        sha256: &str,
        image_path: &str,
        max_colors: Option<u32>,
        cancel: CancellationToken,
    ) -> Result<Vec<CharacterColorDto>, VisionError> {
        let result = self
            .workers
            .extract_character_colors(
                CvExtractCharacterColorsParams {
                    image_path: image_path.to_owned(),
                    max_colors,
                },
                cancel,
            )
            .await?;
        save_character_colors(&self.store, sha256, &result.colors)
    }

    async fn run_local_watermarks(
        &self,
        sha256: &str,
        image_path: &str,
        threshold: Option<f64>,
        cancel: CancellationToken,
    ) -> Result<Vec<WatermarkCandidateDto>, VisionError> {
        let wm_model = self.require_local_model(MODEL_WATERMARK_DETECTOR)?;
        let res = self
            .workers
            .detect_watermarks(
                VisionDetectWatermarksParams {
                    image_path: image_path.to_owned(),
                    model_path: wm_model,
                    threshold,
                    prefer_gpu: Some(false),
                    allow_directml: Some(false),
                },
                cancel,
            )
            .await?;
        let candidates: Vec<WatermarkCandidateDto> = res
            .boxes
            .into_iter()
            .map(|b| WatermarkCandidateDto {
                x: b.x,
                y: b.y,
                w: b.w,
                h: b.h,
                confidence: b.confidence,
            })
            .collect();
        save_watermark_candidates(&self.store, sha256, &candidates)?;
        Ok(candidates)
    }

    pub(crate) fn persist_categories_and_nsfw(
        &self,
        sha256: &str,
        categories: &BTreeMap<String, BTreeMap<String, f64>>,
    ) -> Result<Option<AssetNsfwVerdict>, VisionError> {
        let mut flat = Vec::new();
        for (cat, map) in categories {
            for (tag, score) in map {
                flat.push((cat.clone(), tag.clone(), *score));
            }
        }
        replace_asset_tags(&self.store, sha256, &flat)?;
        if let Some(eval) = evaluate_tags_nsfw(&flat) {
            let verdict = self.assets.set_nsfw_verdict(
                sha256,
                eval.is_nsfw,
                eval.level,
                eval.score,
                eval.source,
            )?;
            return Ok(Some(verdict));
        }
        Ok(None)
    }

    async fn run_local_palette(
        &self,
        sha256: &str,
        image_path: &str,
        use_subject_mask: bool,
        threshold: Option<f64>,
        color_count: Option<u32>,
        cancel: CancellationToken,
    ) -> Result<AssetPalette, VisionError> {
        let mask_opt = if use_subject_mask {
            let mpath = mask_path(&self.data_dir, sha256)?;
            if !mpath.is_file() {
                let u2net_path = self.require_local_model(MODEL_U2NET)?;
                let _ = self
                    .workers
                    .subject_mask(
                        VisionSubjectMaskParams {
                            image_path: image_path.to_owned(),
                            model_path: u2net_path,
                            output_mask_path: mpath.to_string_lossy().into_owned(),
                        },
                        cancel.clone(),
                    )
                    .await?;
            }
            Some(mpath.to_string_lossy().into_owned())
        } else {
            None
        };

        let oklab = self
            .workers
            .oklab(
                VisionOklabParams {
                    image_path: image_path.to_owned(),
                    mask_path: mask_opt,
                    threshold,
                    color_count,
                },
                cancel,
            )
            .await?;
        upsert_asset_palette(&self.store, sha256, &oklab)
    }

    /// Recompute Oklab palette, reusing cached `assets/masks/{sha}.png` when present.
    pub async fn recompute_palette(
        &self,
        principal: &Principal,
        sha256: &str,
        use_subject_mask: bool,
        threshold: Option<f64>,
        color_count: Option<u32>,
        cancel: CancellationToken,
    ) -> Result<AssetPalette, VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        let image_path = self.resolve_existing_blob(valid_sha)?;
        self.run_local_palette(
            valid_sha,
            &image_path,
            use_subject_mask,
            threshold,
            color_count,
            cancel,
        )
        .await
    }

    pub async fn extract_character_colors(
        &self,
        principal: &Principal,
        sha256: &str,
        reuse_cached: bool,
        max_colors: Option<u32>,
        cancel: CancellationToken,
    ) -> Result<Vec<CharacterColorDto>, VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        if reuse_cached && let Some(cached) = load_character_colors(&self.store, valid_sha)? {
            return Ok(cached);
        }
        let image_path = self.resolve_existing_blob(valid_sha)?;
        self.run_local_character_colors(valid_sha, &image_path, max_colors, cancel)
            .await
    }

    pub async fn detect_watermarks(
        &self,
        principal: &Principal,
        sha256: &str,
        threshold: Option<f64>,
        cancel: CancellationToken,
    ) -> Result<Vec<WatermarkCandidateDto>, VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        let image_path = self.resolve_existing_blob(valid_sha)?;
        self.run_local_watermarks(valid_sha, &image_path, threshold, cancel)
            .await
    }

    /// Return a cached `media_nsfw_cache` verdict or derive and persist one from stored `asset_tags`.
    pub fn resolve_cached_or_tag_nsfw(
        &self,
        sha256: &str,
    ) -> Result<Option<AssetNsfwVerdict>, VisionError> {
        let valid_sha = validate_sha256(sha256)?;
        if let Some(verdict) = load_nsfw_verdict(&self.store, valid_sha)? {
            return Ok(Some(verdict));
        }
        let existing_tags = load_asset_tags(&self.store, valid_sha)?;
        if existing_tags.is_empty() {
            return Ok(None);
        }
        let flat: Vec<(String, String, f64)> = existing_tags
            .into_iter()
            .map(|t| (t.category, t.tag, t.score))
            .collect();
        if let Some(eval) = evaluate_tags_nsfw(&flat) {
            let verdict = self.assets.set_nsfw_verdict(
                valid_sha,
                eval.is_nsfw,
                eval.level,
                eval.score,
                eval.source,
            )?;
            return Ok(Some(verdict));
        }
        Ok(None)
    }

    pub fn save_watermark_regions(
        &self,
        principal: &Principal,
        sha256: &str,
        regions: &[WatermarkRegionRect],
    ) -> Result<Vec<WatermarkRegionRect>, VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Propose)?;
        validate_watermark_regions(regions)?;
        save_watermark_regions(&self.store, valid_sha, regions)?;
        Ok(regions.to_vec())
    }

    pub fn dismiss_watermark_candidates(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<(), VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Propose)?;
        dismiss_watermark_candidates(&self.store, valid_sha)
    }
}

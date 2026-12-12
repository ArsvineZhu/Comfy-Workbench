use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabCallOptions, ColabRemoteOps, ComputeError, LogCallback};
use workbench_contracts::{
    AccessLevel, ColabVisionBatchItem, ColabVisionBatchParams, ColabVisionBatchResult,
    ComputeReceipt, Principal, VisionAnalyzeRequest, VisionComputeMode,
};
use workbench_models::ModelService;
use workbench_platform::files::{atomic_replace_file, mask_path};

use crate::error::VisionError;
use crate::service::VisionService;
use crate::store_ops::upsert_asset_palette;

pub(crate) fn build_cloud_model_specs(
    models: &ModelService,
) -> BTreeMap<String, Vec<Option<String>>> {
    let mut specs = BTreeMap::new();
    for (id, spec) in models.manifest().all_vision_models() {
        specs.insert(id, vec![Some(spec.path), Some(spec.url), spec.sha256]);
    }
    specs
}

const DEFAULT_CLOUD_RAW_THRESHOLD: f64 = 0.10;

pub(crate) async fn run_cloud_vision_batch_items(
    colab: &Arc<dyn ColabRemoteOps>,
    models: &ModelService,
    data_dir: &Path,
    items: Vec<ColabVisionBatchItem>,
    req: &VisionAnalyzeRequest,
    on_log: Option<LogCallback>,
    cancel: CancellationToken,
) -> Result<ColabVisionBatchResult, VisionError> {
    let mask_dir = data_dir.join("assets").join("masks");
    let params = ColabVisionBatchParams {
        items,
        model_specs: build_cloud_model_specs(models),
        session: None,
        raw_threshold: Some(req.raw_threshold.unwrap_or(DEFAULT_CLOUD_RAW_THRESHOLD)),
        with_palette: Some(req.palette),
        threshold: None,
        color_count: req.color_count,
        use_subject_mask: Some(req.use_subject_mask),
        output_mask_dir: Some(mask_dir.to_string_lossy().into_owned()),
    };
    let opts = ColabCallOptions {
        cancel,
        on_prompt: None,
        on_log,
    };
    Ok(colab.vision_batch(params, opts).await?)
}

pub(crate) async fn run_cloud_vision_batch(
    colab: &Arc<dyn ColabRemoteOps>,
    models: &ModelService,
    data_dir: &Path,
    sha256: &str,
    image_path: &str,
    req: &VisionAnalyzeRequest,
    cancel: CancellationToken,
) -> Result<ColabVisionBatchResult, VisionError> {
    run_cloud_vision_batch_items(
        colab,
        models,
        data_dir,
        vec![ColabVisionBatchItem {
            id: sha256.to_owned(),
            image_path: image_path.to_owned(),
        }],
        req,
        None,
        cancel,
    )
    .await
}

impl VisionService {
    pub(crate) async fn maybe_run_cloud(
        &self,
        valid_sha: &str,
        image_path_str: &str,
        req: &VisionAnalyzeRequest,
        cancel: CancellationToken,
    ) -> Result<(bool, bool, bool, ComputeReceipt), VisionError> {
        let local = |reason: Option<String>| ComputeReceipt {
            backend: "local".to_owned(),
            session: None,
            fallback_reason: reason,
        };
        if req.compute_mode == VisionComputeMode::Local || !(req.tag || req.palette) {
            return Ok((false, false, false, local(None)));
        }
        let Some(colab) = self.colab() else {
            if req.compute_mode == VisionComputeMode::Cloud {
                return Err(VisionError::Compute(ComputeError::InvalidInput(
                    "Cloud vision compute selected, but Colab remote ops are unavailable"
                        .to_owned(),
                )));
            }
            return Ok((
                false,
                false,
                false,
                local(Some("Colab remote ops unavailable".to_owned())),
            ));
        };
        let batch_res = match run_cloud_vision_batch(
            colab,
            self.models(),
            self.data_dir(),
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
            Err(err) if req.compute_mode == VisionComputeMode::Cloud => {
                return Err(err);
            }
            Err(err) => return Ok((false, false, false, local(Some(err.to_string())))),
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
                let _ = upsert_asset_palette(self.store(), valid_sha, pal)?;
                paletted = true;
            }
            if let Some(ref src_str) = item.mask_path {
                let src = Path::new(src_str);
                let dest = mask_path(self.data_dir(), valid_sha)?;
                if src != dest.as_path() && src.is_file() {
                    atomic_replace_file(src, &dest)
                        .map_err(workbench_platform::files::FileError::Io)?;
                }
            }
        }
        let receipt = ComputeReceipt {
            backend: "cloud".to_owned(),
            session: (!batch_res.session.is_empty()).then_some(batch_res.session),
            fallback_reason: None,
        };
        Ok((true, tagged, paletted, receipt))
    }

    /// Batch-tag multiple assets in one Colab `vision_batch` RPC call when Colab is configured.
    /// Returns `(session_used, tagged_shas, fallback_reason)`. Fails in `Cloud` mode if Colab is
    /// unavailable or errors; returns `fallback_reason` in `Auto` mode.
    pub async fn tag_assets_cloud_batch(
        &self,
        principal: &Principal,
        shas: &[String],
        raw_threshold: Option<f64>,
        compute_mode: VisionComputeMode,
        on_log: Option<LogCallback>,
        cancel: CancellationToken,
    ) -> Result<(Option<String>, BTreeSet<String>, Option<String>), VisionError> {
        if compute_mode == VisionComputeMode::Local || shas.is_empty() {
            return Ok((None, BTreeSet::new(), None));
        }
        let Some(colab) = self.colab() else {
            if compute_mode == VisionComputeMode::Cloud {
                return Err(VisionError::Compute(ComputeError::InvalidInput(
                    "Cloud vision compute selected, but Colab remote ops are unavailable"
                        .to_owned(),
                )));
            }
            return Ok((
                None,
                BTreeSet::new(),
                Some("Colab remote ops unavailable".to_owned()),
            ));
        };
        let mut items = Vec::with_capacity(shas.len());
        for sha in shas {
            let (valid_sha, _, _) = self.authorize_asset(principal, sha, AccessLevel::Read)?;
            let path = self.resolve_existing_blob(valid_sha)?;
            items.push(ColabVisionBatchItem {
                id: valid_sha.to_owned(),
                image_path: path,
            });
        }
        if items.is_empty() {
            return Ok((None, BTreeSet::new(), None));
        }

        let req = VisionAnalyzeRequest {
            tag: true,
            palette: false,
            character_colors: false,
            watermarks: false,
            use_subject_mask: false,
            compute_mode,
            raw_threshold,
            color_count: None,
            watermark_threshold: None,
        };
        let batch_res = match run_cloud_vision_batch_items(
            colab,
            self.models(),
            self.data_dir(),
            items,
            &req,
            on_log,
            cancel.clone(),
        )
        .await
        {
            Ok(res) => res,
            Err(err) if err.is_cancelled() || cancel.is_cancelled() => {
                return Err(VisionError::Cancelled);
            }
            Err(err) if compute_mode == VisionComputeMode::Cloud => {
                return Err(err);
            }
            Err(err) => return Ok((None, BTreeSet::new(), Some(err.to_string()))),
        };

        let mut tagged = BTreeSet::new();
        for (sha, item) in &batch_res.results {
            if self
                .persist_categories_and_nsfw(sha, &item.categories)
                .is_ok()
            {
                tagged.insert(sha.clone());
            }
        }
        let session = (!batch_res.session.is_empty()).then_some(batch_res.session);
        Ok((session, tagged, None))
    }
}

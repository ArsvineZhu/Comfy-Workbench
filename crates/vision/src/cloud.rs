use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabCallOptions, ColabRemoteOps};
use workbench_contracts::{
    ColabVisionBatchItem, ColabVisionBatchParams, ColabVisionBatchResult, VisionAnalyzeRequest,
};
use workbench_models::ModelService;

use crate::error::VisionError;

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

pub(crate) async fn run_cloud_vision_batch(
    colab: &Arc<dyn ColabRemoteOps>,
    models: &ModelService,
    data_dir: &Path,
    sha256: &str,
    image_path: &str,
    req: &VisionAnalyzeRequest,
    cancel: CancellationToken,
) -> Result<ColabVisionBatchResult, VisionError> {
    let mask_dir = data_dir.join("assets").join("masks");
    let params = ColabVisionBatchParams {
        items: vec![ColabVisionBatchItem {
            id: sha256.to_owned(),
            image_path: image_path.to_owned(),
        }],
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
        on_log: None,
    };
    Ok(colab.vision_batch(params, opts).await?)
}

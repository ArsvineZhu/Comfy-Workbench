//! Single-SSOT LoRA/LoCon project domain, dataset audit/prepare, calibration, and Colab training.

pub mod audit;
pub mod audit_image;
pub mod calibration;
pub mod calibration_kmeans;
pub mod calibration_math;
pub mod error;
pub mod prepare;
pub mod progress;
pub mod project;
mod project_calibration;
mod project_items;
pub mod project_ops;
pub mod quick_tags;
pub mod remote_scripts;
pub mod runner;
pub mod runner_poll;
pub mod runner_stages;
pub mod store_ops;
pub mod train_builder;
pub mod train_plan;

pub use audit::{
    AuditConfig, AuditInputItem, ImageAuditRecord, assign_sdxl_bucket, build_auto_caption_tags,
    build_effective_caption_tags, cluster_duplicates, compute_dhash, hamming_distance,
    infer_top_rating, inspect_audit_items, run_dataset_audit,
};
pub use calibration::{
    ImageColorFeatures, SEMANTIC_REGIMES, StoredCalibrationState, build_calibration_workspace,
    classify_semantic_regime, extract_image_color_features, lab_to_linear_rgb, lch_to_srgb_hex,
    linear_to_srgb, publish_color_profile_json, sanitize_profile_name, srgb_to_linear,
    srgb_u8_to_lab,
};
pub use error::TrainingError;
pub use prepare::{
    PrepareItemInput, PrepareManifest, PrepareSummary, PreparedManifestItem,
    apply_watermark_alpha_mask, build_dataset_tar_gz, export_project_toml_artifact,
    prepare_dataset_artifacts, to_rgb_clean, validate_mask_rect,
};
pub use progress::{ParsedTrainProgress, parse_train_progress};
pub use project::{
    CreateProjectRequest, PatchItemRequest, TrainingService, UpdateProjectRequest,
    UpsertItemRequest,
};
pub use project_ops::PatchProjectRequest;
pub use quick_tags::{
    QuickTagGroup, build_effective_blacklist, default_lighting_vocab, default_tag_blacklist,
    normalize_lora_tag, validate_quick_tag_groups,
};
pub use runner::{ColabTrainOutcome, ColabTrainRequest, ColabTrainingRunner};
pub use runner_stages::ColabStageKind;
pub use store_ops::{AssetTagCategories, LoraProjectConfig};
pub use train_builder::{
    BuiltTrainPlan, TrainPlanRequest, VramTier, build_train_plan_artifacts, classify_vram_tier,
    clear_resume_states,
};
pub use workbench_contracts::{
    AuditBucketEntry, AuditCharacterEntry, AuditCorruptFile, AuditDuplicateCluster,
    AuditDuplicateMember, AuditFolderEntry, AuditLowResFile, AuditTagFreqEntry, AuditTagOutlier,
    ColabReadinessReport, ColorCalibrationItem, ColorCalibrationProfile, ColorCalibrationRegime,
    ColorCalibrationRegimeOption, ColorCalibrationWorkspace, ColorFilmicStats, ColorRegimeCentroid,
    ColorSkinAnchors, DatasetAuditIssue, DatasetAuditReport, DatasetAuditSummaryStats, LoraPreset,
    LoraProjectDetail, LoraProjectItemDto, LoraProjectSummary, NullablePatch, PredictionType,
    TrainingPlanConfig, TrainingProgressSnapshot, WatermarkRegionRect,
};

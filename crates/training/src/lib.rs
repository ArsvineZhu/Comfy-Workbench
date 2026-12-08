//! Single-SSOT LoRA/LoCon project domain, dataset audit/prepare, calibration, and Colab training.

pub mod audit;
pub mod audit_image;
pub mod calibration;
pub mod error;
pub mod prepare;
pub mod progress;
pub mod project;
pub mod project_ops;
pub mod quick_tags;
pub mod remote_scripts;
pub mod runner;
pub mod runner_poll;
pub mod runner_stages;
mod store_mutations;
pub mod store_ops;
pub mod train_builder;
pub mod train_plan;

pub use audit::{
    AuditConfig, AuditInputItem, AuditIssueRecord, BucketCount, DatasetAuditReport,
    DuplicateCluster, DuplicateMember, ImageAuditRecord, TagFreqEntry, assign_sdxl_bucket,
    build_effective_caption_tags, cluster_duplicates, compute_dhash, hamming_distance,
    inspect_audit_items, run_dataset_audit,
};
pub use calibration::{
    ImageLabStats, compute_color_calibration_profile, export_calibration_profile_json,
    extract_image_lab_stats, lab_to_linear_rgb, lch_to_srgb_hex, linear_to_srgb,
    sanitize_profile_name, srgb_to_linear, srgb_u8_to_lab,
};
pub use error::TrainingError;
pub use prepare::{
    PrepareItemInput, PrepareManifest, PrepareSummary, PreparedManifestItem,
    apply_watermark_alpha_mask, build_dataset_tar_gz, export_project_toml_artifact,
    prepare_dataset_artifacts, to_rgb_clean, validate_mask_rect,
};
pub use progress::{ParsedTrainProgress, parse_train_progress};
pub use project::{
    CreateProjectRequest, FieldPatch, PatchItemRequest, TrainingService, UpdateProjectRequest,
    UpsertItemRequest,
};
pub use project_ops::PatchProjectRequest;
pub use quick_tags::{
    QuickTagGroup, build_effective_blacklist, default_lighting_vocab, default_tag_blacklist,
    normalize_lora_tag, validate_quick_tag_groups,
};
pub use runner::{ColabTrainOutcome, ColabTrainRequest, ColabTrainingRunner};
pub use runner_stages::ColabStageKind;
pub use store_ops::LoraProjectConfig;
pub use train_builder::{
    BuiltTrainPlan, TrainPlanRequest, VramTier, build_train_plan_artifacts, classify_vram_tier,
    clear_resume_states,
};
pub use workbench_contracts::ColabReadinessReport;
pub use workbench_contracts::{
    ColorCalibrationProfile, DatasetAuditIssue, DatasetAuditSummary, LoraPreset, LoraProjectDetail,
    LoraProjectItemDto, LoraProjectSummary, PredictionType, TrainingPlanConfig,
    TrainingProgressSnapshot, WatermarkRegionRect,
};

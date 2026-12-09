//! Pure-Rust LiteGraph workflow compiler, declarative mode pruning, sanitizer, and Studio documents.

pub mod compiler;
pub mod controls;
pub mod documents;
pub mod error;
pub mod graph;
pub mod modes;
pub mod modes_eval;
pub mod prompt_compile;
pub mod run_trace;
pub mod sanitizer;
pub mod schema;
pub mod spec;
pub mod stages;
pub mod store;
pub mod store_bundle;
pub mod store_presets;
pub mod store_proposals;

pub use compiler::{CompileOptions, CompiledWorkflow, compile_workflow};
pub use controls::{DetailedControlField, extract_controls, extract_detailed_controls};
pub use documents::{
    CollectionBundle, CollectionShared, ItemOrigin, ModelBinding, ModelSlot, PresetSummary,
    PromptBasePreset, PromptCollection, PromptScene, SceneFolder, SceneOverride,
    SceneWorkflowState, StoredCollection, StoredPreset, TagSection, TagToken, WardrobeMode,
    validate_collection, validate_preset, validate_uuid,
};
pub use error::WorkflowError;
pub use graph::{extract_subgraphs, normalize_workflow_state, trace_binding_map};
pub use modes::{
    ModeValues, compute_modes, evaluate_workflow_modes, evaluate_workflow_modes_with_targets,
};
pub use prompt_compile::{
    CompiledScenePrompt, InheritanceLayer, ResolvedTokenEntry, TokenPolarity,
    compile_collection_scene, normalize_token_key, redact_collection_for_agent,
    redact_preset_for_agent,
};
pub use run_trace::{
    RunParamsSnapshotInput, apply_batch_size_override, build_run_params_snapshot,
    find_primary_batch_key,
};
pub use sanitizer::{sanitize_png_bytes, sanitize_prompt_json, sanitize_workflow};
pub use schema::{
    WorkflowSchema, build_workflow_schema, build_workflow_schema_with_profiles, summarize_workflow,
};
pub use spec::{NodeSpecs, WorkflowModesSpec, node_specs, workflow_modes_spec};
pub use stages::{list_output_stages, output_stage};
pub use store::WorkflowDocumentStore;
pub use store_bundle::{ImportBundleResult, ImportCollisionStrategy, ImportedItem, SkippedItem};
pub use workbench_contracts::{
    CollectionSceneSummary, CollectionSummary, OutputStageInfo, WorkflowControlField,
    WorkflowSummary,
};

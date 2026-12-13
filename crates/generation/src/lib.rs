//! ComfyUI client, WS/HTTP bridge, durable single & batch run scheduler, and output archiver.

mod comfy_client;
mod error;
mod history_status;
mod queries;
mod runner;
mod service;
mod store_batches;
mod store_runs;
pub mod studio_media;
mod ws_bridge;

pub use comfy_client::{
    ComfyClient, ComfyOutputRef, ComfyPromptResponse, ComfyQueueSnapshot, ComfyTarget,
    extract_history_outputs, preview_method_from_system_stats, validate_loopback_url,
};
pub use error::GenerationError;
pub use service::{GenerationService, SubmissionMeta};
pub use studio_media::ListStudioMediaParams;
pub use ws_bridge::{
    ComfyWsBridge, ComfyWsEvent, RunWatchGuard, decode_binary_preview, decode_text_ws_message,
};

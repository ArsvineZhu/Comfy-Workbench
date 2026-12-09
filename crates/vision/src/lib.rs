//! Vision analysis orchestration, isolated Python worker pool, effective tags, and NSFW queue.

mod cloud;
pub mod error;
pub mod nsfw_eval;
pub mod nsfw_fast;
mod nsfw_png;
pub mod nsfw_queue;
mod queries;
pub mod service;
pub mod store_ops;
mod tags;
pub mod workers;

pub use error::VisionError;
pub use nsfw_eval::{EvaluatedNsfw, evaluate_tags_nsfw};
pub use nsfw_fast::{
    evaluate_fast_file_nsfw, evaluate_image_fast_visual, evaluate_prompt_text_nsfw,
};
pub use nsfw_queue::NsfwScanQueue;
pub use service::{
    MODEL_PIXAI_CONFIG, MODEL_PIXAI_ONNX, MODEL_U2NET, MODEL_WATERMARK_DETECTOR, VisionService,
};
pub use workers::{VisionWorkerConfig, VisionWorkerOps, VisionWorkerPool};

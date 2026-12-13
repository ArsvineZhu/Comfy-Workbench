//! Content-addressed media asset vault, thumbnail cache, and user tag revisions.

mod error;
mod gc;
mod media;
mod metadata_batch;
mod service;
mod store_ops;
pub mod studio_media;
mod thumbnails;

pub mod metadata {
    pub use crate::metadata_batch::{
        fetch_asset_tags_batch, fetch_nsfw_verdicts_batch, fetch_user_tags_batch,
        fetch_watermark_candidates_batch, fetch_watermark_regions_batch,
    };
    pub use crate::store_ops::{
        NsfwVerdictWrite, dismiss_watermark_candidates_tx, ensure_asset_exists,
        fetch_asset_summary, fetch_asset_tags, fetch_character_colors, fetch_character_colors_opt,
        fetch_nsfw_verdict, fetch_palettes, fetch_user_tags, fetch_watermark_candidates,
        fetch_watermark_regions, parse_user_tag_state, replace_asset_tags_tx,
        save_character_colors_tx, save_watermark_candidates_tx, save_watermark_regions_tx,
        upsert_asset_palette_tx, upsert_nsfw_verdict_tx, upsert_user_tag_tx, user_tag_state_to_str,
    };
}

pub use error::AssetError;
pub use gc::{AssetReferences, GcReport};
pub use service::AssetService;
pub use thumbnails::{ThumbnailConfig, ThumbnailFormat};

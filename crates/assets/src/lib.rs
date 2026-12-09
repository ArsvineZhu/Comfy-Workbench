//! Content-addressed media asset vault, thumbnail cache, and user tag revisions.

mod error;
mod gc;
mod media;
mod service;
mod store_ops;
mod thumbnails;

pub use error::AssetError;
pub use gc::{AssetReferences, GcReport};
pub use service::AssetService;
pub use thumbnails::{ThumbnailConfig, ThumbnailFormat};

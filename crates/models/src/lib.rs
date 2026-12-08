//! Unified model inventory, local verification, and resumable downloads.

mod catalog;
mod error;
mod service;

pub use catalog::RemoteCatalogEntry;
pub use error::ModelError;
pub use service::{DownloadModelRequest, ModelService, SECRET_GITHUB_TOKEN, SECRET_HF_TOKEN};

//! Scoped authorization, media URL signing, staged agent proposals, and audit logging.

mod codec;
mod error;
mod governance;
mod grants;
mod service;
mod signer;

pub use error::AuthError;
pub use governance::{AuditRecordInput, AuthGrantChecker, CreateProposalRequest};
pub use grants::{CreateGrantRequest, EffectiveScope};
pub use service::{AuthService, MintedToken, TOKEN_PREFIX};
pub use signer::{MediaUrlSigner, SignedAssetMediaUrls, SignedMediaClaims};
pub use workbench_platform::events::EventGrantChecker;

use std::time::Duration;

use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use rand::TryRng;
use rand::rngs::SysRng;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use workbench_contracts::MediaPolicy;

use crate::codec::{media_policy_to_str, parse_media_policy};
use crate::error::AuthError;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedAssetMediaUrls {
    pub blob_url: String,
    pub thumb_url: String,
    pub mask_url: Option<String>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedMediaClaims {
    pub sha256: String,
    pub media_policy: MediaPolicy,
    pub exp_unix: i64,
}

/// Short-lived HMAC-SHA256 media URL signer replacing `?token=` query bearer auth.
#[derive(Clone)]
pub struct MediaUrlSigner {
    key: [u8; 32],
}

impl std::fmt::Debug for MediaUrlSigner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MediaUrlSigner")
            .field("key", &"<redacted>")
            .finish()
    }
}

impl MediaUrlSigner {
    pub fn new_random() -> Result<Self, AuthError> {
        let mut key = [0_u8; 32];
        SysRng
            .try_fill_bytes(&mut key)
            .map_err(|err| AuthError::Crypto(format!("os entropy failed: {err}")))?;
        Ok(Self { key })
    }

    pub fn from_key(key: [u8; 32]) -> Self {
        Self { key }
    }

    pub fn from_secret_bytes(secret: &[u8]) -> Self {
        use sha2::Digest;
        let mut hasher = Sha256::new();
        hasher.update(b"comfy-workbench-media-signer-v2:");
        hasher.update(secret);
        let digest = hasher.finalize();
        let mut key = [0_u8; 32];
        key.copy_from_slice(&digest);
        Self { key }
    }

    pub fn sign_parts(
        &self,
        sha256: &str,
        media_policy: MediaPolicy,
        exp_unix: i64,
    ) -> Result<String, AuthError> {
        let mac = self.compute_mac(sha256, media_policy, exp_unix)?;
        Ok(hex::encode(mac))
    }

    pub fn sign_asset_urls(
        &self,
        sha256: &str,
        media_policy: MediaPolicy,
        ttl: Duration,
        has_mask: bool,
    ) -> Result<SignedAssetMediaUrls, AuthError> {
        let clean = sha256.trim().to_ascii_lowercase();
        let now = Utc::now();
        let ttl_secs = i64::try_from(ttl.as_secs()).unwrap_or(900);
        let exp_unix = now.timestamp().saturating_add(ttl_secs);
        let sig = self.sign_parts(&clean, media_policy, exp_unix)?;
        let policy_str = media_policy_to_str(media_policy);
        let suffix = format!("policy={policy_str}&exp={exp_unix}&sig={sig}");
        let blob_url = format!("/api/media/blob/{clean}?{suffix}");
        let thumb_url = format!("/api/media/thumb/{clean}?{suffix}");
        let mask_url = has_mask.then(|| format!("/api/media/mask/{clean}?{suffix}"));
        let expires_at = DateTime::from_timestamp(exp_unix, 0)
            .unwrap_or_else(|| now + chrono::Duration::seconds(ttl_secs));
        Ok(SignedAssetMediaUrls {
            blob_url,
            thumb_url,
            mask_url,
            expires_at,
        })
    }

    pub fn sign_media_path(
        &self,
        base_path: &str,
        sha256: &str,
        media_policy: MediaPolicy,
        ttl: Duration,
    ) -> Result<String, AuthError> {
        let exp_unix = Utc::now().timestamp().saturating_add(ttl.as_secs() as i64);
        let sig = self.sign_parts(sha256, media_policy, exp_unix)?;
        let policy_str = media_policy_to_str(media_policy);
        let sep = if base_path.contains('?') { '&' } else { '?' };
        Ok(format!(
            "{base_path}{sep}policy={policy_str}&exp={exp_unix}&sig={sig}"
        ))
    }

    pub fn verify(
        &self,
        sha256: &str,
        media_policy_raw: &str,
        exp_unix: i64,
        sig_hex: &str,
    ) -> Result<SignedMediaClaims, AuthError> {
        self.verify_at(
            Utc::now().timestamp(),
            sha256,
            media_policy_raw,
            exp_unix,
            sig_hex,
        )
    }

    pub fn verify_at(
        &self,
        now_unix: i64,
        sha256: &str,
        media_policy_raw: &str,
        exp_unix: i64,
        sig_hex: &str,
    ) -> Result<SignedMediaClaims, AuthError> {
        if now_unix > exp_unix {
            return Err(AuthError::ExpiredSignature);
        }
        let media_policy =
            parse_media_policy(media_policy_raw).map_err(|_| AuthError::InvalidSignature)?;
        let provided = hex::decode(sig_hex).map_err(|_| AuthError::InvalidSignature)?;
        let expected = self.compute_mac(sha256, media_policy, exp_unix)?;
        if provided.len() != expected.len() || !bool::from(provided.as_slice().ct_eq(&expected)) {
            return Err(AuthError::InvalidSignature);
        }
        Ok(SignedMediaClaims {
            sha256: sha256.to_ascii_lowercase(),
            media_policy,
            exp_unix,
        })
    }

    fn compute_mac(
        &self,
        sha256: &str,
        media_policy: MediaPolicy,
        exp_unix: i64,
    ) -> Result<[u8; 32], AuthError> {
        let mut mac = HmacSha256::new_from_slice(&self.key)
            .map_err(|err| AuthError::Crypto(format!("hmac init failed: {err}")))?;
        let canonical = format!(
            "v2:{}:{}:{exp_unix}",
            sha256.to_ascii_lowercase(),
            media_policy_to_str(media_policy)
        );
        mac.update(canonical.as_bytes());
        let bytes = mac.finalize().into_bytes();
        let mut out = [0_u8; 32];
        out.copy_from_slice(&bytes);
        Ok(out)
    }
}

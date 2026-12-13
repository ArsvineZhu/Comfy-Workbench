use std::collections::BTreeMap;

use serde_json::Value;
use workbench_auth::AuthService;
use workbench_contracts::{
    DeleteMediaFileResponse, Principal, StudioMediaItem, StudioMediaMetadataResponse,
};
use workbench_platform::files::validate_sha256;

use crate::error::AssetError;
use crate::service::AssetService;

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

pub fn validate_safe_rel_path(raw: &str) -> Result<String, AssetError> {
    let normalized = raw.trim().replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(AssetError::InvalidMediaPath(raw.to_owned()));
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts
        .iter()
        .any(|s| s.is_empty() || *s == "." || *s == "..")
    {
        return Err(AssetError::InvalidMediaPath(raw.to_owned()));
    }
    Ok(parts.join("/"))
}

#[must_use]
pub fn split_rel_media_path(rel_path: &str) -> (String, String) {
    match rel_path.rsplit_once('/') {
        Some((sub, name)) => (sub.to_owned(), name.to_owned()),
        None => (String::new(), rel_path.to_owned()),
    }
}

#[must_use]
pub fn ext_for_mime(mime: &str) -> &'static str {
    let lower = mime.trim().to_ascii_lowercase();
    if lower.contains("jpeg") || lower.contains("jpg") {
        "jpg"
    } else if lower.contains("webp") {
        "webp"
    } else if lower.contains("gif") {
        "gif"
    } else {
        "png"
    }
}

#[must_use]
pub fn mime_for_rel_path(rel_path: &str) -> &'static str {
    match std::path::Path::new(rel_path.trim())
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => "image/png",
    }
}

#[must_use]
pub fn extract_png_text_chunks(bytes: &[u8]) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if !bytes.starts_with(PNG_MAGIC) {
        return out;
    }
    let mut cursor = PNG_MAGIC.len();
    while cursor + 12 <= bytes.len() {
        let len = u32::from_be_bytes([
            bytes[cursor],
            bytes[cursor + 1],
            bytes[cursor + 2],
            bytes[cursor + 3],
        ]) as usize;
        let kind = &bytes[cursor + 4..cursor + 8];
        let Some(data_end) = (cursor + 8).checked_add(len) else {
            break;
        };
        let Some(next_cursor) = data_end.checked_add(4) else {
            break;
        };
        if next_cursor > bytes.len() {
            break;
        }
        let data = &bytes[cursor + 8..data_end];
        if kind == b"tEXt"
            && let Some(nul) = data.iter().position(|&b| b == 0)
        {
            let key = String::from_utf8_lossy(&data[..nul]).trim().to_owned();
            if !key.is_empty() {
                out.insert(key, String::from_utf8_lossy(&data[nul + 1..]).into_owned());
            }
        } else if kind == b"iTXt"
            && let Some(nul) = data.iter().position(|&b| b == 0)
        {
            let key = String::from_utf8_lossy(&data[..nul]).trim().to_owned();
            let rest = &data[nul + 1..];
            if rest.len() >= 2
                && rest[0] == 0
                && let Some(lang_end) = rest[2..].iter().position(|&b| b == 0)
                && let Some(trans_end) = rest[2 + lang_end + 1..].iter().position(|&b| b == 0)
            {
                let text = &rest[2 + lang_end + 1 + trans_end + 1..];
                if !key.is_empty() {
                    out.insert(key, String::from_utf8_lossy(text).into_owned());
                }
            }
        }
        if kind == b"IEND" {
            break;
        }
        cursor = next_cursor;
    }
    out
}

#[must_use]
pub fn metadata_response_from_png_chunks(
    sha256: Option<String>,
    raw_text: BTreeMap<String, String>,
) -> StudioMediaMetadataResponse {
    let parse = |k: &str| {
        raw_text
            .get(k)
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
    };
    StudioMediaMetadataResponse {
        sha256,
        prompt: parse("prompt"),
        workflow: parse("workflow"),
        parameters: raw_text.get("parameters").cloned(),
        raw_text,
    }
}

impl AssetService {
    pub fn list_stored_studio_media(
        &self,
        principal: &Principal,
        scope: &str,
        q: &str,
    ) -> Result<Vec<StudioMediaItem>, AssetError> {
        if scope.eq_ignore_ascii_case("input") {
            return Ok(Vec::new());
        }
        let query = q.trim().to_ascii_lowercase();
        let filtered: Vec<_> = self
            .list_summaries(principal, false)?
            .into_iter()
            .filter(|s| query.is_empty() || s.sha256.to_ascii_lowercase().contains(&query))
            .collect();
        Ok(self
            .sign_summaries(principal, filtered)?
            .into_iter()
            .map(|entry| {
                let s = entry.summary;
                let ext = ext_for_mime(&s.mime_type);
                let short = &s.sha256[..12.min(s.sha256.len())];
                let is_nsfw = s.nsfw.as_ref().is_some_and(|v| v.is_nsfw);
                StudioMediaItem {
                    name: format!("{short}.{ext}"),
                    path: Some(format!("{}.{ext}", s.sha256)),
                    sha256: Some(s.sha256),
                    source: "stored".to_owned(),
                    scope: "output".to_owned(),
                    mime_type: s.mime_type,
                    width: s.width,
                    height: s.height,
                    updated_at: s.updated_at.to_rfc3339(),
                    media_url: entry.image_url.clone(),
                    thumb_url: entry.thumb_url,
                    is_nsfw,
                    nsfw_verdict: s.nsfw,
                    redacted: entry.image_url.is_none(),
                }
            })
            .collect())
    }

    pub fn get_stored_studio_media_metadata(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<StudioMediaMetadataResponse, AssetError> {
        AuthService::require_owner(principal)?;
        let valid_sha = validate_sha256(sha256.trim())?;
        let (bytes, _) = self.read_bytes(principal, valid_sha)?;
        Ok(metadata_response_from_png_chunks(
            Some(valid_sha.to_owned()),
            extract_png_text_chunks(&bytes),
        ))
    }

    pub fn delete_stored_studio_media(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<DeleteMediaFileResponse, AssetError> {
        AuthService::require_owner(principal)?;
        let deleted = self.delete_asset(validate_sha256(sha256.trim())?)?;
        Ok(DeleteMediaFileResponse {
            ok: deleted,
            deleted,
        })
    }
}

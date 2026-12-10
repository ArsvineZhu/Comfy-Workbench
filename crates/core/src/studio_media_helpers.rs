use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::path::{Component, Path, PathBuf};

use serde_json::Value;
use workbench_contracts::{ApiError, ErrorCode};

pub(crate) fn ext_for_mime(mime: &str) -> &'static str {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        _ => "png",
    }
}

fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

pub(crate) fn build_remote_view_url(scope: &str, rel_path: &str, instance: Option<&str>) -> String {
    let mut url = format!(
        "/api/studio/media/remote-view?scope={}&path={}",
        encode_query_component(scope),
        encode_query_component(rel_path),
    );
    if let Some(inst) = instance.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&instance=");
        url.push_str(&encode_query_component(inst));
    }
    url
}

pub(crate) fn extract_comfy_model_names(
    object_info: &Value,
    kind: &str,
    out: &mut BTreeSet<String>,
) {
    let pairs: &[(&str, &str)] = if kind == "lora" {
        &[
            ("LoraLoader", "lora_name"),
            ("LoraLoaderModelOnly", "lora_name"),
        ]
    } else {
        &[("CheckpointLoaderSimple", "ckpt_name")]
    };
    for (node, field) in pairs {
        if let Some(arr) = object_info
            .get(*node)
            .and_then(|n| n.get("input"))
            .and_then(|i| i.get("required"))
            .and_then(|r| r.get(*field))
            .and_then(|f| f.get(0))
            .and_then(Value::as_array)
        {
            for val in arr {
                if let Some(s) = val.as_str()
                    && !s.trim().is_empty()
                {
                    out.insert(s.to_owned());
                }
            }
        }
    }
}

pub(crate) fn normalize_scope(raw: &str) -> Result<&'static str, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "output" => Ok("output"),
        "input" => Ok("input"),
        other => Err(ApiError::new(
            ErrorCode::BadRequest,
            format!("invalid media scope '{other}': expected 'output' or 'input'"),
        )),
    }
}

pub(crate) fn normalize_remote_view_scope(raw: &str) -> Result<&'static str, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "output" => Ok("output"),
        "input" => Ok("input"),
        "temp" => Ok("temp"),
        other => Err(ApiError::new(
            ErrorCode::BadRequest,
            format!("invalid remote view scope '{other}': expected 'output', 'input', or 'temp'"),
        )),
    }
}

pub(crate) fn validate_safe_rel_path(raw: &str) -> Result<PathBuf, ApiError> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err(ApiError::new(
            ErrorCode::BadRequest,
            "media path must not be empty",
        ));
    }
    let path = Path::new(&trimmed);
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ApiError::new(
                    ErrorCode::BadRequest,
                    "media path must be relative without '..' traversal",
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(ApiError::new(
            ErrorCode::BadRequest,
            "media path must not be empty",
        ));
    }
    Ok(clean)
}

pub(crate) fn split_rel_media_path(raw: &str) -> Result<(String, String), ApiError> {
    let clean = validate_safe_rel_path(raw)?;
    let filename = clean
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| ApiError::new(ErrorCode::BadRequest, "invalid media filename"))?
        .to_owned();
    let subfolder = clean
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .filter(|s| !s.is_empty() && s != ".")
        .unwrap_or_default();
    Ok((subfolder, filename))
}

pub(crate) fn extract_png_text_chunks(bytes: &[u8]) -> BTreeMap<String, String> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    let mut out = BTreeMap::new();
    if bytes.len() < 8 || &bytes[..8] != PNG_SIG {
        return out;
    }
    let mut pos = 8_usize;
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
            as usize;
        let chunk_type = &bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(len) else {
            break;
        };
        if data_end + 4 > bytes.len() {
            break;
        }
        let data = &bytes[data_start..data_end];
        if chunk_type == b"tEXt"
            && let Some(nul) = data.iter().position(|&b| b == 0)
        {
            let key = String::from_utf8_lossy(&data[..nul]).into_owned();
            let val = String::from_utf8_lossy(&data[nul + 1..]).into_owned();
            out.insert(key, val);
        } else if chunk_type == b"iTXt"
            && let Some(nul) = data.iter().position(|&b| b == 0)
        {
            let key = String::from_utf8_lossy(&data[..nul]).into_owned();
            let rest = &data[nul + 1..];
            if rest.len() >= 2 && rest[0] == 0 {
                let after_flags = &rest[2..];
                if let Some(l_nul) = after_flags.iter().position(|&b| b == 0) {
                    let after_lang = &after_flags[l_nul + 1..];
                    if let Some(t_nul) = after_lang.iter().position(|&b| b == 0) {
                        let val = String::from_utf8_lossy(&after_lang[t_nul + 1..]).into_owned();
                        out.insert(key, val);
                    }
                }
            }
        }
        pos = data_end + 4;
    }
    out
}

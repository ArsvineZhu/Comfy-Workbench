use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use crate::error::{ApiResponseError, ApiResult};

pub(super) fn extract_comfy_model_names(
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

pub(super) fn normalize_scope(raw: &str) -> ApiResult<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "output" => Ok("output"),
        "input" => Ok("input"),
        other => Err(ApiResponseError::bad_request(format!(
            "invalid media scope '{other}': expected 'output' or 'input'"
        ))),
    }
}

pub(super) fn validate_safe_rel_path(raw: &str) -> ApiResult<PathBuf> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err(ApiResponseError::bad_request(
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
                return Err(ApiResponseError::bad_request(
                    "media path must be relative without '..' traversal",
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(ApiResponseError::bad_request(
            "media path must not be empty",
        ));
    }
    Ok(clean)
}

pub(super) fn split_rel_media_path(raw: &str) -> ApiResult<(String, String)> {
    let clean = validate_safe_rel_path(raw)?;
    let filename = clean
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| ApiResponseError::bad_request("invalid media filename"))?
        .to_owned();
    let subfolder = clean
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .filter(|s| !s.is_empty() && s != ".")
        .unwrap_or_default();
    Ok((subfolder, filename))
}

pub(super) fn extract_png_text_chunks(bytes: &[u8]) -> BTreeMap<String, String> {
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

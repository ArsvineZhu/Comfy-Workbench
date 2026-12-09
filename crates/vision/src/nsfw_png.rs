use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use flate2::read::ZlibDecoder;
use serde_json::Value;

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_TEXT_CHUNK_LEN: usize = 4 * 1024 * 1024;

fn decompress_zlib(data: &[u8]) -> Option<String> {
    let decoder = ZlibDecoder::new(data);
    let mut out = String::new();
    decoder
        .take(MAX_TEXT_CHUNK_LEN as u64)
        .read_to_string(&mut out)
        .ok()?;
    Some(out)
}

fn decode_png_text_payload(chunk_type: [u8; 4], payload: &[u8]) -> Option<(String, String)> {
    let nul_pos = payload.iter().position(|&b| b == 0)?;
    let keyword = String::from_utf8_lossy(&payload[..nul_pos]).into_owned();
    let rest = payload.get(nul_pos + 1..)?;

    let text = match &chunk_type {
        b"tEXt" => String::from_utf8_lossy(rest).into_owned(),
        b"zTXt" => {
            if rest.first().copied()? != 0 {
                return None;
            }
            decompress_zlib(rest.get(1..)?)?
        }
        b"iTXt" => {
            let comp_flag = *rest.first()?;
            let comp_method = *rest.get(1)?;
            let after_flags = rest.get(2..)?;
            let lang_end = after_flags.iter().position(|&b| b == 0)?;
            let after_lang = after_flags.get(lang_end + 1..)?;
            let trans_end = after_lang.iter().position(|&b| b == 0)?;
            let body = after_lang.get(trans_end + 1..)?;
            if comp_flag == 1 {
                if comp_method != 0 {
                    return None;
                }
                decompress_zlib(body)?
            } else {
                String::from_utf8_lossy(body).into_owned()
            }
        }
        _ => return None,
    };
    Some((keyword, text))
}

fn read_png_text_chunks(path: &Path) -> BTreeMap<String, String> {
    let mut chunks = BTreeMap::new();
    let Ok(file) = File::open(path) else {
        return chunks;
    };
    let mut reader = BufReader::new(file);
    let mut sig = [0_u8; 8];
    if reader.read_exact(&mut sig).is_err() || &sig != PNG_SIGNATURE {
        return chunks;
    }

    let mut header = [0_u8; 8];
    while reader.read_exact(&mut header).is_ok() {
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let kind: [u8; 4] = [header[4], header[5], header[6], header[7]];
        if &kind == b"IEND" {
            break;
        }
        if matches!(&kind, b"tEXt" | b"zTXt" | b"iTXt") && len <= MAX_TEXT_CHUNK_LEN {
            let mut payload = vec![0_u8; len];
            if reader.read_exact(&mut payload).is_err() {
                break;
            }
            if let Some((key, val)) = decode_png_text_payload(kind, &payload) {
                chunks.insert(key.to_ascii_lowercase(), val);
            }
            if reader.seek_relative(4).is_err() {
                break;
            }
        } else {
            let Some(skip) = i64::try_from(len).ok().and_then(|n| n.checked_add(4)) else {
                break;
            };
            if reader.seek_relative(skip).is_err() {
                break;
            }
        }
    }
    chunks
}

fn is_negative_marker(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("negative") || text.contains("负面") || text.contains("反向")
}

fn extract_positive_from_comfy_prompt(raw_json: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(raw_json).ok()?;
    let nodes = parsed.as_object()?;
    let mut parts = Vec::new();
    for node in nodes.values() {
        let Some(obj) = node.as_object() else {
            continue;
        };
        let class_type = obj.get("class_type").and_then(Value::as_str).unwrap_or("");
        let title = obj
            .get("_meta")
            .and_then(|m| m.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if is_negative_marker(class_type) || is_negative_marker(title) {
            continue;
        }
        let Some(inputs) = obj.get("inputs").and_then(Value::as_object) else {
            continue;
        };
        for (key, val) in inputs {
            if is_negative_marker(key) {
                continue;
            }
            let lower_key = key.to_ascii_lowercase();
            let is_text_slot = matches!(
                lower_key.as_str(),
                "positive" | "text" | "text_g" | "text_l" | "prompt" | "clip_l" | "t5xxl"
            );
            if !is_text_slot {
                continue;
            }
            if let Some(s) = val.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_owned());
                }
            }
        }
    }
    (!parts.is_empty()).then(|| parts.join(", "))
}

fn extract_positive_from_a1111_parameters(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    let head = if let Some(idx) = lower.find("negative prompt:") {
        &raw[..idx]
    } else if let Some(idx) = lower.find("\nsteps:") {
        &raw[..idx]
    } else {
        raw
    };
    let trimmed = head.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Extract positive prompt metadata text from PNG chunks (`prompt`, `parameters`, `description`, `comment`).
#[must_use]
pub fn extract_png_prompt_text(path: &Path) -> Option<String> {
    let chunks = read_png_text_chunks(path);
    if chunks.is_empty() {
        return None;
    }
    if let Some(prompt_raw) = chunks.get("prompt")
        && let Some(pos) = extract_positive_from_comfy_prompt(prompt_raw)
    {
        return Some(pos);
    }
    if let Some(params_raw) = chunks.get("parameters")
        && let Some(pos) = extract_positive_from_a1111_parameters(params_raw)
    {
        return Some(pos);
    }
    for key in ["description", "comment"] {
        if let Some(raw) = chunks.get(key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

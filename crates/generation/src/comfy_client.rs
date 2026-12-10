use std::collections::BTreeMap;
use std::time::Duration;

use reqwest::Url;
use reqwest::multipart::{Form, Part};
use serde_json::{Map, Value};
use uuid::Uuid;
use workbench_platform::network::{NetworkError, NetworkHub};

use crate::error::{GenerationError, parse_comfy_node_errors};

const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComfyTarget {
    pub kind: String,
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComfyOutputRef {
    pub node_execution_id: String,
    pub image_type: String,
    pub filename: String,
    pub subfolder: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ComfyQueueSnapshot {
    pub running_prompt_ids: Vec<String>,
    pub pending_prompt_ids: Vec<String>,
}

impl ComfyQueueSnapshot {
    pub fn contains(&self, prompt_id: &str) -> bool {
        self.running_prompt_ids.iter().any(|id| id == prompt_id)
            || self.pending_prompt_ids.iter().any(|id| id == prompt_id)
    }
}

#[derive(Debug, Clone)]
pub struct ComfyPromptResponse {
    pub prompt_id: String,
    pub number: Option<i64>,
    pub node_errors: Value,
}

/// Validates that a ComfyUI endpoint is strictly loopback (local or SSH-tunneled).
pub fn validate_loopback_url(raw_url: &str) -> Result<String, GenerationError> {
    let cleaned = raw_url.trim();
    let parsed = Url::parse(cleaned)
        .map_err(|_| GenerationError::InvalidInstanceUrl(raw_url.to_owned(), "malformed URL"))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(GenerationError::InvalidInstanceUrl(
            raw_url.to_owned(),
            "scheme must be http or https",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(GenerationError::InvalidInstanceUrl(
            raw_url.to_owned(),
            "URL userinfo is not permitted",
        ));
    }
    if !matches!(parsed.path(), "" | "/") {
        return Err(GenerationError::InvalidInstanceUrl(
            raw_url.to_owned(),
            "URL path must be empty",
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(GenerationError::InvalidInstanceUrl(
            raw_url.to_owned(),
            "URL query and fragment are not permitted",
        ));
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        return Err(GenerationError::InvalidInstanceUrl(
            raw_url.to_owned(),
            "only loopback or SSH-tunneled loopback ComfyUI URLs are permitted",
        ));
    }
    let Some(port) = parsed.port() else {
        return Err(GenerationError::InvalidInstanceUrl(
            raw_url.to_owned(),
            "explicit port is required",
        ));
    };
    let canonical_host = if host == "::1" {
        "[::1]"
    } else {
        host.as_str()
    };
    Ok(format!("{scheme}://{canonical_host}:{port}"))
}

/// Selects hardware-aware ComfyUI preview method: `"latent2rgb"` on CPU-only runtimes,
/// `"taesd"` when any GPU accelerator device is present.
pub fn preview_method_from_system_stats(stats: &Value) -> &'static str {
    let has_gpu = stats
        .get("devices")
        .and_then(Value::as_array)
        .is_some_and(|devices| {
            devices.iter().any(|dev| {
                let kind = dev
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                !kind.is_empty() && kind != "cpu"
            })
        });
    if has_gpu { "taesd" } else { "latent2rgb" }
}

/// Extract image output descriptors from a single ComfyUI `/history/{id}` entry.
pub fn extract_history_outputs(history_entry: &Value) -> Vec<ComfyOutputRef> {
    let Some(outputs) = history_entry.get("outputs").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for (node_id, node_out) in outputs {
        let Some(images) = node_out.get("images").and_then(Value::as_array) else {
            continue;
        };
        for img in images {
            let Some(filename) = img.get("filename").and_then(Value::as_str) else {
                continue;
            };
            if filename.is_empty() {
                continue;
            }
            let subfolder = img
                .get("subfolder")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let image_type = img
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("output")
                .to_owned();
            found.push(ComfyOutputRef {
                node_execution_id: node_id.clone(),
                image_type,
                filename: filename.to_owned(),
                subfolder,
            });
        }
    }
    found
}

#[derive(Debug, Clone)]
pub struct ComfyClient {
    network: NetworkHub,
    client_id: String,
}

impl ComfyClient {
    pub fn new(network: NetworkHub) -> Self {
        Self {
            network,
            client_id: format!("workbench-{}", Uuid::new_v4().simple()),
        }
    }

    pub fn with_client_id(mut self, client_id: impl Into<String>) -> Self {
        self.client_id = client_id.into();
        self
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    pub async fn system_stats(&self, base_url: &str) -> Result<Value, GenerationError> {
        let url = format!("{}/system_stats", validate_loopback_url(base_url)?);
        self.get_json(&url, Duration::from_secs(10)).await
    }

    pub async fn detect_preview_method(&self, base_url: &str) -> &'static str {
        match self.system_stats(base_url).await {
            Ok(stats) => preview_method_from_system_stats(&stats),
            Err(_) => "latent2rgb",
        }
    }

    pub async fn object_info(&self, base_url: &str) -> Result<Value, GenerationError> {
        self.object_info_with_timeout(base_url, DEFAULT_HTTP_TIMEOUT)
            .await
    }

    pub async fn object_info_with_timeout(
        &self,
        base_url: &str,
        timeout: Duration,
    ) -> Result<Value, GenerationError> {
        let url = format!("{}/object_info", validate_loopback_url(base_url)?);
        self.get_json(&url, timeout).await
    }

    pub async fn queue(&self, base_url: &str) -> Result<ComfyQueueSnapshot, GenerationError> {
        let url = format!("{}/queue", validate_loopback_url(base_url)?);
        let payload = self.get_json(&url, Duration::from_secs(10)).await?;
        let extract_ids = |field: &str| -> Vec<String> {
            payload
                .get(field)
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|entry| entry.get(1).and_then(Value::as_str).map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default()
        };
        Ok(ComfyQueueSnapshot {
            running_prompt_ids: extract_ids("queue_running"),
            pending_prompt_ids: extract_ids("queue_pending"),
        })
    }

    pub async fn history(
        &self,
        base_url: &str,
        prompt_id: &str,
    ) -> Result<Option<Value>, GenerationError> {
        let clean = validate_loopback_url(base_url)?;
        let url = format!("{clean}/history/{prompt_id}");
        let payload = self.get_json(&url, Duration::from_secs(15)).await?;
        Ok(payload.get(prompt_id).cloned())
    }

    pub async fn submit_prompt(
        &self,
        base_url: &str,
        prompt: &BTreeMap<String, Value>,
        prompt_id: Option<&str>,
        preview_method: &str,
    ) -> Result<ComfyPromptResponse, GenerationError> {
        let clean = validate_loopback_url(base_url)?;
        let url = format!("{clean}/prompt");
        let prompt_map: Map<String, Value> =
            prompt.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let mut body = Map::new();
        body.insert("prompt".to_owned(), Value::Object(prompt_map));
        body.insert(
            "client_id".to_owned(),
            Value::String(self.client_id.clone()),
        );
        if let Some(pid) = prompt_id {
            body.insert("prompt_id".to_owned(), Value::String(pid.to_owned()));
        }
        body.insert(
            "extra_data".to_owned(),
            serde_json::json!({ "preview_method": preview_method }),
        );

        let resp = self
            .network
            .loopback()
            .post(&url)
            .timeout(DEFAULT_HTTP_TIMEOUT)
            .json(&Value::Object(body))
            .send()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            if let Ok(parsed_err) = serde_json::from_str::<Value>(&text) {
                let node_errors = parse_comfy_node_errors(parsed_err.get("node_errors"));
                if !node_errors.is_empty() {
                    let message = parsed_err
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("ComfyUI rejected workflow nodes")
                        .to_owned();
                    return Err(GenerationError::ComfyNodeErrors {
                        message,
                        node_errors,
                    });
                }
            }
            return Err(GenerationError::ComfyExecution(format!(
                "POST /prompt failed with HTTP {}: {text}",
                status.as_u16()
            )));
        }
        let parsed: Value = resp
            .json()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        let node_errors_val = parsed
            .get("node_errors")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        let parsed_node_errors = parse_comfy_node_errors(Some(&node_errors_val));
        if !parsed_node_errors.is_empty() {
            return Err(GenerationError::ComfyNodeErrors {
                message: "ComfyUI reported workflow node errors".to_owned(),
                node_errors: parsed_node_errors,
            });
        }
        let returned_id = parsed
            .get("prompt_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| prompt_id.map(str::to_owned))
            .ok_or_else(|| {
                GenerationError::ComfyExecution(
                    "POST /prompt response missing prompt_id".to_owned(),
                )
            })?;
        let number = parsed.get("number").and_then(Value::as_i64);
        Ok(ComfyPromptResponse {
            prompt_id: returned_id,
            number,
            node_errors: node_errors_val,
        })
    }

    pub async fn get_history(
        &self,
        base_url: &str,
        timeout: Duration,
    ) -> Result<Value, GenerationError> {
        let url = format!("{}/history", validate_loopback_url(base_url)?);
        let resp = self
            .network
            .loopback()
            .get(&url)
            .timeout(timeout)
            .send()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(GenerationError::Network(NetworkError::HttpStatus {
                status: status.as_u16(),
                body: text,
            }));
        }
        Ok(resp.json::<Value>().await.unwrap_or(Value::Null))
    }

    pub async fn interrupt(&self, base_url: &str) -> Result<(), GenerationError> {
        let url = format!("{}/interrupt", validate_loopback_url(base_url)?);
        let resp = self
            .network
            .loopback()
            .post(&url)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(GenerationError::ComfyExecution(format!(
                "POST /interrupt failed: {text}"
            )));
        }
        Ok(())
    }

    pub async fn delete_queue_prompt(
        &self,
        base_url: &str,
        prompt_id: &str,
    ) -> Result<(), GenerationError> {
        let url = format!("{}/queue", validate_loopback_url(base_url)?);
        let resp = self
            .network
            .loopback()
            .post(&url)
            .timeout(Duration::from_secs(10))
            .json(&serde_json::json!({ "delete": [prompt_id] }))
            .send()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        if !resp.status().is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(GenerationError::ComfyExecution(format!(
                "POST /queue delete failed: {text}"
            )));
        }
        Ok(())
    }

    pub async fn download_view(
        &self,
        base_url: &str,
        filename: &str,
        subfolder: &str,
        image_type: &str,
    ) -> Result<(Vec<u8>, String), GenerationError> {
        let clean = validate_loopback_url(base_url)?;
        let url = Url::parse_with_params(
            &format!("{clean}/view"),
            &[
                ("filename", filename),
                ("subfolder", subfolder),
                ("type", image_type),
            ],
        )
        .map_err(|err| GenerationError::InvalidRequest(err.to_string()))?;

        let resp = self
            .network
            .loopback()
            .get(url)
            .timeout(Duration::from_mins(1))
            .send()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(GenerationError::Network(NetworkError::HttpStatus {
                status: status.as_u16(),
                body: text,
            }));
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("image/png")
            .to_owned();
        let bytes = resp
            .bytes()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        Ok((bytes.to_vec(), content_type))
    }

    pub async fn upload_image(
        &self,
        base_url: &str,
        filename: &str,
        bytes: Vec<u8>,
        mime: &str,
        subfolder: &str,
        overwrite: bool,
    ) -> Result<Value, GenerationError> {
        let clean = validate_loopback_url(base_url)?;
        let url = format!("{clean}/upload/image");
        let part = Part::bytes(bytes)
            .file_name(filename.to_owned())
            .mime_str(mime)
            .map_err(|err| GenerationError::InvalidRequest(err.to_string()))?;
        let mut form = Form::new()
            .part("image", part)
            .text("type", "input")
            .text("overwrite", if overwrite { "true" } else { "false" });
        if !subfolder.is_empty() {
            form = form.text("subfolder", subfolder.to_owned());
        }

        let resp = self
            .network
            .loopback()
            .post(&url)
            .timeout(Duration::from_secs(45))
            .multipart(form)
            .send()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(GenerationError::Network(NetworkError::HttpStatus {
                status: status.as_u16(),
                body: text,
            }));
        }
        resp.json()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))
    }

    async fn get_json(&self, url: &str, timeout: Duration) -> Result<Value, GenerationError> {
        let resp = self
            .network
            .loopback()
            .get(url)
            .timeout(timeout)
            .send()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(GenerationError::Network(NetworkError::HttpStatus {
                status: status.as_u16(),
                body: text,
            }));
        }
        resp.json()
            .await
            .map_err(|err| GenerationError::Network(NetworkError::from_reqwest(&err)))
    }
}

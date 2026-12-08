use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::Method;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use workbench_contracts::{ApiError, ErrorCode, RuntimeFileInfo};

use crate::error::CliError;

pub const RUNTIME_FILENAME: &str = ".workbench.runtime.json";
const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_mins(1);

#[derive(Debug, Clone)]
pub struct ConnectionConfig {
    pub base_url: String,
    pub bearer_token: Option<String>,
}

impl ConnectionConfig {
    /// Resolve daemon connection from explicit flags, env vars (`WORKBENCH_URL`,
    /// `WORKBENCH_AGENT_TOKEN`, `WORKBENCH_TOKEN`), or `<data_dir>/.workbench.runtime.json`.
    pub fn resolve(
        url_arg: Option<&str>,
        token_arg: Option<&str>,
        agent_token_arg: Option<&str>,
        data_dir: Option<&Path>,
    ) -> Result<Self, CliError> {
        let runtime_info = data_dir.map(read_runtime_info).transpose()?.flatten();

        let env_url = std::env::var("WORKBENCH_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let base_url = if let Some(u) = url_arg.map(str::trim).filter(|s| !s.is_empty()) {
            u.trim_end_matches('/').to_owned()
        } else if let Some(u) = env_url {
            u.trim().trim_end_matches('/').to_owned()
        } else if let Some(ref rt) = runtime_info {
            format!("http://127.0.0.1:{}", rt.port)
        } else {
            return Err(CliError::Config(
                "cannot resolve Workbench server URL: pass --url, set WORKBENCH_URL, or start the server with --data-dir".to_owned(),
            ));
        };

        let explicit_agent = agent_token_arg
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                std::env::var("WORKBENCH_AGENT_TOKEN")
                    .ok()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            });
        let explicit_owner = token_arg
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                std::env::var("WORKBENCH_TOKEN")
                    .ok()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            });

        let bearer_token = explicit_agent
            .or(explicit_owner)
            .or_else(|| runtime_info.map(|rt| rt.token).filter(|t| !t.is_empty()));

        Ok(Self {
            base_url,
            bearer_token,
        })
    }
}

pub fn read_runtime_info(data_dir: &Path) -> Result<Option<RuntimeFileInfo>, CliError> {
    let path = data_dir.join(RUNTIME_FILENAME);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)?;
    let info: RuntimeFileInfo = serde_json::from_str(&raw)?;
    Ok(Some(info))
}

pub fn default_data_dir(explicit: Option<&Path>) -> PathBuf {
    if let Some(p) = explicit {
        return p.to_path_buf();
    }
    if let Ok(env_dir) = std::env::var("WORKBENCH_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    PathBuf::from("studio_data")
}

#[derive(Clone)]
pub struct DaemonClient {
    http: reqwest::Client,
    config: ConnectionConfig,
}

impl DaemonClient {
    pub fn new(config: ConnectionConfig) -> Result<Self, CliError> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(DEFAULT_HTTP_TIMEOUT)
            .build()?;
        Ok(Self { http, config })
    }

    pub fn base_url(&self) -> &str {
        &self.config.base_url
    }

    pub async fn get_json<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<T, CliError> {
        self.request_json::<(), T>(Method::GET, path, query, None)
            .await
    }

    pub async fn post_json<B: Serialize + Sync, T: DeserializeOwned>(
        &self,
        path: &str,
        body: Option<&B>,
    ) -> Result<T, CliError> {
        self.request_json(Method::POST, path, &[], body).await
    }

    pub async fn put_json<B: Serialize + Sync, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, CliError> {
        self.request_json(Method::PUT, path, &[], Some(body)).await
    }

    pub async fn delete_json<T: DeserializeOwned>(&self, path: &str) -> Result<T, CliError> {
        self.request_json::<(), T>(Method::DELETE, path, &[], None)
            .await
    }

    pub async fn request_value(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&Value>,
    ) -> Result<Value, CliError> {
        self.request_json(method, path, query, body).await
    }

    async fn request_json<B: Serialize + Sync, T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&B>,
    ) -> Result<T, CliError> {
        let normalized = if path.starts_with('/') {
            path.to_owned()
        } else {
            format!("/{path}")
        };
        let mut url = format!("{}{}", self.config.base_url, normalized);
        if !query.is_empty() {
            let encoded_qs = encode_query(query);
            if !encoded_qs.is_empty() {
                url.push(if url.contains('?') { '&' } else { '?' });
                url.push_str(&encoded_qs);
            }
        }
        let mut req = self.http.request(method, &url);
        if let Some(ref token) = self.config.bearer_token {
            req = req.bearer_auth(token);
        }
        if let Some(payload) = body {
            req = req.json(payload);
        }

        let resp = req.send().await?;
        let status = resp.status().as_u16();
        let text = resp.text().await?;
        if !(200..300).contains(&status) {
            let api_error = parse_api_error(status, &text);
            return Err(CliError::Api { status, api_error });
        }
        if text.trim().is_empty() {
            return Ok(serde_json::from_str("null")?);
        }
        Ok(serde_json::from_str(&text)?)
    }
}

fn parse_api_error(status: u16, body: &str) -> ApiError {
    if let Ok(parsed) = serde_json::from_str::<ApiError>(body) {
        return parsed;
    }
    let code = match status {
        400 => ErrorCode::BadRequest,
        401 => ErrorCode::Unauthorized,
        403 => ErrorCode::Forbidden,
        404 => ErrorCode::NotFound,
        409 => ErrorCode::Conflict,
        422 => ErrorCode::ValidationError,
        429 => ErrorCode::RateLimited,
        502 => ErrorCode::UpstreamError,
        504 => ErrorCode::Timeout,
        _ => ErrorCode::InternalError,
    };
    let message = if body.trim().is_empty() {
        format!("HTTP {status}")
    } else {
        body.trim().to_owned()
    };
    ApiError {
        code,
        message,
        retryable: matches!(status, 429 | 502 | 503 | 504),
        details: None,
    }
}

fn encode_query(pairs: &[(&str, String)]) -> String {
    let mut out = String::new();
    for (idx, (k, v)) in pairs.iter().enumerate() {
        if idx > 0 {
            out.push('&');
        }
        percent_encode_component(k, &mut out);
        out.push('=');
        percent_encode_component(v, &mut out);
    }
    out
}

fn percent_encode_component(raw: &str, out: &mut String) {
    use std::fmt::Write as _;
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
}

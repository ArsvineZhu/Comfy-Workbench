use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::Method;
use serde::Serialize;
use serde::de::DeserializeOwned;
use workbench_contracts::{ApiError, ErrorCode, RuntimeFileInfo};
use workbench_core::{LocalOverrides, find_repo_root, read_runtime_file, resolve_data_dir};

use crate::error::CliError;

pub const RUNTIME_FILENAME: &str = ".workbench.runtime.json";
const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_mins(1);

pub(crate) fn env_non_empty(keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
pub struct ConnectionConfig {
    pub base_url: String,
    pub bearer_token: Option<String>,
}

impl ConnectionConfig {
    /// Resolve daemon connection from explicit flags, env vars (`WORKBENCH_URL`,
    /// `WORKBENCH_AGENT_TOKEN`, `WORKBENCH_TOKEN` / `COMFY_WORKBENCH_TOKEN`), or
    /// `<data_dir>/.workbench.runtime.json`.
    pub fn resolve(
        url_arg: Option<&str>,
        token_arg: Option<&str>,
        agent_token_arg: Option<&str>,
        data_dir: Option<&Path>,
    ) -> Result<Self, CliError> {
        let explicit_url = url_arg
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|u| u.trim_end_matches('/').to_owned())
            .or_else(|| {
                env_non_empty(&["WORKBENCH_URL"]).map(|u| u.trim_end_matches('/').to_owned())
            });
        let explicit_agent = agent_token_arg
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| env_non_empty(&["WORKBENCH_AGENT_TOKEN"]));
        let explicit_owner = token_arg
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| env_non_empty(&["WORKBENCH_TOKEN", "COMFY_WORKBENCH_TOKEN"]));
        let explicit_token = explicit_agent.or(explicit_owner);

        if let Some(base_url) = explicit_url {
            let bearer_token = explicit_token.or_else(|| {
                let rt = data_dir.and_then(|dir| read_runtime_info(dir).ok().flatten())?;
                (format!("http://127.0.0.1:{}", rt.port) == base_url && !rt.token.is_empty())
                    .then_some(rt.token)
            });
            return Ok(Self {
                base_url,
                bearer_token,
            });
        }

        let Some(rt) = data_dir.map(read_runtime_info).transpose()?.flatten() else {
            let detail = data_dir.map_or_else(
                || "start Comfy Workbench, pass --url, or set WORKBENCH_URL".to_owned(),
                |dir| {
                    format!(
                        "no active runtime file in '{}' (start Comfy Workbench, pass --url, or set WORKBENCH_URL)",
                        dir.display()
                    )
                },
            );
            return Err(CliError::Config(format!(
                "cannot resolve Workbench server URL: {detail}"
            )));
        };

        let base_url = format!("http://127.0.0.1:{}", rt.port);
        let bearer_token = explicit_token.or_else(|| (!rt.token.is_empty()).then_some(rt.token));
        Ok(Self {
            base_url,
            bearer_token,
        })
    }
}

pub fn read_runtime_info(data_dir: &Path) -> Result<Option<RuntimeFileInfo>, CliError> {
    read_runtime_file(data_dir)
        .map_err(|err| CliError::Config(format!("failed to read runtime file: {err}")))
}

pub fn default_data_dir(explicit: Option<&Path>) -> PathBuf {
    let env_dir = env_non_empty(&["WORKBENCH_DATA_DIR", "COMFY_STUDIO_DATA_DIR"]);
    let repo_root = find_repo_root(None);
    let local_pair = repo_root.as_deref().and_then(|root| {
        let path = root.join("local.toml");
        if !path.is_file() {
            return None;
        }
        LocalOverrides::from_file(&path).ok().map(|ov| (ov, path))
    });
    let borrowed = local_pair.as_ref().map(|(ov, p)| (ov, p.as_path()));
    resolve_data_dir(explicit, env_dir.as_deref(), borrowed, repo_root.as_deref())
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

    pub async fn get_bytes(&self, path: &str) -> Result<(Vec<u8>, String), CliError> {
        let normalized = if path.starts_with('/') {
            path.to_owned()
        } else {
            format!("/{path}")
        };
        let raw_url = format!("{}{}", self.config.base_url, normalized);
        let url = reqwest::Url::parse(&raw_url)
            .map_err(|e| CliError::Usage(format!("invalid URL: {e}")))?;
        let mut req = self
            .http
            .request(Method::GET, url)
            .header("x-workbench-transport", "cli");
        if let Some(ref token) = self.config.bearer_token {
            req = req.bearer_auth(token);
        }
        let resp = req.send().await?;
        let status = resp.status().as_u16();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let bytes = resp.bytes().await?;
        if !(200..300).contains(&status) {
            let text = String::from_utf8_lossy(&bytes);
            let api_error = parse_api_error(status, &text);
            return Err(CliError::Api { status, api_error });
        }
        Ok((bytes.to_vec(), content_type))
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
        let raw_url = format!("{}{}", self.config.base_url, normalized);
        let url = if query.is_empty() {
            reqwest::Url::parse(&raw_url)
                .map_err(|e| CliError::Usage(format!("invalid URL: {e}")))?
        } else {
            reqwest::Url::parse_with_params(&raw_url, query)
                .map_err(|e| CliError::Usage(format!("invalid URL query: {e}")))?
        };
        let mut req = self
            .http
            .request(method, url)
            .header("x-workbench-transport", "cli");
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

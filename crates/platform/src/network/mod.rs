use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderName, HeaderValue, LOCATION};
use reqwest::{Client, Method, Response, StatusCode, Url, redirect};
use thiserror::Error;

use crate::config::ConfigRegistry;
use crate::telemetry::current_trace_id;

const DEFAULT_USER_AGENT: &str = "comfy-workbench/2.0";
const DEFAULT_MAX_REDIRECTS: usize = 10;
const TRACE_HEADER_NAME: &str = "x-trace-id";

#[derive(Debug, Error)]
pub enum NetworkError {
    #[error("invalid url '{0}': {1}")]
    InvalidUrl(String, String),
    #[error("request timed out: {0}")]
    Timeout(String),
    #[error("connection failed: {0}")]
    Connect(String),
    #[error("upstream HTTP {status}: {body}")]
    HttpStatus { status: u16, body: String },
    #[error("too many redirects (limit {0})")]
    TooManyRedirects(usize),
    #[error("redirect response missing valid Location header")]
    InvalidRedirect,
    #[error("http client build error: {0}")]
    Build(String),
    #[error("http request error: {0}")]
    Request(String),
}

impl NetworkError {
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Timeout(_) | Self::Connect(_) => true,
            Self::HttpStatus { status, .. } => *status == 429 || *status >= 500,
            _ => false,
        }
    }

    pub fn from_reqwest(err: &reqwest::Error) -> Self {
        if err.is_timeout() {
            Self::Timeout(err.to_string())
        } else if err.is_connect() {
            Self::Connect(err.to_string())
        } else {
            Self::Request(err.to_string())
        }
    }
}

/// Policy-scoped HTTP client hub.
/// - `loopback()`: strictly bypasses system/env HTTP proxies (`.no_proxy()`).
/// - `external()`: honors system proxies and strips `Authorization` + GitHub
///   `Accept: application/octet-stream` headers whenever redirecting across hosts/ports.
#[derive(Debug, Clone)]
pub struct NetworkHub {
    loopback: Client,
    external: Client,
}

impl NetworkHub {
    pub fn new() -> Result<Self, NetworkError> {
        Self::with_connect_timeouts(
            ConfigRegistry::duration_secs("comfyConnectTimeoutSecs", 10),
            ConfigRegistry::duration_secs("externalConnectTimeoutSecs", 15),
        )
    }

    pub fn loopback_client_with_timeout(request_timeout: Duration) -> Result<Client, NetworkError> {
        let connect = ConfigRegistry::duration_secs("comfyConnectTimeoutSecs", 10);
        build_http_client(true, connect, Some(request_timeout))
    }

    pub fn with_connect_timeouts(
        loopback_connect: Duration,
        external_connect: Duration,
    ) -> Result<Self, NetworkError> {
        Ok(Self {
            loopback: build_http_client(true, loopback_connect, None)?,
            external: build_http_client(false, external_connect, None)?,
        })
    }

    pub fn loopback(&self) -> &Client {
        &self.loopback
    }

    pub fn external(&self) -> &Client {
        &self.external
    }

    pub fn client_for_url(&self, url: &Url) -> &Client {
        if is_loopback_host(url.host_str()) {
            &self.loopback
        } else {
            &self.external
        }
    }

    pub fn client_for_str(&self, raw_url: &str) -> &Client {
        Url::parse(raw_url).map_or(&self.external, |parsed| self.client_for_url(&parsed))
    }

    /// Execute an HTTP request following up to `max_redirects` redirects while
    /// stripping `Authorization` and rewriting GitHub `Accept: application/octet-stream`
    /// on any cross-origin redirect.
    pub async fn send_with_safe_redirects(
        &self,
        method: Method,
        url: &str,
        headers: HeaderMap,
        timeout: Option<Duration>,
        use_loopback_client: bool,
    ) -> Result<Response, NetworkError> {
        let client = if use_loopback_client {
            &self.loopback
        } else {
            self.client_for_str(url)
        };
        send_safe_redirects_inner(client, method, url, headers, timeout, DEFAULT_MAX_REDIRECTS)
            .await
    }
}

async fn send_safe_redirects_inner(
    client: &Client,
    mut method: Method,
    initial_url: &str,
    mut headers: HeaderMap,
    timeout: Option<Duration>,
    max_redirects: usize,
) -> Result<Response, NetworkError> {
    let mut current_url = Url::parse(initial_url)
        .map_err(|err| NetworkError::InvalidUrl(initial_url.to_owned(), err.to_string()))?;

    let trace_header = HeaderName::from_static(TRACE_HEADER_NAME);
    if is_loopback_host(current_url.host_str())
        && !headers.contains_key(&trace_header)
        && let Some(tid) = current_trace_id()
        && let Ok(val) = HeaderValue::from_str(&tid)
    {
        headers.insert(trace_header, val);
    }

    for _hop in 0..=max_redirects {
        let mut req = client
            .request(method.clone(), current_url.clone())
            .headers(headers.clone());
        if let Some(dur) = timeout {
            req = req.timeout(dur);
        }
        let resp = req
            .send()
            .await
            .map_err(|err| NetworkError::from_reqwest(&err))?;
        let status = resp.status();
        if !is_redirect(status) {
            return Ok(resp);
        }
        let location = resp
            .headers()
            .get(LOCATION)
            .and_then(|val| val.to_str().ok())
            .ok_or(NetworkError::InvalidRedirect)?;
        let next_url = current_url
            .join(location)
            .map_err(|err| NetworkError::InvalidUrl(location.to_owned(), err.to_string()))?;

        if is_cross_origin(&current_url, &next_url) {
            headers.remove(AUTHORIZATION);
            if let Some(accept) = headers.get(ACCEPT)
                && accept
                    .to_str()
                    .is_ok_and(|val| val.to_ascii_lowercase().contains("octet-stream"))
            {
                headers.insert(ACCEPT, HeaderValue::from_static("*/*"));
            }
        }
        if status == StatusCode::SEE_OTHER && method != Method::HEAD {
            method = Method::GET;
        }
        current_url = next_url;
    }

    Err(NetworkError::TooManyRedirects(max_redirects))
}

fn is_redirect(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

fn is_cross_origin(from: &Url, to: &Url) -> bool {
    let from_host = from.host_str().map(str::to_ascii_lowercase);
    let to_host = to.host_str().map(str::to_ascii_lowercase);
    from_host != to_host
        || from.port_or_known_default() != to.port_or_known_default()
        || (from.scheme().eq_ignore_ascii_case("https")
            && !to.scheme().eq_ignore_ascii_case("https"))
}

pub fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(
        host.map(str::to_ascii_lowercase).as_deref(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    )
}

fn build_http_client(
    no_proxy: bool,
    connect_timeout: Duration,
    request_timeout: Option<Duration>,
) -> Result<Client, NetworkError> {
    let mut builder = Client::builder()
        .redirect(redirect::Policy::none())
        .user_agent(DEFAULT_USER_AGENT)
        .connect_timeout(connect_timeout)
        .pool_max_idle_per_host(8);
    if no_proxy {
        builder = builder.no_proxy();
    }
    if let Some(timeout) = request_timeout {
        builder = builder.timeout(timeout);
    }
    builder
        .build()
        .map_err(|err| NetworkError::Build(err.to_string()))
}

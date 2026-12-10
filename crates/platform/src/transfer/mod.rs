use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::Method;
use reqwest::StatusCode;
use reqwest::header::{CONTENT_LENGTH, CONTENT_RANGE, HeaderMap, HeaderValue, RANGE};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::fs::OpenOptions;
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

use crate::files::{atomic_replace_file, sha256_file};
use crate::network::{NetworkError, NetworkHub};

const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(250);
const PROGRESS_MIN_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Error)]
pub enum TransferError {
    #[error("transfer cancelled")]
    Cancelled,
    #[error("network error: {0}")]
    Network(#[from] NetworkError),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("size mismatch for {path}: expected {expected} bytes, got {actual} bytes")]
    SizeMismatch {
        path: String,
        expected: u64,
        actual: u64,
    },
    #[error("sha256 mismatch for {path}: expected {expected}, got {actual}")]
    Sha256Mismatch {
        path: String,
        expected: String,
        actual: String,
    },
}

#[derive(Debug, Clone)]
pub struct TransferRequest {
    pub url: String,
    pub dest_path: PathBuf,
    pub headers: HeaderMap,
    pub expected_bytes: Option<u64>,
    pub expected_sha256: Option<String>,
    pub timeout: Option<Duration>,
    pub use_loopback_client: bool,
}

impl TransferRequest {
    pub fn new(url: impl Into<String>, dest_path: impl Into<PathBuf>) -> Self {
        Self {
            url: url.into(),
            dest_path: dest_path.into(),
            headers: HeaderMap::new(),
            expected_bytes: None,
            expected_sha256: None,
            timeout: Some(Duration::from_mins(2)),
            use_loopback_client: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransferProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub resumed_from_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferResult {
    pub dest_path: PathBuf,
    pub bytes: u64,
    pub sha256: String,
    pub resumed_from_bytes: u64,
}

pub type ProgressCallback = Arc<dyn Fn(TransferProgress) + Send + Sync>;

#[derive(Debug, Clone)]
pub struct TransferEngine {
    network: NetworkHub,
}

impl TransferEngine {
    pub fn new(network: NetworkHub) -> Self {
        Self { network }
    }

    /// Download `request.url` to `request.dest_path` using a sibling `.part` file,
    /// HTTP Range resume, cooperative cancellation, throttled progress reporting,
    /// blocking-thread SHA-256 verification, and atomic file replacement.
    pub async fn download_resumable(
        &self,
        request: TransferRequest,
        cancel: CancellationToken,
        on_progress: Option<ProgressCallback>,
    ) -> Result<TransferResult, TransferError> {
        if cancel.is_cancelled() {
            return Err(TransferError::Cancelled);
        }
        let part_path = part_path_for(&request.dest_path);
        let expected_sha = request
            .expected_sha256
            .as_deref()
            .map(str::to_ascii_lowercase);

        let prep_part = part_path.clone();
        let prep_dest = request.dest_path.clone();
        let prep_expected_bytes = request.expected_bytes;
        let prep_expected_sha = expected_sha.clone();
        let prep = tokio::task::spawn_blocking(move || {
            if let Some(parent) = prep_dest.parent() {
                fs::create_dir_all(parent)?;
            }
            prepare_existing_part(
                &prep_part,
                &prep_dest,
                prep_expected_bytes,
                prep_expected_sha.as_deref(),
            )
        })
        .await
        .map_err(|err| TransferError::Io(std::io::Error::other(err.to_string())))??;

        let offset = match prep {
            PartPrep::AlreadyComplete { bytes, sha256 } => {
                emit_progress(on_progress.as_ref(), bytes, Some(bytes), bytes);
                return Ok(TransferResult {
                    dest_path: request.dest_path,
                    bytes,
                    sha256,
                    resumed_from_bytes: bytes,
                });
            }
            PartPrep::ResumeFrom(off) => off,
            PartPrep::StartFresh => 0,
        };

        let response = self
            .send_download_request(&request, offset, &cancel)
            .await?;
        let (append_mode, resumed_from, total_bytes) =
            resolve_transfer_window(&response, offset, request.expected_bytes);

        let in_flight_hasher = stream_response_to_part(
            response,
            &part_path,
            append_mode,
            resumed_from,
            total_bytes,
            &cancel,
            on_progress.as_ref(),
        )
        .await?;

        let commit_dest = request.dest_path;
        let commit_expected_bytes = request.expected_bytes;
        tokio::task::spawn_blocking(move || {
            verify_and_commit_part(
                &part_path,
                &commit_dest,
                commit_expected_bytes,
                expected_sha.as_deref(),
                in_flight_hasher,
                resumed_from,
            )
        })
        .await
        .map_err(|err| TransferError::Io(std::io::Error::other(err.to_string())))?
    }

    async fn send_download_request(
        &self,
        request: &TransferRequest,
        offset: u64,
        cancel: &CancellationToken,
    ) -> Result<reqwest::Response, TransferError> {
        let mut headers = request.headers.clone();
        if offset > 0
            && let Ok(range_val) = HeaderValue::from_str(&format!("bytes={offset}-"))
        {
            headers.insert(RANGE, range_val);
        }

        let response = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(TransferError::Cancelled),
            res = self.network.send_with_safe_redirects(
                Method::GET,
                &request.url,
                headers,
                request.timeout,
                request.use_loopback_client,
            ) => res?,
        };

        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(TransferError::Network(NetworkError::HttpStatus {
                status: status.as_u16(),
                body,
            }));
        }
        Ok(response)
    }
}

fn resolve_transfer_window(
    response: &reqwest::Response,
    offset: u64,
    expected_bytes: Option<u64>,
) -> (bool, u64, Option<u64>) {
    let content_range = response
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|val| val.to_str().ok())
        .unwrap_or("");
    let append_mode = response.status() == StatusCode::PARTIAL_CONTENT
        && offset > 0
        && content_range.starts_with(&format!("bytes {offset}-"));
    let resumed_from = if append_mode { offset } else { 0 };
    let content_len = response
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|val| val.to_str().ok())
        .and_then(|val| val.parse::<u64>().ok());
    let total_bytes =
        expected_bytes.or_else(|| content_len.map(|len| len.saturating_add(resumed_from)));
    (append_mode, resumed_from, total_bytes)
}

async fn stream_response_to_part(
    response: reqwest::Response,
    part_path: &Path,
    append_mode: bool,
    resumed_from: u64,
    total_bytes: Option<u64>,
    cancel: &CancellationToken,
    on_progress: Option<&ProgressCallback>,
) -> Result<Option<Sha256>, TransferError> {
    let mut file = if append_mode {
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(part_path)
            .await?
    } else {
        OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(part_path)
            .await?
    };

    let mut in_flight_hasher = (!append_mode).then(Sha256::new);
    let mut written = resumed_from;
    let mut last_reported_bytes = resumed_from;
    let mut last_reported_at: Option<Instant> = None;
    let mut stream = response.bytes_stream();

    loop {
        let next_chunk = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                let _ = file.flush().await;
                return Err(TransferError::Cancelled);
            }
            chunk = stream.next() => chunk,
        };
        match next_chunk {
            Some(Ok(bytes)) => {
                file.write_all(&bytes).await?;
                if let Some(hasher) = &mut in_flight_hasher {
                    hasher.update(&bytes);
                }
                written = written.saturating_add(bytes.len() as u64);
                let now = Instant::now();
                let should_emit = last_reported_at.is_none_or(|prev| {
                    now.duration_since(prev) >= PROGRESS_MIN_INTERVAL
                        || written.saturating_sub(last_reported_bytes) >= PROGRESS_MIN_BYTES
                });
                if should_emit {
                    emit_progress(on_progress, written, total_bytes, resumed_from);
                    last_reported_bytes = written;
                    last_reported_at = Some(now);
                }
            }
            Some(Err(err)) => {
                let _ = file.flush().await;
                return Err(TransferError::Network(NetworkError::from_reqwest(&err)));
            }
            None => break,
        }
    }
    if written > last_reported_bytes || last_reported_at.is_none() {
        emit_progress(on_progress, written, total_bytes, resumed_from);
    }
    file.flush().await?;
    file.sync_all().await?;
    Ok(in_flight_hasher)
}

fn verify_and_commit_part(
    part_path: &Path,
    dest_path: &Path,
    expected_bytes: Option<u64>,
    expected_sha: Option<&str>,
    in_flight_hasher: Option<Sha256>,
    resumed_from: u64,
) -> Result<TransferResult, TransferError> {
    let actual_bytes = fs::metadata(part_path)?.len();
    if let Some(expected) = expected_bytes
        && actual_bytes != expected
    {
        let _ = fs::remove_file(part_path);
        return Err(TransferError::SizeMismatch {
            path: dest_path.display().to_string(),
            expected,
            actual: actual_bytes,
        });
    }

    let actual_sha = match in_flight_hasher {
        Some(hasher) => hex::encode(hasher.finalize()),
        None => sha256_file(part_path)?,
    };
    if let Some(expected) = expected_sha
        && actual_sha != expected
    {
        let _ = fs::remove_file(part_path);
        return Err(TransferError::Sha256Mismatch {
            path: dest_path.display().to_string(),
            expected: expected.to_owned(),
            actual: actual_sha,
        });
    }

    atomic_replace_file(part_path, dest_path)?;
    Ok(TransferResult {
        dest_path: dest_path.to_path_buf(),
        bytes: actual_bytes,
        sha256: actual_sha,
        resumed_from_bytes: resumed_from,
    })
}

enum PartPrep {
    StartFresh,
    ResumeFrom(u64),
    AlreadyComplete { bytes: u64, sha256: String },
}

fn prepare_existing_part(
    part_path: &Path,
    dest_path: &Path,
    expected_bytes: Option<u64>,
    expected_sha: Option<&str>,
) -> Result<PartPrep, TransferError> {
    let Ok(meta) = fs::metadata(part_path) else {
        return Ok(PartPrep::StartFresh);
    };
    if !meta.is_file() {
        return Ok(PartPrep::StartFresh);
    }
    let part_size = meta.len();
    if part_size == 0 {
        return Ok(PartPrep::StartFresh);
    }
    if let Some(expected) = expected_bytes {
        if part_size == expected {
            let actual_sha = sha256_file(part_path)?;
            if expected_sha.is_none_or(|exp| exp == actual_sha) {
                atomic_replace_file(part_path, dest_path)?;
                return Ok(PartPrep::AlreadyComplete {
                    bytes: part_size,
                    sha256: actual_sha,
                });
            }
            let _ = fs::remove_file(part_path);
            return Ok(PartPrep::StartFresh);
        }
        if part_size > expected {
            let _ = fs::remove_file(part_path);
            return Ok(PartPrep::StartFresh);
        }
    }
    Ok(PartPrep::ResumeFrom(part_size))
}

fn part_path_for(dest: &Path) -> PathBuf {
    let mut name = dest
        .file_name()
        .map_or_else(|| "download".into(), std::ffi::OsStr::to_os_string);
    name.push(".part");
    dest.with_file_name(name)
}

fn emit_progress(
    callback: Option<&ProgressCallback>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    resumed_from_bytes: u64,
) {
    if let Some(cb) = callback {
        cb(TransferProgress {
            downloaded_bytes,
            total_bytes,
            resumed_from_bytes,
        });
    }
}

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::layer::{Context, Layered, SubscriberExt};
use tracing_subscriber::registry::LookupSpan;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer, Registry, reload};
use uuid::Uuid;

const MAX_DIAGNOSTICS_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ROTATED_FILES: usize = 3;
const SECRET_KEYS: &[&str] = &[
    "authorization",
    "api_key",
    "apikey",
    "token",
    "secret",
    "password",
];
const TOKEN_PREFIXES: &[&str] = &["cw_ag_", "github_pat_", "ghp_", "hf_", "sk-"];

tokio::task_local! { static TASK_TRACE: TraceContext; }
type ReloadHandle = reload::Handle<Option<DiagnosticsJsonLayer>, Layered<EnvFilter, Registry>>;
static RELOAD_HANDLE: OnceLock<ReloadHandle> = OnceLock::new();

#[derive(Debug, Error)]
pub enum TelemetryError {
    #[error("telemetry i/o error: {0}")]
    Io(#[from] io::Error),
    #[error("failed to reload diagnostics sink: {0}")]
    Reload(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceContext {
    pub trace_id: String,
    pub span_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
}

impl TraceContext {
    #[must_use]
    pub fn new() -> Self {
        Self {
            trace_id: new_id(32),
            span_id: new_id(16),
            parent_span_id: None,
        }
    }
    #[must_use]
    pub fn from_trace_id(raw: impl AsRef<str>) -> Self {
        let t = raw.as_ref().trim();
        let tid = if is_valid_trace_id(t) {
            t.to_owned()
        } else {
            new_id(32)
        };
        Self {
            trace_id: tid,
            span_id: new_id(16),
            parent_span_id: None,
        }
    }
    #[must_use]
    pub fn child_span(&self) -> Self {
        Self {
            trace_id: self.trace_id.clone(),
            span_id: new_id(16),
            parent_span_id: Some(self.span_id.clone()),
        }
    }
}

impl Default for TraceContext {
    fn default() -> Self {
        Self::new()
    }
}

#[must_use]
pub fn is_valid_trace_id(c: &str) -> bool {
    !c.is_empty()
        && c.len() <= 64
        && c.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn new_id(len: usize) -> String {
    let mut s = Uuid::new_v4().simple().to_string();
    s.truncate(len);
    s
}

pub async fn with_trace_context<F: Future>(ctx: TraceContext, fut: F) -> F::Output {
    TASK_TRACE.scope(ctx, fut).await
}

#[must_use]
pub fn current_trace_context() -> Option<TraceContext> {
    TASK_TRACE.try_with(Clone::clone).ok()
}

#[must_use]
pub fn current_trace_id() -> Option<String> {
    current_trace_context().map(|c| c.trace_id)
}

pub fn spawn_traced<F: Future + Send + 'static>(fut: F) -> tokio::task::JoinHandle<F::Output>
where
    F::Output: Send + 'static,
{
    match current_trace_context() {
        Some(ctx) => tokio::spawn(with_trace_context(ctx, fut)),
        None => tokio::spawn(fut),
    }
}

/// Redact bearer tokens, API keys, JSON credentials, and known token prefixes before logging.
#[must_use]
pub fn redact_secrets(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let lb = lower.as_bytes();
    let is_start = |b: u8| matches!(b, b'a' | b'b' | b'c' | b'g' | b'h' | b'p' | b's' | b't');
    let (mut out, mut pos) = (String::with_capacity(input.len()), 0);
    while pos < input.len() {
        if !is_start(lb[pos]) {
            let next = lb[pos..]
                .iter()
                .position(|&b| is_start(b))
                .map_or(input.len(), |o| pos + o);
            out.push_str(&input[pos..next]);
            pos = next;
            continue;
        }
        let boundary = pos == 0 || !(lb[pos - 1].is_ascii_alphanumeric() || lb[pos - 1] == b'_');
        if let Some(n) = redact_at(&input[pos..], &lower[pos..], boundary, &mut out) {
            pos += n;
        } else {
            out.push_str(&input[pos..=pos]);
            pos += 1;
        }
    }
    out
}

fn kv_sep_len(after: &str) -> Option<usize> {
    let b = after.as_bytes();
    let ws = |mut i: usize| {
        while b.get(i).is_some_and(|c| matches!(c, b' ' | b'\t')) {
            i += 1;
        }
        i
    };
    let i = ws(usize::from(matches!(b.first(), Some(b'"' | b'\''))));
    matches!(b.get(i), Some(b'=' | b':')).then(|| ws(i + 1))
}

fn consume_val(rest: &str, lower: &str, out: &mut String) -> usize {
    let bytes = rest.as_bytes();
    if let Some(&q @ (b'"' | b'\'')) = bytes.first() {
        out.push(q as char);
        out.push_str("[REDACTED]");
        let mut esc = false;
        for (idx, &b) in bytes[1..].iter().enumerate() {
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == q {
                out.push(q as char);
                return idx + 2;
            }
        }
        return bytes.len();
    }
    if let Some(s) = ["bearer ", "basic "]
        .iter()
        .find(|s| lower.starts_with(**s))
    {
        let off = s.len() + bytes[s.len()..].iter().take_while(|&&b| b == b' ').count();
        out.push_str(&rest[..off]);
        return off + consume_val(&rest[off..], &lower[off..], out);
    }
    out.push_str("[REDACTED]");
    rest.find(|c: char| c.is_whitespace() || matches!(c, '&' | '"' | '\'' | ',' | ';' | '}'))
        .unwrap_or(rest.len())
}

fn redact_at(slice: &str, lower: &str, is_boundary: bool, out: &mut String) -> Option<usize> {
    if is_boundary
        && let Some((k, sep)) = SECRET_KEYS.iter().find_map(|k| {
            lower
                .starts_with(k)
                .then(|| kv_sep_len(&lower[k.len()..]).map(|s| (*k, s)))
                .flatten()
        })
    {
        let plen = k.len() + sep;
        out.push_str(&slice[..plen]);
        return Some(plen + consume_val(&slice[plen..], &lower[plen..], out));
    }
    if lower.starts_with("bearer ") {
        return Some(consume_val(slice, lower, out));
    }
    let p = TOKEN_PREFIXES.iter().find(|p| lower.starts_with(**p))?;
    let vlen = slice[p.len()..]
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        .count();
    (vlen >= 6).then(|| {
        out.push_str(&slice[..p.len()]);
        out.push_str("[REDACTED]");
        p.len() + vlen
    })
}

/// Phase 1 telemetry initialization before `InstanceLock` acquisition.
pub fn init_early_telemetry(backend_log: Option<&Path>) -> Result<(), TelemetryError> {
    if RELOAD_HANDLE.get().is_some() {
        return Ok(());
    }
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,tower_http=info"));
    let (reload_layer, handle) = reload::Layer::new(None::<DiagnosticsJsonLayer>);
    let base = Registry::default().with(filter).with(reload_layer);
    let ok = match backend_log {
        Some(p) => {
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent)?;
            }
            let f = OpenOptions::new().create(true).append(true).open(p)?;
            base.with(
                tracing_subscriber::fmt::layer()
                    .with_writer(Mutex::new(f))
                    .with_ansi(false),
            )
            .try_init()
            .is_ok()
        }
        None => base
            .with(tracing_subscriber::fmt::layer().with_writer(io::stderr))
            .try_init()
            .is_ok(),
    };
    if ok {
        let _ = RELOAD_HANDLE.set(handle);
    }
    Ok(())
}

/// Phase 2 telemetry attachment: binds `<data_dir>/logs/diagnostics.jsonl` after `InstanceLock`.
pub fn attach_diagnostics_sink(data_dir: &Path) -> Result<PathBuf, TelemetryError> {
    if RELOAD_HANDLE.get().is_none() {
        init_early_telemetry(None)?;
    }
    let logs_dir = data_dir.join("logs");
    fs::create_dir_all(&logs_dir)?;
    let log_path = logs_dir.join("diagnostics.jsonl");
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)?;
    let bytes = file.metadata().map_or(0, |m| m.len());
    let layer = DiagnosticsJsonLayer(Arc::new(Mutex::new((log_path.clone(), file, bytes))));
    if let Some(handle) = RELOAD_HANDLE.get() {
        handle
            .reload(Some(layer))
            .map_err(|e| TelemetryError::Reload(e.to_string()))?;
    }
    Ok(log_path)
}

#[derive(Clone)]
struct DiagnosticsJsonLayer(Arc<Mutex<(PathBuf, File, u64)>>);

impl<S: Subscriber + for<'a> LookupSpan<'a>> Layer<S> for DiagnosticsJsonLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let mut v = EventVisitor {
            obj: Map::new(),
            fields: Map::new(),
        };
        v.obj
            .insert("timestamp".into(), Utc::now().to_rfc3339().into());
        v.obj
            .insert("level".into(), event.metadata().level().as_str().into());
        v.obj
            .insert("target".into(), event.metadata().target().into());
        event.record(&mut v);
        if let Some(t) = current_trace_context() {
            v.obj.entry("traceId").or_insert_with(|| t.trace_id.into());
            v.obj.entry("spanId").or_insert_with(|| t.span_id.into());
        }
        if !v.fields.is_empty() {
            v.obj.insert("fields".into(), Value::Object(v.fields));
        }
        let Ok(line) = serde_json::to_string(&Value::Object(v.obj)) else {
            return;
        };
        let Ok(mut state) = self.0.lock() else { return };
        let (ref path, ref mut file, ref mut written) = *state;
        let bytes = line.as_bytes();
        if written.saturating_add(bytes.len() as u64) > MAX_DIAGNOSTICS_BYTES {
            let _ = file.flush();
            for idx in (1..=MAX_ROTATED_FILES).rev() {
                let src = if idx == 1 {
                    path.clone()
                } else {
                    path.with_extension(format!("{}.jsonl", idx - 1))
                };
                if src.exists() {
                    let _ = fs::rename(&src, path.with_extension(format!("{idx}.jsonl")));
                }
            }
            if let Ok(fresh) = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(path)
            {
                *file = fresh;
                *written = 0;
            }
        }
        if file.write_all(bytes).is_ok() {
            let _ = file.write_all(b"\n");
            *written = written.saturating_add(bytes.len() as u64 + 1);
        }
    }
}

struct EventVisitor {
    obj: Map<String, Value>,
    fields: Map<String, Value>,
}

impl EventVisitor {
    fn put(&mut self, name: &str, value: &str) {
        let non_empty = !value.trim().is_empty();
        match name {
            "message" => {
                self.obj
                    .insert("message".into(), redact_secrets(value).into());
            }
            "trace_id" | "traceId" if non_empty => {
                self.obj.insert("traceId".into(), value.into());
            }
            "span_id" | "spanId" if non_empty => {
                self.obj.insert("spanId".into(), value.into());
            }
            "job_id" | "jobId" if non_empty => {
                self.obj.insert("jobId".into(), value.into());
            }
            other => {
                self.fields
                    .insert(other.into(), redact_secrets(value).into());
            }
        }
    }
}

impl Visit for EventVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.put(field.name(), value);
    }
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let s = format!("{value:?}");
        self.put(
            field.name(),
            s.strip_prefix('"')
                .and_then(|x| x.strip_suffix('"'))
                .unwrap_or(&s),
        );
    }
}

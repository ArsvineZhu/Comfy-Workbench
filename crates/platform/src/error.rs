use std::fmt;

use workbench_contracts::{ApiError, ApiErrorDetails, ErrorCode, GrantRequiredDetails};

use crate::config::{LocalConfigError, LockError, ManifestError};
use crate::files::FileError;
use crate::jobs::JobError;
use crate::network::NetworkError;
use crate::process::{ProcessError, RpcClientError};
use crate::secrets::SecretError;
use crate::store::StoreError;
use crate::telemetry::{current_trace_context, redact_secrets};
use crate::transfer::TransferError;

/// Two-plane error carrier separating internal diagnostics from safe user-facing `ApiError`.
#[derive(Debug, Clone)]
pub struct DiagnosticError {
    pub code: ErrorCode,
    pub safe_message: String,
    pub message_key: Option<String>,
    pub retryable: bool,
    pub details: Option<ApiErrorDetails>,
    pub internal_detail: String,
    pub source_context: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
}

macro_rules! simple_diag_ctor {
    ($($fn_name:ident => $code:expr),+ $(,)?) => {
        $(#[must_use] pub fn $fn_name(safe_message: impl Into<String>) -> Self {
            let msg = safe_message.into();
            Self::new($code, msg.clone(), msg)
        })+
    };
}

macro_rules! diag_setter {
    ($fn_name:ident, $field:ident : $ty:ty => $val:expr) => {
        #[must_use]
        pub fn $fn_name(mut self, $field: $ty) -> Self {
            self.$field = $val;
            self
        }
    };
}

impl DiagnosticError {
    #[must_use]
    pub fn new(
        code: ErrorCode,
        safe_message: impl Into<String>,
        internal_detail: impl Into<String>,
    ) -> Self {
        let trace = current_trace_context();
        let key = match code {
            ErrorCode::GrantRequired => "errors.grantRequired",
            ErrorCode::Unauthorized => "errors.unauthorized",
            ErrorCode::Forbidden => "errors.forbidden",
            ErrorCode::NotFound => "errors.notFound",
            ErrorCode::Conflict => "errors.conflict",
            ErrorCode::ValidationError => "errors.validation",
            ErrorCode::BadRequest => "errors.badRequest",
            ErrorCode::RateLimited => "errors.rateLimited",
            ErrorCode::UpstreamError => "errors.upstream",
            ErrorCode::Timeout => "errors.timeout",
            ErrorCode::Cancelled => "errors.cancelled",
            ErrorCode::InternalError => "errors.internal",
        };
        Self {
            code,
            safe_message: safe_message.into(),
            message_key: Some(key.to_owned()),
            retryable: matches!(
                code,
                ErrorCode::RateLimited | ErrorCode::UpstreamError | ErrorCode::Timeout
            ),
            details: None,
            internal_detail: internal_detail.into(),
            source_context: None,
            trace_id: trace.as_ref().map(|c| c.trace_id.clone()),
            span_id: trace.map(|c| c.span_id),
        }
    }

    #[must_use]
    pub fn internal(ctx: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::new(
            ErrorCode::InternalError,
            "An internal workbench error occurred.",
            detail,
        )
        .with_context(ctx)
    }

    #[must_use]
    pub fn upstream(
        ctx: impl Into<String>,
        safe: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self::new(ErrorCode::UpstreamError, safe, detail)
            .with_context(ctx)
            .with_retryable(true)
    }

    #[must_use]
    pub fn timeout(
        ctx: impl Into<String>,
        safe: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self::new(ErrorCode::Timeout, safe, detail)
            .with_context(ctx)
            .with_retryable(true)
    }

    simple_diag_ctor!(
        not_found => ErrorCode::NotFound, bad_request => ErrorCode::BadRequest,
        validation => ErrorCode::ValidationError, conflict => ErrorCode::Conflict,
        unauthorized => ErrorCode::Unauthorized, forbidden => ErrorCode::Forbidden,
        cancelled => ErrorCode::Cancelled,
    );

    #[must_use]
    pub fn grant_required(details: GrantRequiredDetails, safe_message: impl Into<String>) -> Self {
        Self::new(ErrorCode::GrantRequired, safe_message.into(), String::new())
            .with_details(ApiErrorDetails::GrantRequired(details))
    }

    diag_setter!(with_context, source_context: impl Into<String> => Some(source_context.into()));
    diag_setter!(with_message_key, message_key: impl Into<String> => Some(message_key.into()));
    diag_setter!(with_retryable, retryable: bool => retryable);
    diag_setter!(with_details, details: ApiErrorDetails => Some(details));
    diag_setter!(with_trace_id, trace_id: impl Into<String> => Some(trace_id.into()));

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.log_diagnostic();
        let mut api = ApiError::new(self.code, self.safe_message.clone()).retryable(self.retryable);
        if let Some(key) = &self.message_key {
            api = api.with_message_key(key.clone());
        }
        if let Some(tid) = &self.trace_id {
            api = api.with_trace_id(tid.clone());
        }
        if let Some(details) = &self.details {
            api = api.with_details(details.clone());
        }
        api
    }

    pub fn log_diagnostic(&self) {
        let redacted = redact_secrets(&self.internal_detail);
        let ctx = self.source_context.as_deref().unwrap_or("workbench");
        let (tid, sid) = (
            self.trace_id.as_deref().unwrap_or(""),
            self.span_id.as_deref().unwrap_or(""),
        );
        if matches!(
            self.code,
            ErrorCode::InternalError | ErrorCode::UpstreamError | ErrorCode::Timeout
        ) {
            tracing::error!(trace_id = tid, span_id = sid, error_code = ?self.code, source_context = ctx, internal_detail = %redacted, "{}", self.safe_message);
        } else {
            tracing::warn!(trace_id = tid, span_id = sid, error_code = ?self.code, source_context = ctx, internal_detail = %redacted, "{}", self.safe_message);
        }
    }
}

impl fmt::Display for DiagnosticError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.safe_message)
    }
}
impl std::error::Error for DiagnosticError {}

fn d_ctx(
    code: ErrorCode,
    ctx: &'static str,
    safe: &str,
    err: &dyn fmt::Display,
) -> DiagnosticError {
    DiagnosticError::new(code, safe, err.to_string()).with_context(ctx)
}

fn d_int(ctx: &'static str, key: &'static str, err: &dyn fmt::Display) -> DiagnosticError {
    DiagnosticError::internal(ctx, err.to_string()).with_message_key(key)
}

macro_rules! impl_from_diag {
    ($($err:ty => |$e:ident| $body:expr),+ $(,)?) => {
        $(
            impl From<$err> for DiagnosticError { fn from(e: $err) -> Self { Self::from(&e) } }
            impl From<&$err> for DiagnosticError { fn from($e: &$err) -> Self { $body } }
        )+
    };
}

impl_from_diag!(
    StoreError => |e| d_int("platform::store", "errors.store", e),
    ProcessError => |e| d_int("platform::process", "errors.process", e),
    LocalConfigError => |e| DiagnosticError::internal("platform::config::local", e.to_string()),
    ManifestError => |e| DiagnosticError::internal("platform::config::manifest", e.to_string()),
    FileError => |e| match e {
        FileError::Io(_) | FileError::Json(_) => d_int("platform::files", "errors.fileIo", e),
        _ => d_ctx(ErrorCode::BadRequest, "platform::files", "Invalid file identifier or path.", e).with_message_key("errors.invalidPath"),
    },
    JobError => |e| match e {
        JobError::NotFound(id) => DiagnosticError::not_found(format!("Job '{id}' was not found.")).with_context("platform::jobs").with_message_key("errors.jobNotFound"),
        JobError::InvalidPromptId { .. } => d_ctx(ErrorCode::BadRequest, "platform::jobs", "Invalid job prompt identifier.", e),
        JobError::InvalidTransition { .. } => d_ctx(ErrorCode::Conflict, "platform::jobs", "Job state does not allow this action.", e),
        _ => d_int("platform::jobs", "errors.jobStore", e),
    },
    NetworkError => |e| match e {
        NetworkError::InvalidUrl(_, _) => d_ctx(ErrorCode::BadRequest, "platform::network", "Invalid network URL.", e),
        NetworkError::Timeout(_) => DiagnosticError::timeout("platform::network", "Upstream request timed out.", e.to_string()),
        NetworkError::HttpStatus { status: 429, .. } => d_ctx(ErrorCode::RateLimited, "platform::network", "Upstream service rate-limited the request.", e).with_retryable(true),
        _ => DiagnosticError::upstream("platform::network", "Upstream network request failed.", e.to_string()).with_retryable(e.is_retryable()),
    },
    TransferError => |e| match e {
        TransferError::Cancelled => DiagnosticError::cancelled("Transfer cancelled.").with_context("platform::transfer"),
        TransferError::Network(net) => Self::from(net),
        TransferError::Io(_) => DiagnosticError::internal("platform::transfer", e.to_string()),
        _ => DiagnosticError::upstream("platform::transfer", "Downloaded artifact failed integrity verification.", e.to_string()),
    },
    RpcClientError => |e| if e.is_cancelled() {
        DiagnosticError::cancelled("Worker operation was cancelled.").with_context("platform::jsonrpc")
    } else if matches!(e, RpcClientError::Timeout(_)) {
        DiagnosticError::timeout("platform::jsonrpc", "Worker RPC call timed out.", e.to_string())
    } else {
        DiagnosticError::upstream("platform::jsonrpc", "Worker RPC operation failed.", e.to_string())
    },
    SecretError => |e| match e {
        SecretError::InvalidKey => DiagnosticError::bad_request("Secret key must not be empty.").with_context("platform::secrets"),
        _ => d_int("platform::secrets", "errors.secrets", e),
    },
    LockError => |e| match e {
        LockError::AlreadyLocked => DiagnosticError::conflict("Another Comfy Workbench instance is already using this data directory.").with_context("platform::config::lock"),
        _ => DiagnosticError::internal("platform::config::lock", e.to_string()),
    },
);

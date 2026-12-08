use thiserror::Error;
use workbench_contracts::{ApiError, ErrorCode, GrantRequiredDetails};

#[derive(Debug, Error)]
pub enum CliError {
    #[error("configuration error: {0}")]
    Config(String),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("http transport error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("store error: {0}")]
    Store(#[from] workbench_platform::store::StoreError),
    #[error("file error: {0}")]
    File(#[from] workbench_platform::files::FileError),
    #[error("core error: {0}")]
    Core(#[from] workbench_core::CoreError),
    #[error("mcp error: {0}")]
    Mcp(#[from] workbench_mcp::McpError),
    #[error("auth error: {0}")]
    Auth(#[from] workbench_auth::AuthError),
    #[error("api error ({status}): {api_error:?}")]
    Api { status: u16, api_error: ApiError },
    #[error("{0}")]
    Usage(String),
}

impl CliError {
    pub fn format_human(&self) -> String {
        if let Self::Api { status, api_error } = self
            && api_error.code == ErrorCode::GrantRequired
        {
            return format_grant_required(*status, api_error);
        }
        if let Self::Api { status, api_error } = self {
            return format!(
                "Error [{:?}] (HTTP {}): {}",
                api_error.code, status, api_error.message
            );
        }
        self.to_string()
    }

    pub fn to_json_value(&self) -> serde_json::Value {
        match self {
            Self::Api { status, api_error } => serde_json::json!({
                "ok": false,
                "status": status,
                "error": api_error,
            }),
            other => serde_json::json!({
                "ok": false,
                "error": {
                    "code": "CLI_ERROR",
                    "message": other.to_string(),
                }
            }),
        }
    }
}

fn format_grant_required(status: u16, api_error: &ApiError) -> String {
    let parsed_details = api_error
        .details
        .as_ref()
        .and_then(|v| serde_json::from_value::<GrantRequiredDetails>(v.clone()).ok());
    if let Some(details) = parsed_details {
        format!(
            "Access denied (HTTP {status} / GRANT_REQUIRED): {}\n  Resource: {:?} `{}`\n  Suggested access: {:?}\n  Hint: ask the Workbench owner to grant this agent token access via `workbench agent grant` or the Studio Agent Access panel.",
            api_error.message, details.resource_kind, details.resource_id, details.suggested_access
        )
    } else {
        format!(
            "Access denied (HTTP {status} / GRANT_REQUIRED): {}\n  Hint: ask the Workbench owner to grant this agent token access.",
            api_error.message
        )
    }
}

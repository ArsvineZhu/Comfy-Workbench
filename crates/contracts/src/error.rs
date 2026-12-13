use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::auth::{AccessLevel, ResourceKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    GrantRequired,
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    ValidationError,
    BadRequest,
    RateLimited,
    UpstreamError,
    Timeout,
    Cancelled,
    InternalError,
}

impl ErrorCode {
    #[must_use]
    pub const fn from_http_status(status: u16) -> Self {
        match status {
            401 => Self::Unauthorized,
            403 => Self::Forbidden,
            404 => Self::NotFound,
            409 => Self::Conflict,
            422 => Self::ValidationError,
            429 => Self::RateLimited,
            502 | 503 => Self::UpstreamError,
            408 | 504 => Self::Timeout,
            400..=499 => Self::BadRequest,
            _ => Self::InternalError,
        }
    }

    #[must_use]
    pub const fn http_status(self) -> u16 {
        match self {
            Self::Unauthorized => 401,
            Self::GrantRequired | Self::Forbidden => 403,
            Self::NotFound => 404,
            Self::Conflict | Self::Cancelled => 409,
            Self::BadRequest => 400,
            Self::ValidationError => 422,
            Self::RateLimited => 429,
            Self::UpstreamError => 502,
            Self::Timeout => 504,
            Self::InternalError => 500,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GrantRequiredDetails {
    pub resource_kind: ResourceKind,
    pub resource_id: String,
    pub suggested_access: AccessLevel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComfyNodeErrorDetail {
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub class_type: Option<String>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub details: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ApiErrorDetails {
    GrantRequired(GrantRequiredDetails),
    #[serde(rename_all = "camelCase")]
    WorkflowModeError {
        mode_error_code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        field: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ComfyNodeErrors {
        node_errors: Vec<ComfyNodeErrorDetail>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub message_key: Option<String>,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub details: Option<ApiErrorDetails>,
}

impl ApiError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            message_key: None,
            retryable: false,
            trace_id: None,
            details: None,
        }
    }

    pub fn retryable(mut self, retryable: bool) -> Self {
        self.retryable = retryable;
        self
    }

    pub fn with_message_key(mut self, key: impl Into<String>) -> Self {
        self.message_key = Some(key.into());
        self
    }

    pub fn with_trace_id(mut self, trace_id: impl Into<String>) -> Self {
        self.trace_id = Some(trace_id.into());
        self
    }

    pub fn with_details(mut self, details: ApiErrorDetails) -> Self {
        self.details = Some(details);
        self
    }

    pub fn grant_required(details: &GrantRequiredDetails, message: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::GrantRequired,
            message: message.into(),
            message_key: Some("errors.grantRequired".to_owned()),
            retryable: false,
            trace_id: None,
            details: Some(ApiErrorDetails::GrantRequired(details.clone())),
        }
    }
}

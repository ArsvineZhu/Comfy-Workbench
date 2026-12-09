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
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub details: Option<ApiErrorDetails>,
}

impl ApiError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: false,
            details: None,
        }
    }

    pub fn retryable(mut self, retryable: bool) -> Self {
        self.retryable = retryable;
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
            retryable: false,
            details: Some(ApiErrorDetails::GrantRequired(details.clone())),
        }
    }
}

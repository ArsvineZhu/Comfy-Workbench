use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use workbench_assets::AssetError;
use workbench_auth::AuthError;
use workbench_compute::ComputeError;
use workbench_contracts::{ApiError, ErrorCode};
use workbench_core::CoreError;
use workbench_dictionary::DictionaryError;
use workbench_generation::GenerationError;
use workbench_models::ModelError;
use workbench_platform::error::DiagnosticError;
use workbench_platform::files::FileError;
use workbench_platform::jobs::JobError;
use workbench_platform::store::StoreError;
use workbench_platform::telemetry::current_trace_id;
use workbench_training::TrainingError;
use workbench_vision::VisionError;
use workbench_workflows::WorkflowError;

pub type ApiResult<T> = Result<T, ApiResponseError>;

#[derive(Debug, Clone)]
pub struct ApiResponseError {
    pub error: Box<ApiError>,
    status_override: Option<StatusCode>,
}

impl ApiResponseError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            error: Box::new(ApiError::new(code, message)),
            status_override: None,
        }
    }

    pub fn with_status(status: StatusCode, code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            error: Box::new(ApiError::new(code, message)),
            status_override: Some(status),
        }
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Unauthorized, message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Forbidden, message)
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::BadRequest, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, message)
    }

    pub fn status_code(&self) -> StatusCode {
        if let Some(status) = self.status_override {
            return status;
        }
        StatusCode::from_u16(self.error.code.http_status())
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
    }
}

impl IntoResponse for ApiResponseError {
    fn into_response(mut self) -> Response {
        if self.error.trace_id.is_none() {
            self.error.trace_id = current_trace_id();
        }
        (self.status_code(), Json(self.error)).into_response()
    }
}

impl From<ApiError> for ApiResponseError {
    fn from(mut error: ApiError) -> Self {
        if error.trace_id.is_none() {
            error.trace_id = current_trace_id();
        }
        Self {
            error: Box::new(error),
            status_override: None,
        }
    }
}

impl From<DiagnosticError> for ApiResponseError {
    fn from(err: DiagnosticError) -> Self {
        Self::from(err.to_api_error())
    }
}

macro_rules! impl_from_domain_error {
    ($($err:ty),+ $(,)?) => {
        $(
            impl From<$err> for ApiResponseError {
                fn from(err: $err) -> Self {
                    Self::from(err.to_api_error())
                }
            }
        )+
    };
}

impl_from_domain_error!(
    CoreError,
    AuthError,
    AssetError,
    ModelError,
    GenerationError,
    ComputeError,
    WorkflowError,
    DictionaryError,
    VisionError,
    TrainingError,
    JobError,
    StoreError,
    FileError,
);

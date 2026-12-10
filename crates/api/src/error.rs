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
use workbench_platform::files::FileError;
use workbench_platform::jobs::JobError;
use workbench_platform::store::StoreError;
use workbench_training::TrainingError;
use workbench_vision::VisionError;
use workbench_workflows::WorkflowError;

pub type ApiResult<T> = Result<T, ApiResponseError>;

#[derive(Debug, Clone)]
pub struct ApiResponseError {
    pub error: ApiError,
    status_override: Option<StatusCode>,
}

impl ApiResponseError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            error: ApiError::new(code, message),
            status_override: None,
        }
    }

    pub fn with_status(status: StatusCode, code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            error: ApiError::new(code, message),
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
        match self.error.code {
            ErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
            ErrorCode::GrantRequired | ErrorCode::Forbidden => StatusCode::FORBIDDEN,
            ErrorCode::NotFound => StatusCode::NOT_FOUND,
            ErrorCode::Conflict | ErrorCode::Cancelled => StatusCode::CONFLICT,
            ErrorCode::BadRequest => StatusCode::BAD_REQUEST,
            ErrorCode::ValidationError => StatusCode::UNPROCESSABLE_ENTITY,
            ErrorCode::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::UpstreamError => StatusCode::BAD_GATEWAY,
            ErrorCode::Timeout => StatusCode::GATEWAY_TIMEOUT,
            ErrorCode::InternalError => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl IntoResponse for ApiResponseError {
    fn into_response(self) -> Response {
        (self.status_code(), Json(self.error)).into_response()
    }
}

impl From<ApiError> for ApiResponseError {
    fn from(error: ApiError) -> Self {
        Self {
            error,
            status_override: None,
        }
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

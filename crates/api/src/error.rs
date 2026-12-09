use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use workbench_assets::AssetError;
use workbench_auth::AuthError;
use workbench_compute::ComputeError;
use workbench_contracts::{ApiError, ApiErrorDetails, ErrorCode};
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
pub struct ApiResponseError(pub ApiError);

impl ApiResponseError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self(ApiError::new(code, message))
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
        match self.0.code {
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
        (self.status_code(), Json(self.0)).into_response()
    }
}

impl From<ApiError> for ApiResponseError {
    fn from(err: ApiError) -> Self {
        Self(err)
    }
}

impl From<CoreError> for ApiResponseError {
    fn from(err: CoreError) -> Self {
        Self(err.to_api_error())
    }
}

impl From<AuthError> for ApiResponseError {
    fn from(err: AuthError) -> Self {
        Self(err.to_api_error())
    }
}

impl From<AssetError> for ApiResponseError {
    fn from(err: AssetError) -> Self {
        Self(err.to_api_error())
    }
}

impl From<ModelError> for ApiResponseError {
    fn from(err: ModelError) -> Self {
        Self(err.to_api_error())
    }
}

impl From<GenerationError> for ApiResponseError {
    fn from(err: GenerationError) -> Self {
        Self(err.to_api_error())
    }
}

impl From<ComputeError> for ApiResponseError {
    fn from(err: ComputeError) -> Self {
        Self(err.to_api_error())
    }
}

impl From<WorkflowError> for ApiResponseError {
    fn from(err: WorkflowError) -> Self {
        let api_err = match err {
            WorkflowError::GrantRequired(details) => {
                ApiError::grant_required(&details, "Grant required for workflow resource")
            }
            WorkflowError::Forbidden(msg) => ApiError::new(ErrorCode::Forbidden, msg),
            WorkflowError::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg),
            WorkflowError::Conflict(msg) => ApiError::new(ErrorCode::Conflict, msg),
            WorkflowError::Validation(msg) | WorkflowError::InvalidWorkflow(msg) => {
                ApiError::new(ErrorCode::ValidationError, msg)
            }
            WorkflowError::ModeError {
                code,
                field,
                message,
            } => ApiError::new(ErrorCode::ValidationError, message).with_details(
                ApiErrorDetails::WorkflowModeError {
                    mode_error_code: code,
                    field: (!field.is_empty()).then_some(field),
                },
            ),
            WorkflowError::Store(_) | WorkflowError::Io(_) | WorkflowError::Json(_) => {
                ApiError::new(ErrorCode::InternalError, err.to_string())
            }
        };
        Self(api_err)
    }
}

impl From<DictionaryError> for ApiResponseError {
    fn from(err: DictionaryError) -> Self {
        let api_err = match err {
            DictionaryError::InvalidRule(msg) | DictionaryError::InvalidTag(msg) => {
                ApiError::new(ErrorCode::ValidationError, msg)
            }
            other => ApiError::new(ErrorCode::InternalError, other.to_string()),
        };
        Self(api_err)
    }
}

impl From<VisionError> for ApiResponseError {
    fn from(err: VisionError) -> Self {
        let api_err = match err {
            VisionError::Auth(e) => e.to_api_error(),
            VisionError::Asset(e) => e.to_api_error(),
            VisionError::Model(e) => e.to_api_error(),
            VisionError::Compute(e) => e.to_api_error(),
            VisionError::NotFound(msg) | VisionError::ModelMissing(msg) => {
                ApiError::new(ErrorCode::NotFound, msg)
            }
            VisionError::InvalidInput(msg) => ApiError::new(ErrorCode::BadRequest, msg),
            VisionError::File(e) => ApiError::new(ErrorCode::BadRequest, e.to_string()),
            VisionError::Timeout(msg) => ApiError::new(ErrorCode::Timeout, msg).retryable(true),
            VisionError::Cancelled => ApiError::new(ErrorCode::Cancelled, "Vision job cancelled"),
            VisionError::Rpc(e) => ApiError::new(ErrorCode::UpstreamError, e.to_string()),
            VisionError::Store(_)
            | VisionError::Job(_)
            | VisionError::Process(_)
            | VisionError::Io(_)
            | VisionError::Json(_)
            | VisionError::Internal(_) => ApiError::new(ErrorCode::InternalError, err.to_string()),
        };
        Self(api_err)
    }
}

impl From<TrainingError> for ApiResponseError {
    fn from(err: TrainingError) -> Self {
        let api_err = match err {
            TrainingError::Auth(e) => e.to_api_error(),
            TrainingError::Asset(e) => e.to_api_error(),
            TrainingError::Compute(e) => e.to_api_error(),
            TrainingError::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg),
            TrainingError::Conflict(msg) => ApiError::new(ErrorCode::Conflict, msg),
            TrainingError::InvalidInput(msg) => ApiError::new(ErrorCode::ValidationError, msg),
            TrainingError::File(e) => ApiError::new(ErrorCode::BadRequest, e.to_string()),
            TrainingError::Cancelled => ApiError::new(ErrorCode::Cancelled, "Training cancelled"),
            TrainingError::Job(_)
            | TrainingError::Store(_)
            | TrainingError::Io(_)
            | TrainingError::Image(_)
            | TrainingError::Json(_)
            | TrainingError::TomlDe(_)
            | TrainingError::TomlSer(_)
            | TrainingError::Internal(_) => {
                ApiError::new(ErrorCode::InternalError, err.to_string())
            }
        };
        Self(api_err)
    }
}

impl From<JobError> for ApiResponseError {
    fn from(err: JobError) -> Self {
        let api_err = match err {
            JobError::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg),
            JobError::InvalidPromptId { .. } => {
                ApiError::new(ErrorCode::BadRequest, err.to_string())
            }
            JobError::InvalidTransition { .. } => {
                ApiError::new(ErrorCode::Conflict, err.to_string())
            }
            JobError::Store(_) | JobError::Sqlite(_) | JobError::Json(_) | JobError::Poisoned => {
                ApiError::new(ErrorCode::InternalError, err.to_string())
            }
        };
        Self(api_err)
    }
}

impl From<StoreError> for ApiResponseError {
    fn from(err: StoreError) -> Self {
        Self(ApiError::new(ErrorCode::InternalError, err.to_string()))
    }
}

impl From<FileError> for ApiResponseError {
    fn from(err: FileError) -> Self {
        Self(ApiError::new(ErrorCode::BadRequest, err.to_string()))
    }
}

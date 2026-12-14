package contract

import "fmt"

type ErrorCode string

const (
	ErrUnauthorized       ErrorCode = "UNAUTHORIZED"
	ErrForbidden          ErrorCode = "FORBIDDEN"
	ErrGrantRequired      ErrorCode = "GRANT_REQUIRED"
	ErrNotFound           ErrorCode = "NOT_FOUND"
	ErrConflict           ErrorCode = "CONFLICT"
	ErrValidation         ErrorCode = "VALIDATION_ERROR"
	ErrTimeout            ErrorCode = "TIMEOUT"
	ErrCancelled          ErrorCode = "CANCELLED"
	ErrUpstream           ErrorCode = "UPSTREAM_ERROR"
	ErrWorkerUnavailable  ErrorCode = "WORKER_UNAVAILABLE"
	ErrModelNotReady      ErrorCode = "MODEL_NOT_READY"
	ErrGpuUnavailable     ErrorCode = "GPU_UNAVAILABLE"
	ErrDataDirLocked      ErrorCode = "DATA_DIR_LOCKED"
	ErrDataDirUnusable    ErrorCode = "DATA_DIR_UNUSABLE"
	ErrDataSchemaMismatch ErrorCode = "DATA_SCHEMA_MISMATCH"
	ErrHostBoot           ErrorCode = "HOST_BOOT"
	ErrInternal           ErrorCode = "INTERNAL_ERROR"
)

type APIError struct {
	Code              ErrorCode      `json:"code"`
	Message           string         `json:"message,omitempty"`
	Params            map[string]any `json:"params,omitempty"`
	Retryable         bool           `json:"retryable"`
	TraceID           string         `json:"traceId"`
	MissingPermission string         `json:"missingPermission,omitempty"`
	Suggestion        string         `json:"suggestion,omitempty"`
}

func (e APIError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("%s: %s", e.Code, e.Message)
	}
	return string(e.Code)
}

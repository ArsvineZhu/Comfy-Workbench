package diag

import (
	"context"
	"errors"
	"fmt"

	"comfy-workbench/internal/contract"
)

// Fault attaches structured API error classification and safe user-facing context to an error chain.
type Fault struct {
	code        contract.ErrorCode
	msg         string
	params      map[string]any
	retryable   bool
	missingPerm string
	suggestion  string
	cause       error
}

// Error formats the fault for internal diagnostics while preserving the full cause text.
func (f *Fault) Error() string {
	code := f.code
	if code == "" {
		code = contract.ErrInternal
	}
	if f.cause != nil {
		if f.msg != "" {
			return fmt.Sprintf("%s: %s: %v", code, f.msg, f.cause)
		}
		return fmt.Sprintf("%s: %v", code, f.cause)
	}
	if f.msg != "" {
		return fmt.Sprintf("%s: %s", code, f.msg)
	}
	return string(code)
}

// Unwrap returns the underlying error in the chain.
func (f *Fault) Unwrap() error {
	return f.cause
}

// NewFault constructs a root Fault with a structured ErrorCode, safe message, and optional parameters.
func NewFault(code contract.ErrorCode, msg string, params map[string]any) error {
	return &Fault{
		code:   code,
		msg:    msg,
		params: redactMap(params),
	}
}

func extractAPIError(err error) (contract.APIError, bool) {
	var apiVal contract.APIError
	if errors.As(err, &apiVal) {
		return apiVal, true
	}
	var apiPtr *contract.APIError
	if errors.As(err, &apiPtr) && apiPtr != nil {
		return *apiPtr, true
	}
	return contract.APIError{}, false
}

// Wrap wraps err in a Fault with the given ErrorCode, safe message, and optional parameters.
func Wrap(err error, code contract.ErrorCode, msg string, params map[string]any) error {
	out := &Fault{
		code:   code,
		msg:    msg,
		params: redactMap(params),
		cause:  err,
	}
	var inner *Fault
	if err != nil && errors.As(err, &inner) {
		out.retryable = inner.retryable
		out.missingPerm = inner.missingPerm
		out.suggestion = inner.suggestion
	} else if apiErr, ok := extractAPIError(err); ok {
		out.retryable = apiErr.Retryable
		out.missingPerm = apiErr.MissingPermission
		out.suggestion = apiErr.Suggestion
	}
	return out
}

// WithSuggestion annotates err with missing permission, remediation guidance, and retryability metadata.
func WithSuggestion(err error, missingPerm, suggestion string, retryable bool) error {
	if err == nil {
		return nil
	}
	out := &Fault{
		retryable:   retryable,
		missingPerm: RedactString(missingPerm),
		suggestion:  RedactString(suggestion),
		cause:       err,
	}
	var inner *Fault
	if errors.As(err, &inner) {
		out.code = inner.code
		out.msg = inner.msg
		out.params = redactMap(inner.params)
	} else if apiErr, ok := extractAPIError(err); ok {
		out.code = apiErr.Code
		out.msg = apiErr.Message
		out.params = redactMap(apiErr.Params)
	} else {
		out.code = CodeOf(err)
		out.msg = "internal error"
	}
	return out
}

// CodeOf extracts the ErrorCode from the nearest Fault or APIError in err, or maps standard context errors.
func CodeOf(err error) contract.ErrorCode {
	if err == nil {
		return ""
	}
	var f *Fault
	if errors.As(err, &f) && f.code != "" {
		return f.code
	}
	if apiErr, ok := extractAPIError(err); ok && apiErr.Code != "" {
		return apiErr.Code
	}
	if errors.Is(err, context.Canceled) {
		return contract.ErrCancelled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return contract.ErrTimeout
	}
	return contract.ErrInternal
}

// Project converts err into a safe wire contract.APIError bound to the active context trace ID.
func Project(ctx context.Context, err error) contract.APIError {
	traceID := TraceFrom(ctx).ID
	if err == nil {
		return contract.APIError{
			Code:    contract.ErrInternal,
			Message: "internal error",
			TraceID: traceID,
		}
	}
	var f *Fault
	if errors.As(err, &f) {
		code := f.code
		msg := RedactString(f.msg)
		if code == "" {
			code = contract.ErrInternal
			if msg == "" {
				msg = "internal error"
			}
		}
		return contract.APIError{
			Code:              code,
			Message:           msg,
			Params:            redactMap(f.params),
			Retryable:         f.retryable,
			TraceID:           traceID,
			MissingPermission: RedactString(f.missingPerm),
			Suggestion:        RedactString(f.suggestion),
		}
	}
	if apiErr, ok := extractAPIError(err); ok {
		if apiErr.Code == "" {
			apiErr.Code = contract.ErrInternal
		}
		apiErr.Message = RedactString(apiErr.Message)
		apiErr.Params = redactMap(apiErr.Params)
		apiErr.MissingPermission = RedactString(apiErr.MissingPermission)
		apiErr.Suggestion = RedactString(apiErr.Suggestion)
		if apiErr.TraceID == "" {
			apiErr.TraceID = traceID
		}
		return apiErr
	}
	if errors.Is(err, context.Canceled) {
		return contract.APIError{
			Code:    contract.ErrCancelled,
			Message: "operation cancelled",
			TraceID: traceID,
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return contract.APIError{
			Code:      contract.ErrTimeout,
			Message:   "operation timed out",
			Retryable: true,
			TraceID:   traceID,
		}
	}
	return contract.APIError{
		Code:    contract.ErrInternal,
		Message: "internal error",
		TraceID: traceID,
	}
}

package diag

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"context"
	"errors"
	"fmt"
)

type Fault struct {
	code                         contract.ErrorCode
	msg, missingPerm, suggestion string
	params                       map[string]any
	retryable                    bool
	cause                        error
}

func (f *Fault) Error() string {
	code := cmp.Or(f.code, contract.ErrInternal)
	switch {
	case f.cause != nil && f.msg != "":
		return fmt.Sprintf("%s: %s: %v", code, f.msg, f.cause)
	case f.cause != nil:
		return fmt.Sprintf("%s: %v", code, f.cause)
	case f.msg != "":
		return fmt.Sprintf("%s: %s", code, f.msg)
	default:
		return string(code)
	}
}
func (f *Fault) Unwrap() error { return f.cause }
func NewFault(code contract.ErrorCode, msg string, params map[string]any) error {
	return &Fault{code: code, msg: msg, params: redactMap(params)}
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
func Wrap(err error, code contract.ErrorCode, msg string, params map[string]any) error {
	out := &Fault{code: code, msg: msg, params: redactMap(params), cause: err}
	var inner *Fault
	if err != nil && errors.As(err, &inner) {
		out.retryable, out.missingPerm, out.suggestion = inner.retryable, inner.missingPerm, inner.suggestion
	} else if apiErr, ok := extractAPIError(err); ok {
		out.retryable, out.missingPerm, out.suggestion = apiErr.Retryable, apiErr.MissingPermission, apiErr.Suggestion
	}
	return out
}
func WithSuggestion(err error, missingPerm, suggestion string, retryable bool) error {
	if err == nil {
		return nil
	}
	out := &Fault{retryable: retryable, missingPerm: RedactString(missingPerm), suggestion: RedactString(suggestion), cause: err}
	var inner *Fault
	if errors.As(err, &inner) {
		out.code, out.msg, out.params = inner.code, inner.msg, redactMap(inner.params)
	} else if apiErr, ok := extractAPIError(err); ok {
		out.code, out.msg, out.params = apiErr.Code, apiErr.Message, redactMap(apiErr.Params)
	} else {
		out.code, out.msg = CodeOf(err), "internal error"
	}
	return out
}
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
func Project(ctx context.Context, err error) contract.APIError {
	traceID := TraceFrom(ctx).ID
	if err == nil {
		return contract.APIError{Code: contract.ErrInternal, Message: "internal error", TraceID: traceID}
	}
	var f *Fault
	if errors.As(err, &f) {
		code, msg := f.code, RedactString(f.msg)
		if code == "" {
			code, msg = contract.ErrInternal, cmp.Or(msg, "internal error")
		}
		return contract.APIError{Code: code, Message: msg, Params: redactMap(f.params), Retryable: f.retryable, TraceID: traceID, MissingPermission: RedactString(f.missingPerm), Suggestion: RedactString(f.suggestion)}
	}
	if apiErr, ok := extractAPIError(err); ok {
		apiErr.Code, apiErr.TraceID = cmp.Or(apiErr.Code, contract.ErrInternal), cmp.Or(apiErr.TraceID, traceID)
		apiErr.Message, apiErr.Params = RedactString(apiErr.Message), redactMap(apiErr.Params)
		apiErr.MissingPermission, apiErr.Suggestion = RedactString(apiErr.MissingPermission), RedactString(apiErr.Suggestion)
		return apiErr
	}
	if errors.Is(err, context.Canceled) {
		return contract.APIError{Code: contract.ErrCancelled, Message: "operation cancelled", TraceID: traceID}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return contract.APIError{Code: contract.ErrTimeout, Message: "operation timed out", Retryable: true, TraceID: traceID}
	}
	return contract.APIError{Code: contract.ErrInternal, Message: "internal error", TraceID: traceID}
}

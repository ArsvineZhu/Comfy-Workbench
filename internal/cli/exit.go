package cli

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

const (
	ExitOK               = 0
	ExitError            = 1
	ExitCancelled        = 2
	ExitAuth             = 4
	ExitAwaitingApproval = 8
)

type cliExitError struct {
	code int
	err  error
}

func (e *cliExitError) Error() string {
	if e.err != nil {
		return e.err.Error()
	}
	return fmt.Sprintf("exit code %d", e.code)
}

func (e *cliExitError) Unwrap() error { return e.err }

func ExitCodeForError(err error) int {
	if err == nil {
		return ExitOK
	}
	var ce *cliExitError
	if errors.As(err, &ce) {
		return ce.code
	}
	if errors.Is(err, context.Canceled) || diag.CodeOf(err) == contract.ErrCancelled {
		return ExitCancelled
	}
	switch diag.CodeOf(err) {
	case contract.ErrUnauthorized, contract.ErrForbidden, contract.ErrGrantRequired:
		return ExitAuth
	default:
		return ExitError
	}
}

func RenderError(w io.Writer, err error, jsonDiag bool) int {
	if err == nil {
		return ExitOK
	}
	exitCode := ExitCodeForError(err)
	var ce *cliExitError
	if errors.As(err, &ce) && ce.err == nil {
		return exitCode
	}
	apiErr := diag.Project(context.Background(), err)
	apiErr.TraceID = diag.RedactString(apiErr.TraceID)
	if jsonDiag {
		raw, mErr := json.Marshal(struct {
			contract.APIError
			ExitCode int `json:"exitCode"`
		}{APIError: apiErr, ExitCode: exitCode})
		if mErr != nil {
			_, _ = fmt.Fprintf(w, "{\"code\":%q,\"exitCode\":%d}\n", diag.RedactString(string(apiErr.Code)), exitCode)
		} else {
			_, _ = fmt.Fprintln(w, string(raw))
		}
		return exitCode
	}
	if apiErr.Message != "" {
		_, _ = fmt.Fprintf(w, "error: %s: %s\n", apiErr.Code, apiErr.Message)
	} else {
		_, _ = fmt.Fprintf(w, "error: %s\n", apiErr.Code)
	}
	hint := apiErr.Suggestion
	if hint == "" {
		switch apiErr.Code {
		case contract.ErrUnauthorized:
			hint = `run "workbench auth login" to authenticate`
		case contract.ErrGrantRequired:
			if apiErr.MissingPermission != "" {
				hint = fmt.Sprintf("workbench auth refresh --permission %s", apiErr.MissingPermission)
			} else {
				hint = `run "workbench auth refresh" or "workbench auth login --owner"`
			}
		case contract.ErrForbidden:
			hint = `run "workbench auth login --owner" for owner-only operations`
		default:
		}
	}
	if hint != "" {
		_, _ = fmt.Fprintf(w, "hint: %s\n", diag.RedactString(hint))
	}
	if apiErr.TraceID != "" {
		_, _ = fmt.Fprintf(w, "trace: %s\n", apiErr.TraceID)
	}
	return exitCode
}

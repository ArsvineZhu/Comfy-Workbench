package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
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
	if errors.Is(err, context.Canceled) {
		return ExitCancelled
	}
	code := diag.CodeOf(err)
	switch code {
	case contract.ErrCancelled:
		return ExitCancelled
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

	if jsonDiag {
		payload := struct {
			contract.APIError
			ExitCode int `json:"exitCode"`
		}{
			APIError: apiErr,
			ExitCode: exitCode,
		}
		raw, mErr := json.Marshal(payload)
		if mErr != nil {
			_, _ = fmt.Fprintf(w, "{\"code\":%q}\n", apiErr.Code)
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
		_, _ = fmt.Fprintf(w, "hint: %s\n", hint)
	}
	if apiErr.TraceID != "" {
		_, _ = fmt.Fprintf(w, "trace: %s\n", apiErr.TraceID)
	}
	return exitCode
}

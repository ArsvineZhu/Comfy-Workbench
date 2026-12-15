package diag_test

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type customStringer struct {
	token string
}

func (c customStringer) String() string {
	return "header=Bearer " + c.token
}

func TestSourceAndTraceLifecycle(t *testing.T) {
	failIf(t, diag.SourceCore != "core", "SourceCore = %q, want %q", diag.SourceCore, "core")
	failIf(t, diag.SourceUI != "ui", "SourceUI = %q, want %q", diag.SourceUI, "ui")
	if got := diag.WorkerSource("vision"); got != "worker:vision" {
		t.Fatalf("WorkerSource(vision) = %q, want %q", got, "worker:vision")
	}
	root := diag.NewTrace()
	failIf(t, len(root.ID) != 32 || len(root.SpanID) != 16 || root.ParentSpanID != "", "unexpected root trace: %+v", root)
	child := root.Child()
	failIf(t, child.ID != root.ID, "child trace ID = %q, want %q", child.ID, root.ID)
	failIf(t, child.ParentSpanID != root.SpanID, "child ParentSpanID = %q, want %q", child.ParentSpanID, root.SpanID)
	failIf(t, child.SpanID == "" || child.SpanID == root.SpanID, "child SpanID = %q must differ from parent %q", child.SpanID, root.SpanID)
	ctx := diag.WithTrace(context.Background(), child)
	extracted := diag.TraceFrom(ctx)
	failIf(t, extracted != child, "TraceFrom(ctx) = %+v, want %+v", extracted, child)
	zeroCtx := diag.WithTrace(context.Background(), diag.Trace{})
	fromZero := diag.TraceFrom(zeroCtx)
	failIf(t, fromZero.ID == "" || fromZero.SpanID == "", "TraceFrom(WithTrace(zero)) produced empty IDs: %+v", fromZero)
	autoFromBg := diag.TraceFrom(context.Background())
	failIf(t, autoFromBg.ID == "" || autoFromBg.SpanID == "", "TraceFrom(Background) = %+v, want non-empty IDs", autoFromBg)
	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "agent token", in: "auth token cw_ag_9f8e7d6c-5b4a_3210 leaked", want: "auth token [REDACTED] leaked"},
		{name: "bearer case insensitive", in: "Authorization: bEaReR   eyJhbGciOiJIUzI1NiJ9.payload.sig ok", want: "Authorization: [REDACTED] ok"},
		{name: "openai sk key", in: "key=sk-proj_AbCdEfGhIjKlMnOpQr1234", want: "key=[REDACTED]"},
		{name: "huggingface key", in: "hf_AbCdEfGhIjKlMnOp123456 end", want: "[REDACTED] end"},
		{
			name: "github personal access token",
			in:   "https://ghp_1234567890abcdefABCDEF@github.com",
			want: "https://[REDACTED]@github.com",
		},
		{name: "short non-secret prefixes untouched", in: "sk-short hf_short ghp_short normal_text", want: "sk-short hf_short ghp_short normal_text"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := diag.RedactString(tc.in)
			failIf(t, got != tc.want, "RedactString(%q) = %q, want %q", tc.in, got, tc.want)
		})
	}
	{
		tr := diag.NewTrace()
		ctx, rawDBErr := diag.WithTrace(context.Background(), tr), errors.New("sqlite3: open /home/secret/.cw/workbench.db: permission denied")
		if gotCode := diag.CodeOf(rawDBErr); gotCode != contract.ErrInternal {
			t.Fatalf("CodeOf(raw) = %q, want %q", gotCode, contract.ErrInternal)
		}
		if gotNil := diag.CodeOf(nil); gotNil != "" {
			t.Fatalf("CodeOf(nil) = %q, want empty", gotNil)
		}
		unmapped := diag.Project(ctx, rawDBErr)
		failIf(t, unmapped.Code != contract.ErrInternal || unmapped.Message != "internal error" || unmapped.TraceID != tr.ID, "unmapped Project = %+v", unmapped)
		failIf(t, strings.Contains(unmapped.Message, "/home/secret"), "Project leaked raw internal path: %+v", unmapped)
		inner := diag.Wrap(rawDBErr, contract.ErrNotFound, "item missing", map[string]any{"id": "123"})
		suggested := diag.WithSuggestion(inner, "studio:write", "grant studio:write to token cw_ag_secret123", true)
		outer := diag.Wrap(suggested, contract.ErrGrantRequired, "write grant required", map[string]any{"area": "studio", "auth": "Bearer topsecret"})
		failIf(t, !errors.Is(outer, rawDBErr), "errors.Is(outer, rawDBErr) = false, want true")
		if got := diag.CodeOf(outer); got != contract.ErrGrantRequired {
			t.Fatalf("CodeOf(outer) = %q, want %q", got, contract.ErrGrantRequired)
		}
		proj := diag.Project(ctx, outer)
		failIf(t, proj.Code != contract.ErrGrantRequired, "proj.Code = %q, want %q", proj.Code, contract.ErrGrantRequired)
		failIf(t, proj.Message != "write grant required", "proj.Message = %q, want %q", proj.Message, "write grant required")
		failIf(t, !proj.Retryable || proj.MissingPermission != "studio:write", "proj suggestion metadata lost: %+v", proj)
		failIf(t, strings.Contains(proj.Suggestion, "cw_ag_secret123") || !strings.Contains(proj.Suggestion, "[REDACTED]"), "proj.Suggestion was not redacted: %q", proj.Suggestion)
		failIf(t, proj.Params["auth"] != "[REDACTED]", "proj.Params[auth] = %v, want [REDACTED]", proj.Params["auth"])
		failIf(t, proj.TraceID != tr.ID, "proj.TraceID = %q, want %q", proj.TraceID, tr.ID)
	}
	func() {
		dir := t.TempDir()
		blockingFile := filepath.Join(dir, "not-a-dir")
		mustDoFmt(t, os.WriteFile(blockingFile, []byte("x"), 0o600), "write blocking file: %v")
		if _, err := diag.OpenStream(blockingFile, diag.StreamLimits{MaxBytes: 4096, KeepFiles: 2}); err == nil {
			t.Fatalf("expected error opening stream on regular file")
		} else if diag.CodeOf(err) != contract.ErrDataDirUnusable {
			t.Fatalf("CodeOf(err) = %q, want %q", diag.CodeOf(err), contract.ErrDataDirUnusable)
		}
		dataDir := filepath.Join(dir, "appdata")
		stream, err := diag.OpenStream(dataDir, diag.StreamLimits{MaxBytes: 1100, KeepFiles: 2})
		mustOKf(t, err, "OpenStream: %v", err)
		defer func() {
			_ = stream.Close()
		}()
		logsInfo, err := os.Stat(filepath.Join(dataDir, "logs"))
		mustOKf(t, err, "stat logs dir: %v", err)
		if runtime.GOOS != "windows" {
			if perm := logsInfo.Mode().Perm(); perm != 0o700 {
				t.Fatalf("logs dir perm = %o, want 0700", perm)
			}
		}
		targetTrace := diag.NewTrace()
		noiseTrace := diag.NewTrace()
		ctxTarget := diag.WithTrace(context.Background(), targetTrace)
		ctxNoise := diag.WithTrace(context.Background(), noiseTrace)
		callerFields := map[string]any{"apiKey": "sk-abcdefghijklmnopqrstuvwxyz123456", "nested": map[string]any{"hf": "hf_1234567890abcdefABCDEF", "gh": "ghp_1234567890abcdefABCDEF", "str": customStringer{token: "secret_jwt"}, "arr": []string{"cw_ag_secret999", "clean_item"}}}
		for i := range 8 {
			stream.Info(ctxNoise, "noise.pre", map[string]any{"seq": i, "padding": strings.Repeat("n", 80)})
		}
		stream.Info(ctxTarget, "step.one", callerFields)
		failIf(t, callerFields["apiKey"] != "sk-abcdefghijklmnopqrstuvwxyz123456", "caller fields map was mutated in place")
		for i := range 4 {
			stream.Info(ctxNoise, "noise.event", map[string]any{"seq": i, "padding": strings.Repeat("n", 80)})
		}
		baseTime := time.Now().UTC().Add(2 * time.Second)
		stream.RecordExternal(diag.Event{At: baseTime.Add(10 * time.Millisecond), TraceID: targetTrace.ID, Source: diag.WorkerSource("tagger"), Level: "info", Name: "worker.ready", Fields: map[string]any{"auth": "Bearer worker_token"}})
		logger := stream.Logger().WithGroup("http").With(slog.String("token", "cw_ag_slogtoken"))
		logger.InfoContext(ctxTarget, "slog.recorded", slog.Int("status", 200))
		joinedCause := errors.Join(errors.New("dial tcp 127.0.0.1:8188: connection refused"), errors.New("token sk-1234567890abcdef123456 rejected"))
		wrappedErr := diag.Wrap(joinedCause, contract.ErrUpstream, "comfy upstream unreachable", map[string]any{
			"endpoint": "http://127.0.0.1:8188",
		})
		time.Sleep(15 * time.Millisecond)
		stream.LogFailure(ctxTarget, "studio.submit", wrappedErr)
		logsDir := filepath.Join(dataDir, "logs")
		if _, err := os.Stat(filepath.Join(logsDir, "diagnostics.jsonl.1")); err != nil {
			t.Fatalf("expected rotated diagnostics.jsonl.1: %v", err)
		}
		if _, err := os.Stat(filepath.Join(logsDir, "diagnostics.jsonl.3")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("diagnostics.jsonl.3 should not exist when KeepFiles=2")
		}
		entries, err := os.ReadDir(logsDir)
		mustOKf(t, err, "readdir logs: %v", err)
		for _, entry := range entries {
			raw, readErr := os.ReadFile(filepath.Join(logsDir, entry.Name()))
			failIf(t, readErr != nil, "read %s: %v", entry.Name(), readErr)
			text := string(raw)
			for _, secret := range []string{
				"sk-abcdefghijklmnopqrstuvwxyz123456", "hf_1234567890abcdefABCDEF", "ghp_1234567890abcdefABCDEF", "secret_jwt", "cw_ag_secret999", "worker_token", "cw_ag_slogtoken", "sk-1234567890abcdef123456",
			} {
				failIf(t, strings.Contains(text, secret), "file %s leaked secret %q:\n%s", entry.Name(), secret, text)
			}
		}
		events, err := stream.Query(targetTrace.ID)
		mustOKf(t, err, "Query: %v", err)
		failIf(t, len(events) != 4, "len(events) = %d, want 4: %+v", len(events), events)
		for i := 1; i < len(events); i++ {
			failIf(t, events[i].At.Before(events[i-1].At), "events not chronologically sorted at %d: %v before %v", i, events[i].At, events[i-1].At)
		}
		var sawFailure bool
		for _, ev := range events {
			failIf(t, ev.TraceID != targetTrace.ID, "unexpected traceId %q in query results", ev.TraceID)
			if ev.Name == "operation.failed" {
				sawFailure = true
				failIf(t, ev.Level != "error" || ev.Fields["op"] != "studio.submit" || ev.Fields["code"] != string(contract.ErrUpstream), "unexpected operation.failed event: %+v", ev)
				chain, ok := ev.Fields["chain"].([]any)
				failIf(t, !ok || len(chain) < 3, "expected unwrapped error chain >= 3 entries, got %T %v", ev.Fields["chain"], ev.Fields["chain"])
			}
		}
		failIf(t, !sawFailure, "operation.failed event missing from query results")
		stream.SetLimits(diag.StreamLimits{MaxBytes: 120, KeepFiles: 1})
		stream.Info(ctxNoise, "post.limit.shrink", map[string]any{"pad": strings.Repeat("x", 140)})
		if _, err := os.Stat(filepath.Join(logsDir, "diagnostics.jsonl.2")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected diagnostics.jsonl.2 pruned after KeepFiles lowered to 1")
		}
	}()
	func() {
		stream, err := diag.OpenStream(t.TempDir(), diag.StreamLimits{MaxBytes: 2048, KeepFiles: 3})
		mustOKf(t, err, "OpenStream: %v", err)
		defer func() {
			_ = stream.Close()
		}()
		tr := diag.NewTrace()
		ctx := diag.WithTrace(context.Background(), tr)
		var wg sync.WaitGroup
		for g := range 12 {
			wg.Add(1)
			go func(workerID int) {
				defer wg.Done()
				for i := range 25 {
					stream.Info(ctx, fmt.Sprintf("w.%d", workerID), map[string]any{"iter": i, "tok": "cw_ag_concurrent_secret"})
					if i%7 == 0 {
						_, _ = stream.Query(tr.ID)
					}
				}
			}(g)
		}
		wg.Wait()
		got, err := stream.Query(tr.ID)
		mustOKf(t, err, "Query after concurrent writes: %v", err)
		failIf(t, len(got) == 0, "expected events retained for trace")
	}()
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func mustDoFmt(t testing.TB, err error, format string) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, err)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}

package diag_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

type customStringer struct {
	token string
}

func (c customStringer) String() string {
	return "header=Bearer " + c.token
}

func TestSourceAndTraceLifecycle(t *testing.T) {
	if diag.SourceCore != "core" {
		t.Fatalf("SourceCore = %q, want %q", diag.SourceCore, "core")
	}
	if diag.SourceUI != "ui" {
		t.Fatalf("SourceUI = %q, want %q", diag.SourceUI, "ui")
	}
	if got := diag.WorkerSource("vision"); got != "worker:vision" {
		t.Fatalf("WorkerSource(vision) = %q, want %q", got, "worker:vision")
	}

	root := diag.NewTrace()
	if len(root.ID) != 32 || len(root.SpanID) != 16 || root.ParentSpanID != "" {
		t.Fatalf("unexpected root trace: %+v", root)
	}

	child := root.Child()
	if child.ID != root.ID {
		t.Fatalf("child trace ID = %q, want %q", child.ID, root.ID)
	}
	if child.ParentSpanID != root.SpanID {
		t.Fatalf("child ParentSpanID = %q, want %q", child.ParentSpanID, root.SpanID)
	}
	if child.SpanID == "" || child.SpanID == root.SpanID {
		t.Fatalf("child SpanID = %q must differ from parent %q", child.SpanID, root.SpanID)
	}

	ctx := diag.WithTrace(context.Background(), child)
	extracted := diag.TraceFrom(ctx)
	if extracted != child {
		t.Fatalf("TraceFrom(ctx) = %+v, want %+v", extracted, child)
	}

	// Zero-value Trace passed to WithTrace must populate non-empty ID.
	zeroCtx := diag.WithTrace(context.Background(), diag.Trace{})
	fromZero := diag.TraceFrom(zeroCtx)
	if fromZero.ID == "" || fromZero.SpanID == "" {
		t.Fatalf("TraceFrom(WithTrace(zero)) produced empty IDs: %+v", fromZero)
	}

	// Missing trace in context auto-generates valid trace without panicking.
	autoFromBg := diag.TraceFrom(context.Background())
	if autoFromBg.ID == "" || autoFromBg.SpanID == "" {
		t.Fatalf("TraceFrom(Background) = %+v, want non-empty IDs", autoFromBg)
	}
}

func TestRedactStringPatterns(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "agent token",
			in:   "auth token cw_ag_9f8e7d6c-5b4a_3210 leaked",
			want: "auth token [REDACTED] leaked",
		},
		{
			name: "bearer case insensitive",
			in:   "Authorization: bEaReR   eyJhbGciOiJIUzI1NiJ9.payload.sig ok",
			want: "Authorization: [REDACTED] ok",
		},
		{
			name: "openai sk key",
			in:   "key=sk-proj_AbCdEfGhIjKlMnOpQr1234",
			want: "key=[REDACTED]",
		},
		{
			name: "huggingface key",
			in:   "hf_AbCdEfGhIjKlMnOp123456 end",
			want: "[REDACTED] end",
		},
		{
			name: "github personal access token",
			in:   "https://ghp_1234567890abcdefABCDEF@github.com",
			want: "https://[REDACTED]@github.com",
		},
		{
			name: "short non-secret prefixes untouched",
			in:   "sk-short hf_short ghp_short normal_text",
			want: "sk-short hf_short ghp_short normal_text",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := diag.RedactString(tc.in)
			if got != tc.want {
				t.Fatalf("RedactString(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestFaultWrappingAndSafeProjection(t *testing.T) {
	tr := diag.NewTrace()
	ctx := diag.WithTrace(context.Background(), tr)

	rawDBErr := errors.New("sqlite3: open /home/secret/.cw/workbench.db: permission denied")
	if gotCode := diag.CodeOf(rawDBErr); gotCode != contract.ErrInternal {
		t.Fatalf("CodeOf(raw) = %q, want %q", gotCode, contract.ErrInternal)
	}
	if gotNil := diag.CodeOf(nil); gotNil != "" {
		t.Fatalf("CodeOf(nil) = %q, want empty", gotNil)
	}

	unmapped := diag.Project(ctx, rawDBErr)
	if unmapped.Code != contract.ErrInternal || unmapped.Message != "internal error" || unmapped.TraceID != tr.ID {
		t.Fatalf("unmapped Project = %+v", unmapped)
	}
	if strings.Contains(unmapped.Message, "/home/secret") {
		t.Fatalf("Project leaked raw internal path: %+v", unmapped)
	}

	// Inner fault wrapped by outer fault + suggestion: nearest Fault wins.
	inner := diag.Wrap(rawDBErr, contract.ErrNotFound, "item missing", map[string]any{"id": "123"})
	suggested := diag.WithSuggestion(inner, "studio:write", "grant studio:write to token cw_ag_secret123", true)
	outer := diag.Wrap(suggested, contract.ErrGrantRequired, "write grant required", map[string]any{
		"area": "studio",
		"auth": "Bearer topsecret",
	})

	if !errors.Is(outer, rawDBErr) {
		t.Fatalf("errors.Is(outer, rawDBErr) = false, want true")
	}
	if got := diag.CodeOf(outer); got != contract.ErrGrantRequired {
		t.Fatalf("CodeOf(outer) = %q, want %q", got, contract.ErrGrantRequired)
	}

	proj := diag.Project(ctx, outer)
	if proj.Code != contract.ErrGrantRequired {
		t.Fatalf("proj.Code = %q, want %q", proj.Code, contract.ErrGrantRequired)
	}
	if proj.Message != "write grant required" {
		t.Fatalf("proj.Message = %q, want %q", proj.Message, "write grant required")
	}
	if !proj.Retryable || proj.MissingPermission != "studio:write" {
		t.Fatalf("proj suggestion metadata lost: %+v", proj)
	}
	if strings.Contains(proj.Suggestion, "cw_ag_secret123") || !strings.Contains(proj.Suggestion, "[REDACTED]") {
		t.Fatalf("proj.Suggestion was not redacted: %q", proj.Suggestion)
	}
	if proj.Params["auth"] != "[REDACTED]" {
		t.Fatalf("proj.Params[auth] = %v, want [REDACTED]", proj.Params["auth"])
	}
	if proj.TraceID != tr.ID {
		t.Fatalf("proj.TraceID = %q, want %q", proj.TraceID, tr.ID)
	}
}

func TestStreamOpenPermissionsRotationRedactionAndQuery(t *testing.T) {
	dir := t.TempDir()

	// Opening against a regular file as dataDir must fail with ErrDataDirUnusable.
	blockingFile := filepath.Join(dir, "not-a-dir")
	if err := os.WriteFile(blockingFile, []byte("x"), 0o600); err != nil {
		t.Fatalf("write blocking file: %v", err)
	}
	if _, err := diag.OpenStream(blockingFile, diag.StreamLimits{MaxBytes: 4096, KeepFiles: 2}); err == nil {
		t.Fatalf("expected error opening stream on regular file")
	} else if diag.CodeOf(err) != contract.ErrDataDirUnusable {
		t.Fatalf("CodeOf(err) = %q, want %q", diag.CodeOf(err), contract.ErrDataDirUnusable)
	}

	dataDir := filepath.Join(dir, "appdata")
	stream, err := diag.OpenStream(dataDir, diag.StreamLimits{
		MaxBytes:  1100,
		KeepFiles: 2,
	})
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	defer func() {
		_ = stream.Close()
	}()

	logsInfo, err := os.Stat(filepath.Join(dataDir, "logs"))
	if err != nil {
		t.Fatalf("stat logs dir: %v", err)
	}
	if perm := logsInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("logs dir perm = %o, want 0700", perm)
	}

	targetTrace := diag.NewTrace()
	noiseTrace := diag.NewTrace()
	ctxTarget := diag.WithTrace(context.Background(), targetTrace)
	ctxNoise := diag.WithTrace(context.Background(), noiseTrace)

	callerFields := map[string]any{
		"apiKey": "sk-abcdefghijklmnopqrstuvwxyz123456",
		"nested": map[string]any{
			"hf":  "hf_1234567890abcdefABCDEF",
			"gh":  "ghp_1234567890abcdefABCDEF",
			"str": customStringer{token: "secret_jwt"},
			"arr": []string{"cw_ag_secret999", "clean_item"},
		},
	}

	// Trigger initial rotations so KeepFiles=2 eviction is exercised on noise events.
	for i := range 8 {
		stream.Info(ctxNoise, "noise.pre", map[string]any{
			"seq":     i,
			"padding": strings.Repeat("n", 80),
		})
	}

	stream.Info(ctxTarget, "step.one", callerFields)
	// Verify caller map was not mutated in-place.
	if callerFields["apiKey"] != "sk-abcdefghijklmnopqrstuvwxyz123456" {
		t.Fatalf("caller fields map was mutated in place")
	}

	// Rotate step.one into diagnostics.jsonl.1 while keeping it within KeepFiles=2 retention.
	for i := range 4 {
		stream.Info(ctxNoise, "noise.event", map[string]any{
			"seq":     i,
			"padding": strings.Repeat("n", 80),
		})
	}

	baseTime := time.Now().UTC().Add(2 * time.Second)
	stream.RecordExternal(diag.Event{
		At:      baseTime.Add(10 * time.Millisecond),
		TraceID: targetTrace.ID,
		Source:  diag.WorkerSource("tagger"),
		Level:   "info",
		Name:    "worker.ready",
		Fields:  map[string]any{"auth": "Bearer worker_token"},
	})

	logger := stream.Logger().WithGroup("http").With(slog.String("token", "cw_ag_slogtoken"))
	logger.InfoContext(ctxTarget, "slog.recorded", slog.Int("status", 200))

	joinedCause := errors.Join(
		errors.New("dial tcp 127.0.0.1:8188: connection refused"),
		errors.New("token sk-1234567890abcdef123456 rejected"),
	)
	wrappedErr := diag.Wrap(joinedCause, contract.ErrUpstream, "comfy upstream unreachable", map[string]any{
		"endpoint": "http://127.0.0.1:8188",
	})
	time.Sleep(15 * time.Millisecond)
	stream.LogFailure(ctxTarget, "studio.submit", wrappedErr)

	// Verify KeepFiles=2 bound on rotated files.
	logsDir := filepath.Join(dataDir, "logs")
	if _, err := os.Stat(filepath.Join(logsDir, "diagnostics.jsonl.1")); err != nil {
		t.Fatalf("expected rotated diagnostics.jsonl.1: %v", err)
	}
	if _, err := os.Stat(filepath.Join(logsDir, "diagnostics.jsonl.3")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("diagnostics.jsonl.3 should not exist when KeepFiles=2")
	}

	// Verify zero raw secrets appear anywhere on disk across current and rotated JSONL files.
	entries, err := os.ReadDir(logsDir)
	if err != nil {
		t.Fatalf("readdir logs: %v", err)
	}
	for _, entry := range entries {
		raw, readErr := os.ReadFile(filepath.Join(logsDir, entry.Name()))
		if readErr != nil {
			t.Fatalf("read %s: %v", entry.Name(), readErr)
		}
		text := string(raw)
		for _, secret := range []string{
			"sk-abcdefghijklmnopqrstuvwxyz123456",
			"hf_1234567890abcdefABCDEF",
			"ghp_1234567890abcdefABCDEF",
			"secret_jwt",
			"cw_ag_secret999",
			"worker_token",
			"cw_ag_slogtoken",
			"sk-1234567890abcdef123456",
		} {
			if strings.Contains(text, secret) {
				t.Fatalf("file %s leaked secret %q:\n%s", entry.Name(), secret, text)
			}
		}
	}

	events, err := stream.Query(targetTrace.ID)
	if err != nil {
		t.Fatalf("Query: %v", err)
	}
	if len(events) != 4 {
		t.Fatalf("len(events) = %d, want 4: %+v", len(events), events)
	}

	// Verify chronological ordering across rotated + active files.
	for i := 1; i < len(events); i++ {
		if events[i].At.Before(events[i-1].At) {
			t.Fatalf("events not chronologically sorted at %d: %v before %v", i, events[i].At, events[i-1].At)
		}
	}

	var sawFailure bool
	for _, ev := range events {
		if ev.TraceID != targetTrace.ID {
			t.Fatalf("unexpected traceId %q in query results", ev.TraceID)
		}
		if ev.Name == "operation.failed" {
			sawFailure = true
			if ev.Level != "error" || ev.Fields["op"] != "studio.submit" || ev.Fields["code"] != string(contract.ErrUpstream) {
				t.Fatalf("unexpected operation.failed event: %+v", ev)
			}
			chain, ok := ev.Fields["chain"].([]any)
			if !ok || len(chain) < 3 {
				t.Fatalf("expected unwrapped error chain >= 3 entries, got %T %v", ev.Fields["chain"], ev.Fields["chain"])
			}
		}
	}
	if !sawFailure {
		t.Fatalf("operation.failed event missing from query results")
	}

	// Lower KeepFiles via SetLimits and confirm pruning on next rotation.
	stream.SetLimits(diag.StreamLimits{MaxBytes: 120, KeepFiles: 1})
	stream.Info(ctxNoise, "post.limit.shrink", map[string]any{"pad": strings.Repeat("x", 140)})
	if _, err := os.Stat(filepath.Join(logsDir, "diagnostics.jsonl.2")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected diagnostics.jsonl.2 pruned after KeepFiles lowered to 1")
	}
}

func TestStreamConcurrentRaceSafety(t *testing.T) {
	stream, err := diag.OpenStream(t.TempDir(), diag.StreamLimits{
		MaxBytes:  2048,
		KeepFiles: 3,
	})
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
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
				stream.Info(ctx, fmt.Sprintf("w.%d", workerID), map[string]any{
					"iter": i,
					"tok":  "cw_ag_concurrent_secret",
				})
				if i%7 == 0 {
					_, _ = stream.Query(tr.ID)
				}
			}
		}(g)
	}
	wg.Wait()

	got, err := stream.Query(tr.ID)
	if err != nil {
		t.Fatalf("Query after concurrent writes: %v", err)
	}
	if len(got) == 0 {
		t.Fatalf("expected events retained for trace")
	}
}

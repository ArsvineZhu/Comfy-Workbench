package e2e_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.uber.org/goleak"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/host"
	"comfy-workbench/internal/store"
)

type extraSchemaModule struct{}

func (extraSchemaModule) SchemaFragments() []store.Fragment {
	return []store.Fragment{
		{
			Owner:  "extra",
			DDL:    `CREATE TABLE extra_tbl (id TEXT PRIMARY KEY);`,
			Tables: map[string]store.DataClass{"extra_tbl": store.ClassUser},
		},
	}
}

func (extraSchemaModule) Wire(_ *host.Runtime) error { return nil }

func TestFoundationEndToEnd(t *testing.T) {
	start := time.Now()
	dataDir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 14*time.Second)
	defer cancel()

	hp := startHostSubprocess(t, dataDir)

	// 1. Anonymous `workbench status`
	code, out, errOut := execWorkbench(ctx, dataDir, "status", "--json", "kind,build,runningJobs")
	if code != 0 {
		t.Fatalf("status failed (code=%d): %s", code, errOut)
	}
	var st contract.HostStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil || st.Kind != contract.HostReady || st.Build != "20261213.2030+e2etest" {
		t.Fatalf("unexpected status output: %s (%v)", out, err)
	}

	// 2. Device-code `workbench auth login --owner` approved interactively via `y\n` on host stdin!
	loginDone := make(chan struct {
		code int
		out  string
		err  string
	}, 1)
	go func() {
		c, o, e := execWorkbench(ctx, dataDir, "auth", "login", "--owner", "--name", "e2e-owner")
		loginDone <- struct {
			code int
			out  string
			err  string
		}{c, o, e}
	}()

	approved := false
	approveDeadline := time.After(5 * time.Second)
	for !approved {
		if strings.Contains(hp.stdout.String(), "Approve? [y/N]:") {
			if _, err := hp.stdin.Write([]byte("y\n")); err != nil {
				t.Fatalf("write y to host stdin: %v", err)
			}
			approved = true
			break
		}
		select {
		case <-hp.lines:
		case <-time.After(20 * time.Millisecond):
		case <-approveDeadline:
			t.Fatalf("timed out waiting for interactive login prompt on host stdout; got:\n%s", hp.stdout.String())
		}
	}

	loginRes := <-loginDone
	if loginRes.code != 0 || !strings.Contains(loginRes.out, "Authenticated") {
		t.Fatalf("auth login --owner failed (code=%d): out=%q err=%q", loginRes.code, loginRes.out, loginRes.err)
	}

	// Verify `auth status` confirms ownerLevel=true.
	code, out, errOut = execWorkbench(ctx, dataDir, "auth", "status", "--jq", ".ownerLevel")
	if code != 0 || strings.TrimSpace(out) != "true" {
		t.Fatalf("expected ownerLevel=true, got code=%d out=%q err=%q", code, out, errOut)
	}

	// 3. `config set/get` + out-of-bounds rejection.
	code, _, errOut = execWorkbench(ctx, dataDir, "config", "set", "work.slots.localCpu", "8")
	if code != 0 {
		t.Fatalf("config set failed: %s", errOut)
	}
	code, out, errOut = execWorkbench(ctx, dataDir, "config", "get", "work.slots.localCpu", "--jq", ".value")
	if code != 0 || strings.TrimSpace(out) != "8" {
		t.Fatalf("expected config get value 8, got code=%d out=%q err=%q", code, out, errOut)
	}

	// Out-of-bounds rejection (max is 64).
	code, _, errOut = execWorkbench(ctx, dataDir, "config", "set", "work.slots.localCpu", "99999")
	if code != 1 || !strings.Contains(errOut, string(contract.ErrValidation)) {
		t.Fatalf("expected exit 1 VALIDATION_ERROR on out-of-bounds config, got code=%d err=%q", code, errOut)
	}

	// 4. Mint restricted non-owner token -> trigger GRANT_REQUIRED (exit code 4 + error: + hint: + trace:).
	code, mintedOut, errOut := execWorkbench(ctx, dataDir, "token", "create",
		"--input", `{"name":"restricted-agent","grant":{"ownerLevel":false,"scope":"selected","permissions":{"runs":"read"},"images":"metadataOnly"}}`,
		"--jq", ".plaintext",
	)
	if code != 0 || !strings.HasPrefix(strings.TrimSpace(mintedOut), "cw_ag_") {
		t.Fatalf("token create failed: code=%d out=%q err=%q", code, mintedOut, errOut)
	}
	restrictedToken := strings.TrimSpace(mintedOut)

	code, _, errOut = execWorkbench(ctx, dataDir, "--token", restrictedToken, "config", "set", "work.slots.localCpu", "4")
	if code != 4 {
		t.Fatalf("expected exit code 4 for GRANT_REQUIRED, got %d (stderr=%s)", code, errOut)
	}
	if !strings.Contains(errOut, "error: GRANT_REQUIRED") || !strings.Contains(errOut, "hint: workbench auth refresh --permission settings:write") {
		t.Fatalf("expected error: GRANT_REQUIRED and actionable hint: on stderr, got:\n%s", errOut)
	}

	var failedTraceID string
	for _, line := range strings.Split(errOut, "\n") {
		if after, ok := strings.CutPrefix(strings.TrimSpace(line), "trace: "); ok {
			failedTraceID = strings.TrimSpace(after)
		}
	}
	if failedTraceID == "" {
		t.Fatalf("expected trace: <traceId> on stderr, got:\n%s", errOut)
	}

	// 5. `diag show <traceId>` returns the recorded failure event!
	code, diagOut, errOut := execWorkbench(ctx, dataDir, "diag", "show", failedTraceID, "--json", "traceId,level,name")
	if code != 0 {
		t.Fatalf("diag show failed: %s", errOut)
	}
	var diagEvents []map[string]any
	if err := json.Unmarshal([]byte(diagOut), &diagEvents); err != nil || len(diagEvents) == 0 {
		t.Fatalf("expected non-empty diag events for trace %s, got %s (%v)", failedTraceID, diagOut, err)
	}
	if diagEvents[0]["traceId"] != failedTraceID {
		t.Fatalf("traceId mismatch in diag show: %+v", diagEvents[0])
	}

	// 6. Second host on the same dataDir fails immediately with DATA_DIR_LOCKED!
	code2, _, errOut2 := execWorkbench(ctx, dataDir, "host", "--background")
	if code2 == 0 || !strings.Contains(errOut2, string(contract.ErrDataDirLocked)) {
		t.Fatalf("expected second host to fail with DATA_DIR_LOCKED, got code=%d stderr=%q", code2, errOut2)
	}

	// 7. `workbench job watch` exits cleanly (exit code 0) when host shuts down!
	watchCmd := exec.CommandContext(ctx, workbenchBin, "--data-dir", dataDir, "--ephemeral-secrets", "job", "watch")
	var watchOut, watchErr bytes.Buffer
	watchCmd.Stdout = &watchOut
	watchCmd.Stderr = &watchErr
	if err := watchCmd.Start(); err != nil {
		t.Fatalf("start job watch: %v", err)
	}
	time.Sleep(150 * time.Millisecond)

	hp.stop(t)

	if err := watchCmd.Wait(); err != nil {
		t.Fatalf("expected job watch to exit cleanly (0) on host shutdown, got %v\nstderr: %s", err, watchErr.String())
	}

	if elapsed := time.Since(start); elapsed > 15*time.Second {
		t.Fatalf("E2E test exceeded 15s budget: %s", elapsed)
	}
}

func TestHostInProcessBootErrorsAndGoleakCleanShutdown(t *testing.T) {
	defer goleak.VerifyNone(t)

	dir := t.TempDir()
	h, err := host.Start(context.Background(), host.Options{
		DataDir:          dir,
		EphemeralSecrets: true,
	})
	if err != nil {
		t.Fatalf("host.Start: %v", err)
	}
	st, err := h.Status(context.Background())
	if err != nil || st.Kind != contract.HostReady {
		t.Fatalf("h.Status: %+v (%v)", st, err)
	}
	if err := h.Shutdown(context.Background()); err != nil {
		t.Fatalf("h.Shutdown: %v", err)
	}

	// Re-opening existing DB with changed schema fingerprint must fail with DATA_SCHEMA_MISMATCH and log to diag.Stream!
	_, bootErr := host.Start(context.Background(), host.Options{
		DataDir:          dir,
		EphemeralSecrets: true,
		Modules:          []host.DomainModule{extraSchemaModule{}},
	})
	var apiErr contract.APIError
	ok := errors.As(bootErr, &apiErr)
	if !ok || apiErr.Code != contract.ErrDataSchemaMismatch || apiErr.TraceID == "" {
		t.Fatalf("expected DATA_SCHEMA_MISMATCH APIError with traceId, got %#v", bootErr)
	}
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	events, _ := stream.Query(apiErr.TraceID)
	_ = stream.Close()
	if len(events) == 0 {
		t.Fatalf("expected boot failure logged to diag.Stream under traceId %s", apiErr.TraceID)
	}

	// Verify contractgen --check passes with zero drift.
	modRoot, _ := filepath.Abs(filepath.Join("..", ".."))
	chk := exec.Command("go", "run", "./tools/contractgen", "--root", modRoot, "--check")
	chk.Dir = modRoot
	if out, err := chk.CombinedOutput(); err != nil {
		t.Fatalf("contractgen --check failed: %v\n%s", err, string(out))
	}
}

package e2e_test

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/host"
	"comfy-workbench/internal/store"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.uber.org/goleak"
)

type extraSchemaModule struct{}

func (extraSchemaModule) SchemaFragments() []store.Fragment {
	return []store.Fragment{{Owner: "extra", DDL: `CREATE TABLE extra_tbl (id TEXT PRIMARY KEY);`, Tables: map[string]store.DataClass{"extra_tbl": store.ClassUser}}}
}

func (extraSchemaModule) Wire(_ *host.Runtime) error { return nil }

func TestFoundationEndToEnd(t *testing.T) {
	func() {
		start := time.Now()
		dataDir := t.TempDir()
		ctx, cancel := context.WithTimeout(context.Background(), 14*time.Second)
		defer cancel()
		hp := startHostSubprocess(t, dataDir)
		code, out, errOut := execWorkbench(ctx, dataDir, "status", "--json", "kind,build,runningJobs")
		failIf(t, code != 0, "status failed (code=%d): %s", code, errOut)
		var st contract.HostStatus
		if err := json.Unmarshal([]byte(out), &st); err != nil || st.Kind != contract.HostReady || st.Build != "20261213.2030+e2etest" {
			t.Fatalf("unexpected status output: %s (%v)", out, err)
		}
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
		failIf(t, loginRes.code != 0 || !strings.Contains(loginRes.out, "Authenticated"), "auth login --owner failed (code=%d): out=%q err=%q", loginRes.code, loginRes.out, loginRes.err)
		code, out, errOut = execWorkbench(ctx, dataDir, "auth", "status", "--jq", ".ownerLevel")
		failIf(t, code != 0 || strings.TrimSpace(out) != "true", "expected ownerLevel=true, got code=%d out=%q err=%q", code, out, errOut)
		code, _, errOut = execWorkbench(ctx, dataDir, "config", "set", "work.slots.localCpu", "8")
		failIf(t, code != 0, "config set failed: %s", errOut)
		code, out, errOut = execWorkbench(ctx, dataDir, "config", "get", "work.slots.localCpu", "--jq", ".value")
		failIf(t, code != 0 || strings.TrimSpace(out) != "8", "expected config get value 8, got code=%d out=%q err=%q", code, out, errOut)
		code, _, errOut = execWorkbench(ctx, dataDir, "config", "set", "work.slots.localCpu", "99999")
		failIf(t, code != 1 || !strings.Contains(errOut, string(contract.ErrValidation)), "expected exit 1 VALIDATION_ERROR on out-of-bounds config, got code=%d err=%q", code, errOut)
		code, mintedOut, errOut := execWorkbench(ctx, dataDir, "token", "create",
			"--input", `{"name":"restricted-agent","grant":{"ownerLevel":false,"scope":"selected","permissions":{"runs":"read"},"images":"metadataOnly"}}`,
			"--jq", ".plaintext",
		)
		failIf(t, code != 0 || !strings.HasPrefix(strings.TrimSpace(mintedOut), "cw_ag_"), "token create failed: code=%d out=%q err=%q", code, mintedOut, errOut)
		restrictedToken := strings.TrimSpace(mintedOut)
		code, _, errOut = execWorkbench(ctx, dataDir, "--token", restrictedToken, "config", "set", "work.slots.localCpu", "4")
		failIf(t, code != 4, "expected exit code 4 for GRANT_REQUIRED, got %d (stderr=%s)", code, errOut)
		failIf(t, !strings.Contains(errOut, "error: GRANT_REQUIRED") || !strings.Contains(errOut, "hint: workbench auth refresh --permission settings:write"), "expected error: GRANT_REQUIRED and actionable hint: on stderr, got:\n%s", errOut)
		var failedTraceID string
		for _, line := range strings.Split(errOut, "\n") {
			if after, ok := strings.CutPrefix(strings.TrimSpace(line), "trace: "); ok {
				failedTraceID = strings.TrimSpace(after)
			}
		}
		failIf(t, failedTraceID == "", "expected trace: <traceId> on stderr, got:\n%s", errOut)
		code, diagOut, errOut := execWorkbench(ctx, dataDir, "diag", "show", failedTraceID, "--json", "traceId,level,name")
		failIf(t, code != 0, "diag show failed: %s", errOut)
		var diagEvents []map[string]any
		if err := json.Unmarshal([]byte(diagOut), &diagEvents); err != nil || len(diagEvents) == 0 {
			t.Fatalf("expected non-empty diag events for trace %s, got %s (%v)", failedTraceID, diagOut, err)
		}
		failIf(t, diagEvents[0]["traceId"] != failedTraceID, "traceId mismatch in diag show: %+v", diagEvents[0])
		code2, _, errOut2 := execWorkbench(ctx, dataDir, "host", "--background")
		failIf(t, code2 == 0 || !strings.Contains(errOut2, string(contract.ErrDataDirLocked)), "expected second host to fail with DATA_DIR_LOCKED, got code=%d stderr=%q", code2, errOut2)
		watchCmd := exec.CommandContext(ctx, workbenchBin, "--data-dir", dataDir, "--ephemeral-secrets", "job", "watch")
		var watchOut, watchErr bytes.Buffer
		watchCmd.Stdout = &watchOut
		watchCmd.Stderr = &watchErr
		mustDoFmt(t, watchCmd.Start(), "start job watch: %v")
		time.Sleep(150 * time.Millisecond)
		hp.stop(t)
		mustDo(t, watchCmd.Wait())
		if elapsed := time.Since(start); elapsed > 15*time.Second {
			t.Fatalf("E2E test exceeded 15s budget: %s", elapsed)
		}
	}()
	func() {
		defer goleak.VerifyNone(t, goleak.IgnoreAnyFunction("github.com/Microsoft/go-winio.ioCompletionProcessor"))
		dir := t.TempDir()
		h, err := host.Start(context.Background(), host.Options{DataDir: dir, EphemeralSecrets: true})
		mustOKf(t, err, "host.Start: %v", err)
		st, err := h.Status(context.Background())
		failIf(t, err != nil || st.Kind != contract.HostReady, "h.Status: %+v (%v)", st, err)
		mustDoFmt(t, h.Shutdown(context.Background()), "h.Shutdown: %v")
		_, bootErr := host.Start(context.Background(), host.Options{DataDir: dir, EphemeralSecrets: true, Modules: []host.DomainModule{extraSchemaModule{}}})
		var apiErr contract.APIError
		ok := errors.As(bootErr, &apiErr)
		failIf(t, !ok || apiErr.Code != contract.ErrDataSchemaMismatch || apiErr.TraceID == "", "expected DATA_SCHEMA_MISMATCH APIError with traceId, got %#v", bootErr)
		stream, err := diag.OpenStream(dir, diag.StreamLimits{})
		mustOKf(t, err, "OpenStream: %v", err)
		events, _ := stream.Query(apiErr.TraceID)
		_ = stream.Close()
		failIf(t, len(events) == 0, "expected boot failure logged to diag.Stream under traceId %s", apiErr.TraceID)
		modRoot, _ := filepath.Abs(filepath.Join("..", ".."))
		chk := exec.Command("go", "run", "./tools/contractgen", "--root", modRoot, "--check")
		chk.Dir = modRoot
		if out, err := chk.CombinedOutput(); err != nil {
			t.Fatalf("contractgen --check failed: %v\n%s", err, string(out))
		}
	}()
}

package cli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"comfy-workbench/internal/cli"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
)

func runCLI(t *testing.T, dataDir string, tty bool, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	fullArgs := append([]string{"--data-dir", dataDir, "--ephemeral-secrets"}, args...)
	code := cli.Execute(context.Background(), fullArgs, strings.NewReader(""), &stdout, &stderr, cli.RunOptions{
		IsTTY: &tty,
	})
	return code, stdout.String(), stderr.String()
}

func TestCLIFormattingModesAndExitCodes(t *testing.T) {
	dir := t.TempDir()

	code, _, errOut := runCLI(t, dir, false, "status")
	if code != cli.ExitError || !strings.Contains(errOut, `run "workbench host" or open Comfy Workbench`) {
		t.Fatalf("expected unreachable host hint, got code=%d stderr=%q", code, errOut)
	}

	var vOut, vErr bytes.Buffer
	vCode := cli.Execute(context.Background(), []string{"--version"}, strings.NewReader(""), &vOut, &vErr)
	if vCode != 0 || strings.TrimSpace(vOut.String()) != contract.Build {
		t.Fatalf("expected --version=%q, got code=%d out=%q", contract.Build, vCode, vOut.String())
	}

	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	var cOut, cErr bytes.Buffer
	cCode := cli.Execute(cancelCtx, []string{"--data-dir", dir, "status"}, strings.NewReader(""), &cOut, &cErr)
	if cCode != cli.ExitCancelled {
		t.Fatalf("expected ExitCancelled (2), got %d (%s)", cCode, cErr.String())
	}

	h, err := host.Start(context.Background(), host.Options{
		DataDir:          dir,
		EphemeralSecrets: true,
	})
	if err != nil {
		t.Fatalf("host.Start: %v", err)
	}
	defer func() { _ = h.Shutdown(context.Background()) }()

	code, out, errOut := runCLI(t, dir, false, "status", "--json")
	if code != 0 || !strings.Contains(out, "runningJobs") || !strings.Contains(out, "activeTarget") {
		t.Fatalf("expected --json field listing, got code=%d out=%q err=%q", code, out, errOut)
	}

	code, out, errOut = runCLI(t, dir, false, "status", "--json", "kind,build")
	if code != 0 {
		t.Fatalf("status --json kind,build failed: %s", errOut)
	}
	var projected map[string]any
	if err := json.Unmarshal([]byte(out), &projected); err != nil {
		t.Fatalf("invalid projected json: %v (%s)", err, out)
	}
	if len(projected) != 2 || projected["kind"] != "ready" {
		t.Fatalf("unexpected projected json: %+v", projected)
	}

	code, out, _ = runCLI(t, dir, false, "status", "--jq", ".kind")
	if code != 0 || strings.TrimSpace(out) != "ready" {
		t.Fatalf("expected --jq .kind == ready, got code=%d out=%q", code, out)
	}

	code, out, _ = runCLI(t, dir, false, "status", "--template", "{{.kind}}/{{.activeTarget}}")
	if code != 0 || strings.TrimSpace(out) != "ready/local" {
		t.Fatalf("expected template ready/local, got code=%d out=%q", code, out)
	}

	code, ttyOut, _ := runCLI(t, dir, true, "config", "schema")
	if code != 0 || !strings.Contains(ttyOut, "KEY") || strings.Contains(ttyOut, "\t") {
		t.Fatalf("expected TTY aligned table with uppercase headers and spaces, got:\n%s", ttyOut)
	}
	code, tsvOut, _ := runCLI(t, dir, false, "config", "schema")
	if code != 0 || !strings.Contains(tsvOut, "\t") || strings.HasPrefix(tsvOut, "KEY") {
		t.Fatalf("expected piped TSV without header banner, got:\n%s", tsvOut)
	}

	code, _, errOut = runCLI(t, dir, false, "token", "list", "--json-errors")
	if code != cli.ExitAuth {
		t.Fatalf("expected ExitAuth (4), got %d (%s)", code, errOut)
	}
	var structuredErr map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(errOut)), &structuredErr); err != nil {
		t.Fatalf("expected single-line structured JSON error, got %q (%v)", errOut, err)
	}
	if structuredErr["code"] != string(contract.ErrUnauthorized) || int(structuredErr["exitCode"].(float64)) != cli.ExitAuth {
		t.Fatalf("unexpected structured error payload: %+v", structuredErr)
	}

	ownerTok, err := h.Auth().CreateToken(context.Background(), hostTokenReq())
	if err != nil {
		t.Fatalf("CreateToken: %v", err)
	}
	jobID, err := h.Work().Enqueue(context.Background(), nil, hostAwaitingJobReq())
	if err != nil {
		t.Fatalf("Enqueue awaiting job: %v", err)
	}
	code, _, errOut = runCLI(t, dir, false, "--token", ownerTok.Plaintext, "job", "view", string(jobID), "--jq", ".status")
	if code != cli.ExitAwaitingApproval {
		t.Fatalf("expected ExitAwaitingApproval (8) when job status is awaitingApproval, got %d (stderr=%s)", code, errOut)
	}
}

func TestCLIAutoSpawnBackgroundApp(t *testing.T) {
	binDir := t.TempDir()
	dataDir := t.TempDir()

	modRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	wbBin := filepath.Join(binDir, "wb-real")
	build := exec.Command("go", "build", "-o", wbBin, "./cmd/workbench")
	build.Dir = modRoot
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build wb: %v\n%s", err, string(out))
	}

	pidFile := filepath.Join(binDir, "spawned.pid")
	wrapper := filepath.Join(binDir, "Comfy Workbench")
	script := "#!/bin/sh\necho $$ > \"" + pidFile + "\"\nexec \"" + wbBin + "\" host \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WORKBENCH_APP_BINARY", wrapper)

	defer func() {
		if raw, err := os.ReadFile(pidFile); err == nil {
			var pid int
			_ = json.Unmarshal(bytes.TrimSpace(raw), &pid)
			if pid > 0 {
				_ = syscall.Kill(pid, syscall.SIGTERM)
			}
		}
	}()

	code, out, errOut := runCLI(t, dataDir, false, "status", "--jq", ".kind")
	if code != 0 || strings.TrimSpace(out) != "ready" {
		t.Fatalf("expected auto-spawned background host to serve status=ready, got code=%d out=%q err=%q", code, out, errOut)
	}
}

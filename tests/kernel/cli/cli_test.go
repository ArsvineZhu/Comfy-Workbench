package cli_test

import (
	"bytes"
	"comfy-workbench/internal/cli"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func runCLI(t *testing.T, dataDir string, tty bool, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	fullArgs := append([]string{"--data-dir", dataDir, "--ephemeral-secrets"}, args...)
	code := cli.Execute(context.Background(), fullArgs, strings.NewReader(""), &stdout, &stderr, cli.RunOptions{IsTTY: &tty})
	return code, stdout.String(), stderr.String()
}

func TestCLIFormattingModesAndExitCodes(t *testing.T) {
	func() {
		dir := t.TempDir()
		code, _, errOut := runCLI(t, dir, false, "status")
		failIf(t, code != cli.ExitError || !strings.Contains(errOut, `run "workbench host" or open Comfy Workbench`), "expected unreachable host hint, got code=%d stderr=%q", code, errOut)
		var vOut, vErr bytes.Buffer
		vCode := cli.Execute(context.Background(), []string{"--version"}, strings.NewReader(""), &vOut, &vErr)
		failIf(t, vCode != 0 || strings.TrimSpace(vOut.String()) != contract.Build, "expected --version=%q, got code=%d out=%q", contract.Build, vCode, vOut.String())
		cancelCtx, cancel := context.WithCancel(context.Background())
		cancel()
		var cOut, cErr bytes.Buffer
		cCode := cli.Execute(cancelCtx, []string{"--data-dir", dir, "status"}, strings.NewReader(""), &cOut, &cErr)
		failIf(t, cCode != cli.ExitCancelled, "expected ExitCancelled (2), got %d (%s)", cCode, cErr.String())
		h, err := host.Start(context.Background(), host.Options{DataDir: dir, EphemeralSecrets: true})
		mustOKf(t, err, "host.Start: %v", err)
		defer func() { _ = h.Shutdown(context.Background()) }()
		code, out, errOut := runCLI(t, dir, false, "status", "--json")
		failIf(t, code != 0 || !strings.Contains(out, "runningJobs") || !strings.Contains(out, "activeTarget"), "expected --json field listing, got code=%d out=%q err=%q", code, out, errOut)
		code, out, errOut = runCLI(t, dir, false, "status", "--json", "kind,build")
		failIf(t, code != 0, "status --json kind,build failed: %s", errOut)
		var projected map[string]any
		mustDo(t, json.Unmarshal([]byte(out), &projected))
		failIf(t, len(projected) != 2 || projected["kind"] != "ready", "unexpected projected json: %+v", projected)
		code, out, _ = runCLI(t, dir, false, "status", "--jq", ".kind")
		failIf(t, code != 0 || strings.TrimSpace(out) != "ready", "expected --jq .kind == ready, got code=%d out=%q", code, out)
		code, out, _ = runCLI(t, dir, false, "status", "--template", "{{.kind}}/{{.activeTarget}}")
		failIf(t, code != 0 || strings.TrimSpace(out) != "ready/local", "expected template ready/local, got code=%d out=%q", code, out)
		code, ttyOut, _ := runCLI(t, dir, true, "config", "schema")
		failIf(t, code != 0 || !strings.Contains(ttyOut, "KEY") || strings.Contains(ttyOut, "\t"), "expected TTY aligned table with uppercase headers and spaces, got:\n%s", ttyOut)
		code, tsvOut, _ := runCLI(t, dir, false, "config", "schema")
		failIf(t, code != 0 || !strings.Contains(tsvOut, "\t") || strings.HasPrefix(tsvOut, "KEY"), "expected piped TSV without header banner, got:\n%s", tsvOut)
		code, _, errOut = runCLI(t, dir, false, "token", "list", "--json-errors")
		failIf(t, code != cli.ExitAuth, "expected ExitAuth (4), got %d (%s)", code, errOut)
		var structuredErr map[string]any
		mustDoArg(t, json.Unmarshal([]byte(strings.TrimSpace(errOut)), &structuredErr), "expected single-line structured JSON error, got %q (%v)", errOut)
		failIf(t, structuredErr["code"] != string(contract.ErrUnauthorized) || int(structuredErr["exitCode"].(float64)) != cli.ExitAuth, "unexpected structured error payload: %+v", structuredErr)
		ownerTok, err := h.Auth().CreateToken(context.Background(), hostTokenReq())
		mustOKf(t, err, "CreateToken: %v", err)
		jobID, err := h.Work().Enqueue(context.Background(), nil, hostAwaitingJobReq())
		mustOKf(t, err, "Enqueue awaiting job: %v", err)
		code, _, errOut = runCLI(t, dir, false, "--token", ownerTok.Plaintext, "job", "view", string(jobID), "--jq", ".status")
		failIf(t, code != cli.ExitAwaitingApproval, "expected ExitAwaitingApproval (8) when job status is awaitingApproval, got %d (stderr=%s)", code, errOut)
	}()
	func() {
		if runtime.GOOS == "windows" {
			return
		}
		binDir := t.TempDir()
		dataDir := t.TempDir()
		modRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
		mustOK(t, err, err)
		wbBin := filepath.Join(binDir, "wb-real")
		build := exec.Command("go", "build", "-o", wbBin, "./cmd/workbench")
		build.Dir = modRoot
		if out, err := build.CombinedOutput(); err != nil {
			t.Fatalf("build wb: %v\n%s", err, string(out))
		}
		pidFile := filepath.Join(binDir, "spawned.pid")
		wrapper := filepath.Join(binDir, "Comfy Workbench")
		script := "#!/bin/sh\necho $$ > \"" + pidFile + "\"\nexec \"" + wbBin + "\" host \"$@\"\n"
		mustDo(t, os.WriteFile(wrapper, []byte(script), 0o755))
		t.Setenv("WORKBENCH_APP_BINARY", wrapper)
		defer func() {
			if raw, err := os.ReadFile(pidFile); err == nil {
				var pid int
				_ = json.Unmarshal(bytes.TrimSpace(raw), &pid)
				if pid > 0 {
					if proc, findErr := os.FindProcess(pid); findErr == nil {
						_ = proc.Kill()
					}
				}
			}
		}()
		code, out, errOut := runCLI(t, dataDir, false, "status", "--jq", ".kind")
		failIf(t, code != 0 || strings.TrimSpace(out) != "ready", "expected auto-spawned background host to serve status=ready, got code=%d out=%q err=%q", code, out, errOut)
	}()
}

func mustOK(t testing.TB, err error, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatal(append([]any{err}, args...)...)
	}
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func mustDo(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func mustDoArg(t testing.TB, err error, format string, arg any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, arg, err)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}

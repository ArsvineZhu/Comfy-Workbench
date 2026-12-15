package cli_test

import (
	"comfy-workbench/internal/cli"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestCLIConnectHonorsConfiguredHostLaunchTimeout(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub test runs on non-windows")
	}
	dataDir := t.TempDir()
	mustDo(t, os.WriteFile(filepath.Join(dataDir, "tuning.json"), []byte("{\n  \"cli\": {\n    \"hostLaunchTimeout\": \"1s\"\n  }\n}\n"), 0o600))

	noopBin := filepath.Join(t.TempDir(), "noop-host.sh")
	mustDo(t, os.WriteFile(noopBin, []byte("#!/bin/sh\nexit 0\n"), 0o755))
	t.Setenv("WORKBENCH_APP_BINARY", noopBin)

	start := time.Now()
	_, err := cli.Connect(context.Background(), dataDir, "", true, 0)
	elapsed := time.Since(start)
	failIf(t, diag.CodeOf(err) != contract.ErrWorkerUnavailable, "expected WORKER_UNAVAILABLE when auto-launched host never binds pipe, got %v", err)
	failIf(t, elapsed < 900*time.Millisecond || elapsed > 4*time.Second, "expected cli.hostLaunchTimeout=1s honored (~1s..2.5s), elapsed=%s", elapsed)
}

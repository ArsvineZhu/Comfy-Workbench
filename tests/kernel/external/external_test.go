package external_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
)

func TestHTTPPoliciesAndTraceHeader(t *testing.T) {
	var gotTrace string
	loopSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotTrace = r.Header.Get("X-Workbench-Trace")
		w.WriteHeader(http.StatusOK)
	}))
	defer loopSrv.Close()

	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	loopClient := external.NewHTTP(external.PolicyLoopback, external.HTTPOptions{})

	tr := diag.NewTrace()
	ctx := diag.WithTrace(context.Background(), tr)
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, loopSrv.URL, nil)
	resp, err := loopClient.Do(req)
	if err != nil {
		t.Fatalf("loopback request failed despite Proxy:nil: %v", err)
	}
	_ = resp.Body.Close()
	if gotTrace != tr.ID {
		t.Fatalf("expected X-Workbench-Trace %q, got %q", tr.ID, gotTrace)
	}

	t.Setenv("HTTP_PROXY", "")
	var targetAuth string
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
	}))
	defer targetSrv.Close()

	originSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+"/landed", http.StatusFound)
	}))
	defer originSrv.Close()

	extClient := external.NewHTTP(external.PolicyExternal, external.HTTPOptions{})
	extReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, originSrv.URL+"/start", nil)
	extReq.Header.Set("Authorization", "Bearer supersecret")
	extResp, err := extClient.Do(extReq)
	if err != nil {
		t.Fatalf("external redirect request failed: %v", err)
	}
	_ = extResp.Body.Close()
	if targetAuth != "" {
		t.Fatalf("expected Authorization header stripped on cross-host redirect, got %q", targetAuth)
	}
}

func isProcessGoneOrZombie(pid int) bool {
	if err := syscall.Kill(pid, 0); err != nil {
		return true
	}
	if statRaw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil {
		// Format: "<pid> (<comm>) <state> ..."
		s := string(statRaw)
		if idx := strings.LastIndex(s, ") "); idx != -1 && len(s) > idx+2 {
			state := s[idx+2]
			if state == 'Z' || state == 'X' {
				return true
			}
		}
	}
	return false
}

func TestStartProcGroupKillAndStderrRing(t *testing.T) {
	pyPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	dir := t.TempDir()
	childPidFile := filepath.Join(dir, "child.pid")

	script := `
import os, signal, subprocess, sys, time
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
child = subprocess.Popen([sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"])
with open(sys.argv[1], "w") as f:
    f.write(str(child.pid))
sys.stderr.write("leaked token cw_ag_secret123456 in stderr\n" + ("X" * 2048))
sys.stderr.flush()
time.sleep(60)
`
	ctx, cancel := context.WithCancel(context.Background())
	proc, err := external.StartProc(ctx, external.ProcSpec{
		Path:        pyPath,
		Args:        []string{"-c", script, childPidFile},
		Grace:       100 * time.Millisecond,
		StderrLimit: 512,
	})
	if err != nil {
		t.Fatalf("StartProc: %v", err)
	}

	var childPID int
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(childPidFile); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
			childPID, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
			if childPID > 0 {
				break
			}
		}
		time.Sleep(30 * time.Millisecond)
	}
	if childPID == 0 {
		cancel()
		t.Fatal("timed out waiting for child pid file")
	}

	cancel()
	_ = proc.Wait()

	reaped := false
	for i := 0; i < 40; i++ {
		if isProcessGoneOrZombie(childPID) {
			reaped = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !reaped {
		_ = syscall.Kill(childPID, syscall.SIGKILL)
		t.Fatalf("grandchild pid %d survived process group termination", childPID)
	}

	stderrOut := proc.Stderr()
	if len(stderrOut) > 512 {
		t.Fatalf("expected stderr ring capped at 512 bytes, got %d", len(stderrOut))
	}
	if strings.Contains(stderrOut, "cw_ag_secret123456") {
		t.Fatalf("unredacted agent token in stderr: %s", stderrOut)
	}
}

func TestWorkerClientJSONRPCAndNotifications(t *testing.T) {
	pyPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	dir := t.TempDir()
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	defer func() { _ = stream.Close() }()

	workerScript := filepath.Join(dir, "mock_worker.py")
	scriptBody := `
import json, sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "interactive.task":
        tid = msg.get("traceId") or ""
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "$/progress", "params": {"id": req_id, "phase": "sampling", "current": 2, "total": 4}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "$/output", "params": {"callId": req_id, "stream": "milestone", "line": "loaded model"}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "$/log", "params": {"callId": req_id, "traceId": tid, "level": "info", "name": "worker.step", "fields": {"ok": True}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "$/prompt_request", "params": {"callId": req_id, "promptId": "p1", "title": "Auth", "message": "Enter code", "secret": True}}) + "\n")
        sys.stdout.flush()

        reply_line = sys.stdin.readline()
        reply = json.loads(reply_line)
        val = reply["params"]["value"]
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"traceId": tid, "answer": val}}) + "\n")
        sys.stdout.flush()

    elif method == "slow.cancel":
        cancel_file = params["cancelFile"]
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "$/output", "params": {"callId": req_id, "stream": "stdout", "line": "ready"}}) + "\n")
        sys.stdout.flush()
        cancel_line = sys.stdin.readline()
        with open(cancel_file, "w") as f:
            f.write(cancel_line)
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32800, "message": "cancelled"}}) + "\n")
        sys.stdout.flush()
`
	if err := os.WriteFile(workerScript, []byte(scriptBody), 0o600); err != nil {
		t.Fatalf("write mock worker: %v", err)
	}

	wc, err := external.StartWorker(context.Background(), external.WorkerSpec{
		Name: "mock",
		Path: pyPath,
		Args: []string{"-u", workerScript},
	}, stream)
	if err != nil {
		t.Fatalf("StartWorker: %v", err)
	}
	defer func() { _ = wc.Close() }()

	tr := diag.NewTrace()
	ctx := diag.WithTrace(context.Background(), tr)

	var (
		gotProgress contract.JobProgress
		gotOutput   string
		gotPromptID string
		out         struct {
			TraceID string `json:"traceId"`
			Answer  string `json:"answer"`
		}
	)

	err = wc.Call(ctx, "interactive.task", map[string]any{"seed": 42}, &out, &external.WorkerHooks{
		OnProgress: func(p contract.JobProgress) {
			gotProgress = p
		},
		OnOutput: func(streamName, line string) {
			gotOutput = streamName + ":" + line
		},
		OnPrompt: func(_ context.Context, p contract.InteractivePrompt) (string, error) {
			gotPromptID = p.PromptID
			return "approved-secret", nil
		},
	})
	if err != nil {
		t.Fatalf("WorkerClient.Call: %v", err)
	}
	if out.TraceID != tr.ID || out.Answer != "approved-secret" {
		t.Fatalf("unexpected rpc result: %+v", out)
	}
	if gotProgress.Step != 2 || gotProgress.Total != 4 {
		t.Fatalf("unexpected progress: %+v", gotProgress)
	}
	if gotOutput != "milestone:loaded model" {
		t.Fatalf("unexpected output: %q", gotOutput)
	}
	if gotPromptID != "p1" {
		t.Fatalf("unexpected prompt id: %q", gotPromptID)
	}

	events, err := stream.Query(tr.ID)
	if err != nil || len(events) == 0 {
		t.Fatalf("expected worker $/log recorded in diag.Stream, got %v (err=%v)", events, err)
	}
	if events[0].Source != diag.WorkerSource("mock") {
		t.Fatalf("expected source worker:mock, got %q", events[0].Source)
	}

	cancelFile := filepath.Join(dir, "cancelled.json")
	cctx, ccancel := context.WithCancel(ctx)
	readyCh := make(chan struct{})
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- wc.Call(cctx, "slow.cancel", map[string]any{"cancelFile": cancelFile}, nil, &external.WorkerHooks{
			OnOutput: func(_, line string) {
				if line == "ready" {
					close(readyCh)
				}
			},
		})
	}()
	<-readyCh
	ccancel()
	if callErr := <-doneCh; diag.CodeOf(callErr) != contract.ErrCancelled {
		t.Fatalf("expected CANCELLED fault, got %v", callErr)
	}

	var cancelMsg map[string]any
	for i := 0; i < 40; i++ {
		if raw, err := os.ReadFile(cancelFile); err == nil && len(raw) > 0 {
			_ = json.Unmarshal(raw, &cancelMsg)
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if cancelMsg["method"] != "$/cancel" {
		t.Fatalf("expected $/cancel notification sent to worker, got %+v", cancelMsg)
	}
}

func TestPipeLockTunnelKeyringAndDirs(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "wbdata")

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleSock := filepath.Join(dir, ".workbench.sock")
	if err := os.WriteFile(staleSock, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}

	ln, sockPath, err := external.ListenPipe(dir)
	if err != nil {
		t.Fatalf("ListenPipe over stale socket failed: %v", err)
	}
	acceptDone := make(chan struct{})
	go func() {
		defer close(acceptDone)
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("pong"))
			_ = c.Close()
		}
	}()
	defer func() {
		_ = ln.Close()
		<-acceptDone
	}()

	st, err := os.Stat(sockPath)
	if err != nil {
		t.Fatalf("stat socket: %v", err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 socket perm, got %o", st.Mode().Perm())
	}

	if _, _, err2 := external.ListenPipe(dir); diag.CodeOf(err2) != contract.ErrDataDirLocked {
		t.Fatalf("expected DATA_DIR_LOCKED on active socket, got %v", err2)
	}

	conn, err := external.DialPipe(context.Background(), dir)
	if err != nil {
		t.Fatalf("DialPipe: %v", err)
	}
	buf, _ := io.ReadAll(conn)
	_ = conn.Close()
	if string(buf) != "pong" {
		t.Fatalf("expected pong, got %q", string(buf))
	}

	lk1, err := external.LockDataDir(dir)
	if err != nil {
		t.Fatalf("LockDataDir 1: %v", err)
	}
	if _, err := external.LockDataDir(dir); diag.CodeOf(err) != contract.ErrDataDirLocked {
		t.Fatalf("expected DATA_DIR_LOCKED on second lock, got %v", err)
	}
	_ = lk1.Close()
	lk2, err := external.LockDataDir(dir)
	if err != nil {
		t.Fatalf("LockDataDir after unlock: %v", err)
	}
	_ = lk2.Close()

	tcpLn, port, err := external.ListenLoopback(0)
	if err != nil {
		t.Fatalf("ListenLoopback: %v", err)
	}
	defer func() { _ = tcpLn.Close() }()
	if tcpAddr := tcpLn.Addr().(*net.TCPAddr); !tcpAddr.IP.Equal(net.ParseIP("127.0.0.1")) || port <= 0 {
		t.Fatalf("expected 127.0.0.1 listener, got %v (port=%d)", tcpAddr, port)
	}

	pr1, pw1 := io.Pipe()
	pr2, pw2 := io.Pipe()
	closedFlag := false
	c1 := external.NewStdioConn(pr1, pw2, func() error {
		closedFlag = true
		return nil
	})
	c2 := external.NewStdioConn(pr2, pw1, nil)
	go func() {
		_, _ = c1.Write([]byte("hello-stdio"))
	}()
	rbuf := make([]byte, 32)
	n, err := c2.Read(rbuf)
	if err != nil || string(rbuf[:n]) != "hello-stdio" {
		t.Fatalf("NewStdioConn read=%q err=%v", string(rbuf[:n]), err)
	}
	_ = c1.Close()
	_ = c2.Close()
	if !closedFlag {
		t.Fatal("expected NewStdioConn onClose callback invoked")
	}

	kr := external.NewKeyring(dir, true)
	if err := kr.Set("hf_token", "hf_1234567890abcdef"); err != nil {
		t.Fatalf("Keyring.Set: %v", err)
	}
	gotSecret, err := kr.Get("hf_token")
	if err != nil || gotSecret != "hf_1234567890abcdef" {
		t.Fatalf("Keyring.Get: %q, %v", gotSecret, err)
	}
	secInfo, err := os.Stat(filepath.Join(dir, ".secrets.json"))
	if err != nil || secInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 .secrets.json, err=%v mode=%v", err, secInfo)
	}
	if err := kr.Delete("hf_token"); err != nil {
		t.Fatalf("Keyring.Delete: %v", err)
	}
	if _, err := kr.Get("hf_token"); !errors.Is(err, external.ErrSecretNotFound) {
		t.Fatalf("expected ErrSecretNotFound, got %v", err)
	}

	tomlDir := t.TempDir()
	tomlFile := filepath.Join(tomlDir, "local.toml")
	tomlTarget := filepath.Join(tomlDir, "from_toml")
	if err := os.WriteFile(tomlFile, []byte("[studio]\ndata_dir = \""+filepath.ToSlash(tomlTarget)+"\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WORKBENCH_DATA_DIR", "")
	res1, err := external.ResolveDataDir("", tomlFile)
	if err != nil || res1 != tomlTarget {
		t.Fatalf("expected local.toml target %q, got %q (%v)", tomlTarget, res1, err)
	}
	envTarget := filepath.Join(tomlDir, "from_env")
	t.Setenv("WORKBENCH_DATA_DIR", envTarget)
	res2, err := external.ResolveDataDir("", tomlFile)
	if err != nil || res2 != envTarget {
		t.Fatalf("expected env target %q, got %q (%v)", envTarget, res2, err)
	}
	flagTarget := filepath.Join(tomlDir, "from_flag")
	res3, err := external.ResolveDataDir(flagTarget, tomlFile)
	if err != nil || res3 != flagTarget {
		t.Fatalf("expected flag target %q, got %q (%v)", flagTarget, res3, err)
	}
}

func TestWorkerCrashUnblocksConcurrentCallsAndPrompts(t *testing.T) {
	pyPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	dir := t.TempDir()
	workerScript := filepath.Join(dir, "crash_worker.py")
	scriptBody := `
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "block.prompt":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "$/prompt_request", "params": {"callId": msg["id"], "promptId": "p_crash", "title": "Wait", "message": "Hold", "secret": False}}) + "\n")
        sys.stdout.flush()
    elif msg.get("method") == "boom.crash":
        sys.stderr.write("fatal crash token cw_ag_999999999999\n")
        sys.stderr.flush()
        os._exit(1)
`
	if err := os.WriteFile(workerScript, []byte(scriptBody), 0o600); err != nil {
		t.Fatal(err)
	}
	wc, err := external.StartWorker(context.Background(), external.WorkerSpec{
		Name: "crash", Path: pyPath, Args: []string{"-u", workerScript},
	}, nil)
	if err != nil {
		t.Fatalf("StartWorker: %v", err)
	}
	promptEntered := make(chan struct{})
	errCh1, errCh2 := make(chan error, 1), make(chan error, 1)
	go func() {
		errCh1 <- wc.Call(context.Background(), "block.prompt", nil, nil, &external.WorkerHooks{
			OnPrompt: func(pctx context.Context, _ contract.InteractivePrompt) (string, error) {
				close(promptEntered)
				<-pctx.Done()
				return "", pctx.Err()
			},
		})
	}()
	<-promptEntered
	go func() {
		errCh2 <- wc.Call(context.Background(), "boom.crash", nil, nil, nil)
	}()
	for _, ch := range []chan error{errCh1, errCh2} {
		select {
		case cErr := <-ch:
			if diag.CodeOf(cErr) != contract.ErrWorkerUnavailable {
				t.Fatalf("expected WORKER_UNAVAILABLE on crash, got %v", cErr)
			}
			if strings.Contains(cErr.Error(), "cw_ag_999999999999") {
				t.Fatalf("unredacted secret in crash error: %v", cErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for concurrent call after worker crash")
		}
	}
	if err := wc.Close(); err != nil {
		t.Fatalf("Close after crash: %v", err)
	}
}

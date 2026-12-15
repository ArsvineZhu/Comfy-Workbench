package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

var workbenchBin string

func TestMain(m *testing.M) {
	tmpDir, err := os.MkdirTemp("", "wb-e2e-bin-*")
	if err != nil {
		fmt.Fprintf(os.Stderr, "mkdirtemp: %v\n", err)
		os.Exit(1)
	}
	binName := "workbench"
	if runtime.GOOS == "windows" {
		binName = "workbench.exe"
	}
	workbenchBin = filepath.Join(tmpDir, binName)
	modRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		fmt.Fprintf(os.Stderr, "abs root: %v\n", err)
		os.Exit(1)
	}
	buildCmd := exec.Command("go", "build", "-ldflags", "-X comfy-workbench/internal/contract.Build=20261213.2030+e2etest", "-o", workbenchBin, "./cmd/workbench")
	buildCmd.Dir = modRoot
	if out, err := buildCmd.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "go build ./cmd/workbench failed: %v\n%s\n", err, string(out))
		_ = os.RemoveAll(tmpDir)
		os.Exit(1)
	}
	code := m.Run()
	_ = os.RemoveAll(tmpDir)
	os.Exit(code)
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type hostProcess struct {
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	stdout   *syncBuffer
	stderr   *syncBuffer
	lines    chan string
	done     chan error
	readDone chan struct{}
	stopOnce sync.Once
}

func startHostSubprocess(t *testing.T, dataDir string) *hostProcess {
	t.Helper()
	cmd := exec.Command(workbenchBin, "host", "--data-dir", dataDir, "--ephemeral-secrets")
	stdinPipe, err := cmd.StdinPipe()
	mustOKf(t, err, "StdinPipe: %v", err)
	stdoutPipe, err := cmd.StdoutPipe()
	mustOKf(t, err, "StdoutPipe: %v", err)
	outBuf := &syncBuffer{}
	errBuf := &syncBuffer{}
	cmd.Stderr = errBuf
	mustDoFmt(t, cmd.Start(), "start workbench host: %v")
	hp := &hostProcess{cmd: cmd, stdin: stdinPipe, stdout: outBuf, stderr: errBuf, lines: make(chan string, 64), done: make(chan error, 1), readDone: make(chan struct{})}
	t.Cleanup(func() { hp.killQuiet() })
	go func() {
		defer close(hp.readDone)
		r := bufio.NewReader(stdoutPipe)
		var lineAcc strings.Builder
		buf := make([]byte, 256)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				chunk := string(buf[:n])
				_, _ = outBuf.Write(buf[:n])
				lineAcc.WriteString(chunk)
				cur := lineAcc.String()
				if strings.Contains(cur, "\n") || strings.Contains(cur, "[y/N]:") {
					select {
					case hp.lines <- cur:
					default:
					}
					lineAcc.Reset()
				}
			}
			if err != nil {
				break
			}
		}
	}()
	go func() {
		hp.done <- cmd.Wait()
	}()
	deadline := time.After(8 * time.Second)
	for {
		if strings.Contains(hp.stdout.String(), "Comfy Workbench host ready") {
			return hp
		}
		select {
		case err := <-hp.done:
			t.Fatalf("workbench host exited before ready: %v\nstdout: %s\nstderr: %s", err, hp.stdout.String(), hp.stderr.String())
		case <-hp.lines:
		case <-time.After(25 * time.Millisecond):
		case <-deadline:
			_ = cmd.Process.Kill()
			t.Fatalf("timed out waiting for host ready\nstdout: %s\nstderr: %s", hp.stdout.String(), hp.stderr.String())
		}
	}
}

func (hp *hostProcess) stop(t *testing.T) {
	t.Helper()
	var waitErr error
	var timedOut bool
	hp.stopOnce.Do(func() {
		_ = hp.stdin.Close()
		if runtime.GOOS == "windows" {
			_ = hp.cmd.Process.Kill()
			waitErr = <-hp.done
			<-hp.readDone
			return
		}
		_ = hp.cmd.Process.Signal(syscall.SIGTERM)
		select {
		case waitErr = <-hp.done:
		case <-time.After(8 * time.Second):
			timedOut = true
			_ = hp.cmd.Process.Kill()
			waitErr = <-hp.done
		}
		<-hp.readDone
	})
	failIfMsg(t, timedOut, "timed out waiting for host graceful shutdown")
	if runtime.GOOS != "windows" {
		failIf(t, waitErr != nil, "host shutdown returned non-zero: %v\nstderr: %s", waitErr, hp.stderr.String())
	}
}

func (hp *hostProcess) killQuiet() {
	hp.stopOnce.Do(func() {
		_ = hp.stdin.Close()
		_ = hp.cmd.Process.Kill()
		if err := <-hp.done; err != nil {
			_ = err
		}
		<-hp.readDone
	})
}

func execWorkbench(ctx context.Context, dataDir string, args ...string) (int, string, string) {
	fullArgs := append([]string{"--data-dir", dataDir, "--ephemeral-secrets"}, args...)
	cmd := exec.CommandContext(ctx, workbenchBin, fullArgs...)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	code := 0
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			code = ee.ExitCode()
		} else {
			code = 1
		}
	}
	return code, outBuf.String(), errBuf.String()
}

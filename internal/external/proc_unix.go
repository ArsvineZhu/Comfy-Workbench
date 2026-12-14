//go:build !windows

package external

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

type Proc struct {
	cmd     *exec.Cmd
	pid     int
	stdin   io.WriteCloser
	stdout  io.ReadCloser
	stderr  *ringBuffer
	done    chan struct{}
	waitErr error
	killMu  sync.Mutex
}

func StartProc(ctx context.Context, spec ProcSpec) (*Proc, error) {
	if spec.Path == "" {
		return nil, diag.NewFault(contract.ErrValidation, "process path is empty", nil)
	}
	cmd := exec.Command(spec.Path, spec.Args...)
	cmd.Dir, cmd.SysProcAttr = spec.Dir, &syscall.SysProcAttr{Setpgid: true}
	if len(spec.Env) > 0 {
		cmd.Env = append(os.Environ(), spec.Env...)
	}
	ring := newRingBuffer(spec.StderrLimit)
	cmd.Stderr = ring
	var stdinPipe io.WriteCloser
	var stdoutPipe io.ReadCloser
	var err error
	if spec.StdinPipe {
		if stdinPipe, err = cmd.StdinPipe(); err != nil {
			return nil, diag.Wrap(err, contract.ErrInternal, "failed to create stdin pipe", nil)
		}
	}
	if spec.StdoutPipe {
		if stdoutPipe, err = cmd.StdoutPipe(); err != nil {
			return nil, diag.Wrap(err, contract.ErrInternal, "failed to create stdout pipe", nil)
		}
	}
	if err := cmd.Start(); err != nil {
		return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to start process", map[string]any{"path": spec.Path})
	}
	p := &Proc{cmd: cmd, pid: cmd.Process.Pid, stdin: stdinPipe, stdout: stdoutPipe, stderr: ring, done: make(chan struct{})}
	go func() {
		p.waitErr = cmd.Wait()
		close(p.done)
	}()
	if !spec.Detached && ctx != nil {
		grace := cmp.Or(spec.Grace, 2*time.Second)
		go func() {
			select {
			case <-p.done:
			case <-ctx.Done():
				p.terminateGroup(grace)
			}
		}()
	}
	return p, nil
}
func (p *Proc) terminateGroup(grace time.Duration) {
	p.killMu.Lock()
	defer p.killMu.Unlock()
	if grace > 0 {
		_ = syscall.Kill(-p.pid, syscall.SIGTERM)
		timer := time.NewTimer(grace)
		select {
		case <-p.done:
		case <-timer.C:
		}
		timer.Stop()
	}
	_ = syscall.Kill(-p.pid, syscall.SIGKILL)
}
func (p *Proc) PID() int              { return p.pid }
func (p *Proc) Stdin() io.WriteCloser { return p.stdin }
func (p *Proc) Stdout() io.ReadCloser { return p.stdout }
func (p *Proc) Stderr() string        { return diag.RedactString(p.stderr.String()) }
func (p *Proc) Done() <-chan struct{} { return p.done }
func (p *Proc) Kill()                 { p.terminateGroup(0) }
func (p *Proc) Wait() error           { <-p.Done(); return p.waitErr }

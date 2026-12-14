//go:build !windows

package external

import (
	"context"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

type Proc struct {
	cmd    *exec.Cmd
	pid    int
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr *ringBuffer

	done    chan struct{}
	waitErr error
	killMu  sync.Mutex
}

func StartProc(ctx context.Context, spec ProcSpec) (*Proc, error) {
	if spec.Path == "" {
		return nil, diag.NewFault(contract.ErrValidation, "process path is empty", nil)
	}
	cmd := exec.Command(spec.Path, spec.Args...)
	cmd.Dir = spec.Dir
	if len(spec.Env) > 0 {
		cmd.Env = append(os.Environ(), spec.Env...)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}

	limit := spec.StderrLimit
	if limit <= 0 {
		limit = 65536
	}
	ring := newRingBuffer(limit)
	cmd.Stderr = ring

	var stdinPipe io.WriteCloser
	var stdoutPipe io.ReadCloser
	var err error
	if spec.StdinPipe {
		stdinPipe, err = cmd.StdinPipe()
		if err != nil {
			return nil, diag.Wrap(err, contract.ErrInternal, "failed to create stdin pipe", nil)
		}
	}
	if spec.StdoutPipe {
		stdoutPipe, err = cmd.StdoutPipe()
		if err != nil {
			return nil, diag.Wrap(err, contract.ErrInternal, "failed to create stdout pipe", nil)
		}
	}

	if err := cmd.Start(); err != nil {
		return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to start process", map[string]any{"path": spec.Path})
	}

	p := &Proc{
		cmd:    cmd,
		pid:    cmd.Process.Pid,
		stdin:  stdinPipe,
		stdout: stdoutPipe,
		stderr: ring,
		done:   make(chan struct{}),
	}

	go func() {
		p.waitErr = cmd.Wait()
		close(p.done)
	}()

	if !spec.Detached && ctx != nil {
		grace := spec.Grace
		if grace == 0 {
			grace = 2 * time.Second
		}
		go func() {
			select {
			case <-p.done:
				return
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
	// Always sweep the entire process group -pgid with SIGKILL so any child that ignored SIGTERM is reaped.
	_ = syscall.Kill(-p.pid, syscall.SIGKILL)
}

func (p *Proc) PID() int              { return p.pid }
func (p *Proc) Stdin() io.WriteCloser { return p.stdin }
func (p *Proc) Stdout() io.ReadCloser { return p.stdout }
func (p *Proc) Stderr() string        { return diag.RedactString(p.stderr.String()) }
func (p *Proc) Done() <-chan struct{} { return p.done }

func (p *Proc) Kill() {
	p.terminateGroup(0)
}

func (p *Proc) Wait() error {
	<-p.Done()
	return p.waitErr
}

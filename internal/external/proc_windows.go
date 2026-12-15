//go:build windows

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
	"unsafe"

	"golang.org/x/sys/windows"
)

type Proc struct {
	cmd     *exec.Cmd
	pid     int
	stdin   io.WriteCloser
	stdout  io.ReadCloser
	stderr  *ringBuffer
	job     windows.Handle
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
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.WaitDelay = max(cmp.Or(spec.Grace, 2*time.Second), 2*time.Second)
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
	var job windows.Handle
	if !spec.Detached {
		if job, err = windows.CreateJobObject(nil, nil); err != nil {
			return nil, diag.Wrap(err, contract.ErrInternal, "failed to create windows job object", nil)
		}
		var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
			_ = windows.CloseHandle(job)
			return nil, diag.Wrap(err, contract.ErrInternal, "failed to configure windows job object", nil)
		}
	}
	if err := cmd.Start(); err != nil {
		if job != 0 {
			_ = windows.CloseHandle(job)
		}
		return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to start process", map[string]any{"path": spec.Path})
	}
	if job != 0 {
		procHandle, openErr := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
		if openErr != nil {
			_ = windows.CloseHandle(job)
			job = 0
		} else {
			assignErr := windows.AssignProcessToJobObject(job, procHandle)
			_ = windows.CloseHandle(procHandle)
			if assignErr != nil {
				_ = windows.CloseHandle(job)
				job = 0
			}
		}
	}
	p := &Proc{cmd: cmd, pid: cmd.Process.Pid, stdin: stdinPipe, stdout: stdoutPipe, stderr: ring, job: job, done: make(chan struct{})}
	go func() {
		p.waitErr = cmd.Wait()
		p.closeJob()
		close(p.done)
	}()
	if !spec.Detached && ctx != nil {
		grace := cmp.Or(spec.Grace, 2*time.Second)
		go func() {
			select {
			case <-p.done:
			case <-ctx.Done():
				p.terminateJob(grace)
			}
		}()
	}
	return p, nil
}

func (p *Proc) closeJob() {
	p.killMu.Lock()
	if p.job != 0 {
		_ = windows.CloseHandle(p.job)
		p.job = 0
	}
	p.killMu.Unlock()
}

func (p *Proc) terminateJob(grace time.Duration) {
	if p.stdin != nil {
		_ = p.stdin.Close()
	}
	if grace > 0 {
		timer := time.NewTimer(grace)
		defer timer.Stop()
		select {
		case <-p.done:
			return
		case <-timer.C:
		}
	}
	p.killMu.Lock()
	defer p.killMu.Unlock()
	if p.job != 0 {
		_ = windows.TerminateJobObject(p.job, 1)
		_ = windows.CloseHandle(p.job)
		p.job = 0
	} else if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
}

func (p *Proc) PID() int { return p.pid }

func (p *Proc) Stdin() io.WriteCloser { return p.stdin }

func (p *Proc) Stdout() io.ReadCloser { return p.stdout }

func (p *Proc) Stderr() string { return diag.RedactString(p.stderr.String()) }

func (p *Proc) Done() <-chan struct{} { return p.done }

func (p *Proc) Kill() { p.terminateJob(0) }

func (p *Proc) Wait() error { <-p.Done(); return p.waitErr }

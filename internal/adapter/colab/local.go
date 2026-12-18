package colab

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type LocalComfySpec struct {
	PythonPath     string
	MainPath       string
	WorkDir        string
	Host           string
	Port           int
	ExtraArgs      []string
	Env            []string
	CancelGrace    time.Duration
	StartupTimeout time.Duration
	ProbeTimeout   time.Duration
	StderrLimit    int
}

type LocalComfy struct {
	baseURL string
	cancel  context.CancelFunc
	proc    *external.Proc
	mu      sync.Mutex
	stopped bool
}

func ensureUTF8PythonEnv(base []string) []string {
	out := append([]string(nil), base...)
	joined := "\n" + strings.ToUpper(strings.Join(base, "\n"))
	if !strings.Contains(joined, "\nPYTHONUTF8=") {
		out = append(out, "PYTHONUTF8=1")
	}
	if !strings.Contains(joined, "\nPYTHONIOENCODING=") {
		out = append(out, "PYTHONIOENCODING=utf-8")
	}
	return out
}

func StartLocalComfy(ctx context.Context, spec LocalComfySpec) (*LocalComfy, error) {
	if strings.TrimSpace(spec.PythonPath) == "" || strings.TrimSpace(spec.MainPath) == "" || spec.Port <= 0 {
		return nil, diag.NewFault(contract.ErrValidation, "local ComfyUI start requires pythonPath, mainPath, and positive port", nil)
	}
	if st, err := os.Stat(spec.MainPath); err != nil || st.IsDir() {
		return nil, diag.NewFault(contract.ErrNotFound, "local ComfyUI main.py not found", map[string]any{"mainPath": spec.MainPath})
	}
	host := cmp.Or(strings.TrimSpace(spec.Host), "127.0.0.1")
	args := append([]string{spec.MainPath, "--listen", host, "--port", strconv.Itoa(spec.Port)}, spec.ExtraArgs...)
	procCtx, cancel := context.WithCancel(ctx)
	proc, err := external.StartProc(procCtx, external.ProcSpec{
		Path: spec.PythonPath, Args: args, Dir: spec.WorkDir,
		Env: ensureUTF8PythonEnv(spec.Env), Grace: spec.CancelGrace, StderrLimit: spec.StderrLimit,
	})
	if err != nil {
		cancel()
		return nil, err
	}
	baseURL := fmt.Sprintf("http://%s:%d", host, spec.Port)
	prober := NewProber(ProberOptions{ProbeTimeout: cmp.Or(spec.ProbeTimeout, time.Second), ConnectTimeout: time.Second})
	deadline := time.Now().Add(cmp.Or(spec.StartupTimeout, time.Second))
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for time.Now().Before(deadline) {
		select {
		case <-proc.Done():
			cancel()
			msg := "local ComfyUI exited during startup"
			if tail := strings.TrimSpace(proc.Stderr()); tail != "" {
				msg += ": " + tail
			}
			return nil, diag.NewFault(contract.ErrUpstream, msg, map[string]any{"pythonPath": spec.PythonPath, "mainPath": spec.MainPath})
		case <-ctx.Done():
			return &LocalComfy{baseURL: baseURL, cancel: cancel, proc: proc}, nil
		case <-ticker.C:
			if prober.ProbeComfyEndpoint(ctx, baseURL).Online {
				return &LocalComfy{baseURL: baseURL, cancel: cancel, proc: proc}, nil
			}
		}
	}
	return &LocalComfy{baseURL: baseURL, cancel: cancel, proc: proc}, nil
}

func (l *LocalComfy) BaseURL() string { return l.baseURL }

func (l *LocalComfy) PID() int { return l.proc.PID() }

func (l *LocalComfy) Running() bool {
	select {
	case <-l.proc.Done():
		return false
	default:
		return true
	}
}

func (l *LocalComfy) Stop() error {
	l.mu.Lock()
	if l.stopped {
		l.mu.Unlock()
		return nil
	}
	l.stopped = true
	l.mu.Unlock()
	l.cancel()
	_ = l.proc.Wait()
	return nil
}

type ProberOptions struct {
	MaxRedirects   int
	ProbeTimeout   time.Duration
	ConnectTimeout time.Duration
	StderrLimit    int
}

type EndpointProbe struct {
	Online       bool
	GpuName      string
	VramUsedMiB  int
	VramTotalMiB int
}

type HostProbe struct {
	LocalGpuAvailable bool
	DriverRelease     string
	PythonReady       bool
}

type Prober struct {
	httpClient *http.Client
	opts       ProberOptions
}

func NewProber(opts ProberOptions) *Prober {
	return &Prober{
		httpClient: external.NewHTTP(external.PolicyLoopback, external.HTTPOptions{
			MaxRedirects:   opts.MaxRedirects,
			RequestTimeout: opts.ProbeTimeout,
			ConnectTimeout: opts.ConnectTimeout,
		}),
		opts: opts,
	}
}

func (p *Prober) ProbeComfyEndpoint(ctx context.Context, baseURL string) EndpointProbe {
	clean := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if clean == "" {
		return EndpointProbe{}
	}
	probeCtx := ctx
	if p.opts.ProbeTimeout > 0 {
		var cancel context.CancelFunc
		probeCtx, cancel = context.WithTimeout(ctx, p.opts.ProbeTimeout)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, clean+"/system_stats", nil)
	if err != nil {
		return EndpointProbe{}
	}
	resp, err := p.httpClient.Do(req)
	if err != nil {
		return EndpointProbe{}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return EndpointProbe{}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return EndpointProbe{Online: true}
	}
	var stats struct {
		Devices []struct {
			Name      string `json:"name"`
			VramTotal int64  `json:"vram_total"`
			VramFree  int64  `json:"vram_free"`
		} `json:"devices"`
	}
	if json.Unmarshal(raw, &stats) != nil || len(stats.Devices) == 0 {
		return EndpointProbe{Online: true}
	}
	dev := stats.Devices[0]
	totalMiB := int(dev.VramTotal >> 20)
	freeMiB := int(dev.VramFree >> 20)
	return EndpointProbe{
		Online:       true,
		GpuName:      strings.TrimSpace(dev.Name),
		VramUsedMiB:  max(0, totalMiB-freeMiB),
		VramTotalMiB: totalMiB,
	}
}

func (p *Prober) ProbeHost(ctx context.Context, pythonPath string) HostProbe {
	var out HostProbe
	if smiOut, err := runShortCommand(ctx, p.opts, "nvidia-smi", "--query-gpu=driver_version,name", "--format=csv,noheader,nounits"); err == nil {
		for _, line := range strings.Split(smiOut, "\n") {
			if parts := strings.SplitN(strings.TrimSpace(line), ",", 2); len(parts) > 0 && strings.TrimSpace(parts[0]) != "" {
				out.LocalGpuAvailable = true
				out.DriverRelease = strings.TrimSpace(parts[0])
				break
			}
		}
	}
	if strings.TrimSpace(pythonPath) != "" {
		if pyOut, err := runShortCommand(ctx, p.opts, pythonPath, "-c", "import sys; sys.stdout.write('OK')"); err == nil && strings.Contains(pyOut, "OK") {
			out.PythonReady = true
		}
	}
	return out
}

func runShortCommand(ctx context.Context, opts ProberOptions, path string, args ...string) (string, error) {
	cmdCtx := ctx
	if opts.ProbeTimeout > 0 {
		var cancel context.CancelFunc
		cmdCtx, cancel = context.WithTimeout(ctx, opts.ProbeTimeout)
		defer cancel()
	}
	proc, err := external.StartProc(cmdCtx, external.ProcSpec{
		Path:        path,
		Args:        args,
		Env:         ensureUTF8PythonEnv(nil),
		Grace:       opts.ProbeTimeout,
		StderrLimit: opts.StderrLimit,
		StdoutPipe:  true,
	})
	if err != nil {
		return "", err
	}
	raw, _ := io.ReadAll(io.LimitReader(proc.Stdout(), 1<<16))
	if err := proc.Wait(); err != nil {
		return "", err
	}
	return string(raw), nil
}

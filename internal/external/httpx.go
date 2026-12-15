package external

import (
	"comfy-workbench/internal/diag"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type HTTPPolicy int

const (
	PolicyLoopback HTTPPolicy = iota
	PolicyExternal
)

type HTTPOptions struct {
	MaxRedirects                                           int
	RequestTimeout, ConnectTimeout, ExternalConnectTimeout time.Duration
}

type traceTransport struct {
	base        *http.Transport
	idleTimeout time.Duration
}

func (t *traceTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	parentCtx := req.Context()
	if t.idleTimeout <= 0 {
		cloned := req.Clone(parentCtx)
		if tid := diag.TraceFrom(parentCtx).ID; tid != "" {
			cloned.Header.Set("X-Workbench-Trace", tid)
		}
		return t.base.RoundTrip(cloned)
	}
	ctx, cancel := context.WithCancel(parentCtx)
	cloned := req.Clone(ctx)
	if tid := diag.TraceFrom(parentCtx).ID; tid != "" {
		cloned.Header.Set("X-Workbench-Trace", tid)
	}
	resp, err := t.base.RoundTrip(cloned)
	if err != nil {
		cancel()
		var ne net.Error
		if parentCtx.Err() == nil && errors.As(err, &ne) && ne.Timeout() && !errors.Is(err, context.DeadlineExceeded) {
			return nil, fmt.Errorf("%w: %w", err, context.DeadlineExceeded)
		}
		return nil, err
	}
	if resp == nil || resp.Body == nil {
		cancel()
		return resp, nil
	}
	resp.Body = &idleTimeoutBody{
		rc:        resp.Body,
		parentCtx: parentCtx,
		cancel:    cancel,
		timeout:   t.idleTimeout,
	}
	return resp, nil
}

func (t *traceTransport) CloseIdleConnections() { t.base.CloseIdleConnections() }

type idleTimeoutBody struct {
	rc        io.ReadCloser
	parentCtx context.Context
	cancel    context.CancelFunc
	timeout   time.Duration
	mu        sync.Mutex
	timer     *time.Timer
	closed    bool
	timedOut  atomic.Bool
}

func (b *idleTimeoutBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	if !b.closed && b.timeout > 0 {
		if b.timer == nil {
			b.timer = time.AfterFunc(b.timeout, func() {
				b.timedOut.Store(true)
				b.cancel()
			})
		} else {
			b.timer.Reset(b.timeout)
		}
	}
	b.mu.Unlock()

	n, err := b.rc.Read(p)

	b.mu.Lock()
	if b.timer != nil {
		b.timer.Stop()
	}
	b.mu.Unlock()

	if err != nil && !errors.Is(err, io.EOF) && b.timedOut.Load() && b.parentCtx.Err() == nil {
		return n, fmt.Errorf("http response body stalled for %s: %w: %w", b.timeout, os.ErrDeadlineExceeded, context.DeadlineExceeded)
	}
	return n, err
}

func (b *idleTimeoutBody) Close() error {
	b.mu.Lock()
	b.closed = true
	if b.timer != nil {
		b.timer.Stop()
	}
	b.mu.Unlock()
	err := b.rc.Close()
	b.cancel()
	return err
}

func posDur(v, def time.Duration) time.Duration {
	if v > 0 {
		return v
	}
	return def
}

func NewHTTP(policy HTTPPolicy, opts HTTPOptions) *http.Client {
	maxRedirects := 5
	if opts.MaxRedirects > 0 {
		maxRedirects = opts.MaxRedirects
	}
	dialTimeout := posDur(opts.ConnectTimeout, 5*time.Second)
	if policy == PolicyExternal {
		dialTimeout = posDur(opts.ExternalConnectTimeout, 10*time.Second)
	}
	reqTimeout := posDur(opts.RequestTimeout, 30*time.Second)
	tr := &http.Transport{
		DialContext:           (&net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     policy == PolicyExternal,
		MaxIdleConns:          64,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   dialTimeout,
		ResponseHeaderTimeout: reqTimeout,
		ExpectContinueTimeout: time.Second,
	}
	if policy != PolicyLoopback {
		tr.Proxy = http.ProxyFromEnvironment
	}
	return &http.Client{
		Transport: &traceTransport{base: tr, idleTimeout: reqTimeout},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > maxRedirects {
				return fmt.Errorf("stopped after %d redirects", maxRedirects)
			}
			for _, prev := range via {
				if !sameOrigin(prev.URL, req.URL) {
					req.Header.Del("Authorization")
					req.Header.Del("Proxy-Authorization")
					req.Header.Del("Cookie")
					break
				}
			}
			return nil
		},
	}
}

func sameOrigin(a, b *url.URL) bool {
	if a == nil || b == nil {
		return false
	}
	sa := strings.ToLower(a.Scheme)
	sb := strings.ToLower(b.Scheme)
	return sa == sb && strings.EqualFold(a.Hostname(), b.Hostname()) && effectivePort(a, sa) == effectivePort(b, sb)
}

func effectivePort(u *url.URL, scheme string) string {
	if p := u.Port(); p != "" {
		return p
	}
	if scheme == "https" {
		return "443"
	}
	if scheme == "http" {
		return "80"
	}
	return ""
}

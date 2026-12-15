package external

import (
	"comfy-workbench/internal/diag"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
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

type traceTransport struct{ base *http.Transport }

func (t *traceTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	cloned := req.Clone(req.Context())
	if tid := diag.TraceFrom(req.Context()).ID; tid != "" {
		cloned.Header.Set("X-Workbench-Trace", tid)
	}
	return t.base.RoundTrip(cloned)
}

func (t *traceTransport) CloseIdleConnections() { t.base.CloseIdleConnections() }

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
	tr := &http.Transport{
		DialContext:       (&net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2: policy == PolicyExternal, MaxIdleConns: 64, IdleConnTimeout: 60 * time.Second,
		TLSHandshakeTimeout: dialTimeout, ExpectContinueTimeout: time.Second,
	}
	if policy != PolicyLoopback {
		tr.Proxy = http.ProxyFromEnvironment
	}
	return &http.Client{
		Transport: &traceTransport{base: tr},
		Timeout:   posDur(opts.RequestTimeout, 30*time.Second),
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

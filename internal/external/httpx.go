package external

import (
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"

	"comfy-workbench/internal/diag"
)

type HTTPPolicy int

const (
	PolicyLoopback HTTPPolicy = iota
	PolicyExternal
)

type HTTPOptions struct {
	MaxRedirects           int
	RequestTimeout         time.Duration
	ConnectTimeout         time.Duration
	ExternalConnectTimeout time.Duration
}

type traceTransport struct {
	base *http.Transport
}

func (t *traceTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	cloned := req.Clone(req.Context())
	if tid := diag.TraceFrom(req.Context()).ID; tid != "" {
		cloned.Header.Set("X-Workbench-Trace", tid)
	}
	return t.base.RoundTrip(cloned)
}

func (t *traceTransport) CloseIdleConnections() {
	t.base.CloseIdleConnections()
}

func NewHTTP(policy HTTPPolicy, opts HTTPOptions) *http.Client {
	maxRedirects := 5
	reqTimeout := 30 * time.Second
	connTimeout := 5 * time.Second
	extConnTimeout := 10 * time.Second

	if opts.MaxRedirects > 0 {
		maxRedirects = opts.MaxRedirects
	}
	if opts.RequestTimeout > 0 {
		reqTimeout = opts.RequestTimeout
	}
	if opts.ConnectTimeout > 0 {
		connTimeout = opts.ConnectTimeout
	}
	if opts.ExternalConnectTimeout > 0 {
		extConnTimeout = opts.ExternalConnectTimeout
	}

	dialTimeout := connTimeout
	if policy == PolicyExternal {
		dialTimeout = extConnTimeout
	}

	tr := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   dialTimeout,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     policy == PolicyExternal,
		MaxIdleConns:          64,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   dialTimeout,
		ExpectContinueTimeout: 1 * time.Second,
	}
	if policy == PolicyLoopback {
		tr.Proxy = nil
	} else {
		tr.Proxy = http.ProxyFromEnvironment
	}

	return &http.Client{
		Transport: &traceTransport{base: tr},
		Timeout:   reqTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > maxRedirects {
				return fmt.Errorf("stopped after %d redirects", maxRedirects)
			}
			if len(via) > 0 {
				originHost := canonicalHost(via[0].URL.Host, via[0].URL.Scheme)
				nextHost := canonicalHost(req.URL.Host, req.URL.Scheme)
				if !strings.EqualFold(originHost, nextHost) {
					req.Header.Del("Authorization")
					req.Header.Del("Proxy-Authorization")
				}
			}
			return nil
		},
	}
}

func canonicalHost(hostport, scheme string) string {
	h := strings.ToLower(hostport)
	if !strings.Contains(h, ":") {
		switch strings.ToLower(scheme) {
		case "https":
			return h + ":443"
		case "http":
			return h + ":80"
		}
	}
	return h
}

package external_test

import (
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/adapter/comfyui"
	"comfy-workbench/internal/adapter/llm"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestStreamingHTTPWithoutWholeBodyCutoffAndIdleStalls(t *testing.T) {
	reqTimeout := 100 * time.Millisecond

	t.Run("active streaming beyond RequestTimeout succeeds", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			fl, ok := w.(http.Flusher)
			failIf(t, !ok, "expected http.Flusher")
			w.WriteHeader(http.StatusOK)
			fl.Flush()
			for range 6 {
				time.Sleep(45 * time.Millisecond)
				_, _ = w.Write([]byte("chunk-data-"))
				fl.Flush()
			}
		}))
		defer srv.Close()

		cli := external.NewHTTP(external.PolicyLoopback, external.HTTPOptions{RequestTimeout: reqTimeout})
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
		mustDo(t, err)
		resp, err := cli.Do(req)
		mustOKf(t, err, "streaming Do failed: %v", err)
		defer func() { _ = resp.Body.Close() }()
		body, err := io.ReadAll(resp.Body)
		mustOKf(t, err, "ReadAll streaming body failed: %v", err)
		failIf(t, string(body) != strings.Repeat("chunk-data-", 6), "unexpected streamed payload: %q", string(body))
	})

	t.Run("stalled response headers time out in RequestTimeout", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-time.After(350 * time.Millisecond):
				w.WriteHeader(http.StatusOK)
			case <-r.Context().Done():
			}
		}))
		defer srv.Close()

		cli := external.NewHTTP(external.PolicyLoopback, external.HTTPOptions{RequestTimeout: reqTimeout})
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
		start := time.Now()
		_, err := cli.Do(req)
		elapsed := time.Since(start)
		failIf(t, err == nil, "expected header stall timeout error")
		failIf(t, !errors.Is(err, context.DeadlineExceeded) || diag.CodeOf(err) != contract.ErrTimeout, "expected TIMEOUT / DeadlineExceeded, got code=%s err=%v", diag.CodeOf(err), err)
		failIf(t, elapsed > 300*time.Millisecond, "header timeout took too long: %s", elapsed)
	})

	t.Run("mid-stream idle stall times out in RequestTimeout", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fl, _ := w.(http.Flusher)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("head-"))
			fl.Flush()
			select {
			case <-time.After(400 * time.Millisecond):
				_, _ = w.Write([]byte("tail"))
			case <-r.Context().Done():
			}
		}))
		defer srv.Close()

		cli := external.NewHTTP(external.PolicyLoopback, external.HTTPOptions{RequestTimeout: reqTimeout})
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
		resp, err := cli.Do(req)
		mustOKf(t, err, "initial Do failed: %v", err)
		defer func() { _ = resp.Body.Close() }()
		start := time.Now()
		_, err = io.ReadAll(resp.Body)
		elapsed := time.Since(start)
		failIf(t, err == nil, "expected mid-stream body stall timeout")
		failIf(t, !errors.Is(err, context.DeadlineExceeded) || diag.CodeOf(err) != contract.ErrTimeout, "expected TIMEOUT / DeadlineExceeded on stalled read, got code=%s err=%v", diag.CodeOf(err), err)
		failIf(t, elapsed > 350*time.Millisecond, "stalled read took too long: %s", elapsed)
	})
}

func TestComfyUIWebSocketMidFrameDelayHistoryPollTimeoutAndNodeError(t *testing.T) {
	t.Run("mid-frame pause longer than pollInterval preserves WS framing", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("/history/", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
		})
		mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				return
			}
			h := sha1.New()
			_, _ = io.WriteString(h, r.Header.Get("Sec-WebSocket-Key")+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + base64.StdEncoding.EncodeToString(h.Sum(nil)) + "\r\n\r\n")
			_ = rw.Flush()
			go func() {
				defer func() { _ = conn.Close() }()
				p1 := []byte(`{"type":"executed","data":{"prompt_id":"p-split","node":"9","output":{"images":[{"filename":"split.png","subfolder":"","type":"output"}]}}}`)
				hdr1 := []byte{0x81, 126, byte(len(p1) >> 8), byte(len(p1))}
				_, _ = conn.Write(hdr1[:2])
				time.Sleep(85 * time.Millisecond)
				_, _ = conn.Write(hdr1[2:])
				_, _ = conn.Write(p1[:15])
				time.Sleep(60 * time.Millisecond)
				_, _ = conn.Write(p1[15:])

				p2 := []byte(`{"type":"executing","data":{"prompt_id":"p-split","node":null}}`)
				_, _ = conn.Write(append([]byte{0x81, byte(len(p2))}, p2...))
			}()
		})
		srv := httptest.NewServer(mux)
		defer srv.Close()

		client := comfyui.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second})
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		res, err := client.TrackExecutionWithOptions(ctx, srv.URL, "c1", "p-split", comfyui.TrackOptions{
			PollInterval:       25 * time.Millisecond,
			HistoryPollTimeout: 200 * time.Millisecond,
		}, nil)
		mustOKf(t, err, "TrackExecutionWithOptions failed on split WS frame: %v", err)
		failIf(t, res.UsedHistoryPoll, "expected pure WS completion without framing drop fallback")
		failIf(t, len(res.Outputs) != 1 || res.Outputs[0].Filename != "split.png", "unexpected outputs: %+v", res.Outputs)
	})

	t.Run("pollHistoryUntilDone bounds wait by ctx while applying HistoryPollTimeout per HTTP request", func(t *testing.T) {
		var calls atomic.Int32
		start := time.Now()
		mux := http.NewServeMux()
		mux.HandleFunc("/history/", func(w http.ResponseWriter, r *http.Request) {
			n := calls.Add(1)
			if n == 2 {
				select {
				case <-time.After(180 * time.Millisecond):
				case <-r.Context().Done():
					return
				}
			}
			w.Header().Set("Content-Type", "application/json")
			if time.Since(start) < 220*time.Millisecond {
				_, _ = w.Write([]byte(`{}`))
				return
			}
			_, _ = w.Write([]byte(`{"p-long":{"status":{"status_str":"success","completed":true},"outputs":{"12":{"images":[{"filename":"done.png","subfolder":"","type":"output"}]}}}}`))
		})
		srv := httptest.NewServer(mux)
		defer srv.Close()

		client := comfyui.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second})
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		res, err := client.TrackExecutionWithOptions(ctx, srv.URL, "c1", "p-long", comfyui.TrackOptions{
			SkipDial:           true,
			PollInterval:       25 * time.Millisecond,
			HistoryPollTimeout: 70 * time.Millisecond,
		}, nil)
		mustOKf(t, err, "pollHistoryUntilDone unexpectedly aborted before ctx deadline: %v", err)
		failIf(t, !res.UsedHistoryPoll || len(res.Outputs) != 1 || res.Outputs[0].Filename != "done.png", "unexpected poll result: %+v", res)
	})

	t.Run("wrapNodeExecutionError populates both ExtractNodeError and params.nodeError", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"prompt_id":"p-err","node_errors":{"7":{"class_type":"KSampler","errors":[{"type":"ValueError","message":"bad cfg","details":"must be > 0"}]}}}`))
		}))
		defer srv.Close()

		client := comfyui.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second})
		_, err := client.SubmitPrompt(context.Background(), srv.URL, "c1", map[string]any{"7": map[string]any{"class_type": "KSampler"}})
		failIf(t, err == nil, "expected node execution error")
		det, ok := comfyui.ExtractNodeError(err)
		failIf(t, !ok || det.NodeID != "7" || det.NodeType != "KSampler", "ExtractNodeError mismatch: %+v (ok=%v)", det, ok)

		proj := diag.Project(context.Background(), err)
		rawJSON, mErr := json.Marshal(proj.Params["nodeError"])
		mustOKf(t, mErr, "marshal params.nodeError: %v", mErr)
		var projectedDet contract.ComfyNodeErrorDetail
		mustDo(t, json.Unmarshal(rawJSON, &projectedDet))
		failIf(t, projectedDet.NodeID != det.NodeID || projectedDet.NodeType != det.NodeType || projectedDet.ExceptionMessage != det.ExceptionMessage, "params.nodeError %+v != ExtractNodeError %+v", projectedDet, det)
	})
}

func TestWorkerErrorMappingAndUntargetedLogTimerIsolation(t *testing.T) {
	pyPath := findTestPython(t)
	dir := t.TempDir()
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	mustOKf(t, err, "OpenStream: %v", err)
	defer func() { _ = stream.Close() }()

	workerScript := filepath.Join(dir, "err_worker.py")
	scriptBody := `
import json, sys, time

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "fail.code":
        ec = params["errorCode"]
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": "failed:" + ec, "data": {"errorCode": ec}}}) + "\n")
        sys.stdout.flush()
    elif method == "stall.with_untargeted_logs":
        for _ in range(10):
            time.sleep(0.03)
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "$/log", "params": {"traceId": "tr_bg", "level": "info", "name": "bg.tick", "fields": {}}}) + "\n")
            sys.stdout.flush()
`
	mustDo(t, os.WriteFile(workerScript, []byte(scriptBody), 0o600))
	wc, err := external.StartWorker(context.Background(), external.WorkerSpec{
		Name:       "errmock",
		Path:       pyPath,
		Args:       []string{"-u", workerScript},
		RpcTimeout: 130 * time.Millisecond,
	}, stream)
	mustOKf(t, err, "StartWorker: %v", err)
	defer func() { _ = wc.Close() }()

	ctx := context.Background()
	err = wc.Call(ctx, "fail.code", map[string]any{"errorCode": "GPU_UNAVAILABLE"}, nil, nil)
	failIf(t, diag.CodeOf(err) != contract.ErrGpuUnavailable, "expected GPU_UNAVAILABLE, got %v", err)

	for _, tc := range []struct {
		code      string
		retryable bool
	}{
		{"TOO_MANY_SESSIONS", false},
		{"ASSIGNMENT_UNCERTAIN", false},
		{"TRANSIENT_NETWORK", true},
	} {
		cErr := wc.Call(ctx, "fail.code", map[string]any{"errorCode": tc.code}, nil, nil)
		proj := diag.Project(ctx, cErr)
		failIf(t, proj.Code != contract.ErrUpstream, "expected UPSTREAM_ERROR for %s, got %s", tc.code, proj.Code)
		failIf(t, proj.Params["workerErrorCode"] != tc.code, "expected workerErrorCode=%s in params, got %+v", tc.code, proj.Params)
		failIf(t, proj.Retryable != tc.retryable, "expected retryable=%v for %s, got %v", tc.retryable, tc.code, proj.Retryable)
	}

	start := time.Now()
	stallErr := wc.Call(ctx, "stall.with_untargeted_logs", nil, nil, nil)
	elapsed := time.Since(start)
	failIf(t, diag.CodeOf(stallErr) != contract.ErrTimeout, "expected TIMEOUT despite untargeted $/log frames, got %v", stallErr)
	failIf(t, elapsed > 320*time.Millisecond, "untargeted $/log delayed RPC timeout: %s", elapsed)
}

type noDeadlinePipe struct {
	r *io.PipeReader
	w *io.PipeWriter
}

func (p *noDeadlinePipe) Read(b []byte) (int, error)       { return p.r.Read(b) }
func (p *noDeadlinePipe) Write(b []byte) (int, error)      { return p.w.Write(b) }
func (p *noDeadlinePipe) Close() error                     { _ = p.w.Close(); return p.r.Close() }
func (p *noDeadlinePipe) SetReadDeadline(time.Time) error  { return os.ErrNoDeadline }
func (p *noDeadlinePipe) SetWriteDeadline(time.Time) error { return os.ErrNoDeadline }

func TestStdioConnErrNoDeadlineFallbackColabStderrTailPipeLimitAndLLM(t *testing.T) {
	t.Run("stdioConn timer fallback handles os.ErrNoDeadline without stealing bytes", func(t *testing.T) {
		r1, w1 := io.Pipe()
		r2, w2 := io.Pipe()
		p1 := &noDeadlinePipe{r: r1, w: w2}
		conn := external.NewStdioConn(p1, p1, nil)
		defer func() {
			_ = conn.Close()
			_ = r2.Close()
			_ = w1.Close()
		}()

		_ = conn.SetReadDeadline(time.Now().Add(120 * time.Millisecond))
		go func() {
			time.Sleep(20 * time.Millisecond)
			_, _ = w1.Write([]byte("frame-1"))
		}()
		buf := make([]byte, 32)
		n, err := conn.Read(buf)
		failIf(t, err != nil || string(buf[:n]) != "frame-1", "read before deadline failed: %q (%v)", string(buf[:n]), err)

		_ = conn.SetReadDeadline(time.Time{})
		time.Sleep(140 * time.Millisecond)
		go func() { _, _ = w1.Write([]byte("frame-2")) }()
		n, err = conn.Read(buf)
		failIf(t, err != nil || string(buf[:n]) != "frame-2", "read after cleared deadline failed: %q (%v)", string(buf[:n]), err)

		_ = conn.SetReadDeadline(time.Now().Add(60 * time.Millisecond))
		_, err = conn.Read(buf)
		failIf(t, !errors.Is(err, os.ErrDeadlineExceeded), "expected os.ErrDeadlineExceeded, got %v", err)
	})

	t.Run("colab OpenTunnel tails proxy stderr to StderrTailLines and Client.UpdateOptions updates options", func(t *testing.T) {
		pyPath := findTestPython(t)
		kp, err := colab.GenerateEd25519KeyPair("test")
		mustOKf(t, err, "GenerateEd25519KeyPair: %v", err)

		script := `import sys
for i in range(1, 16):
    sys.stderr.write(f"proxy-err-line-{i}\n")
sys.stderr.flush()
sys.exit(1)
`
		_, tunErr := colab.OpenTunnel(context.Background(), colab.TunnelConfig{
			SessionName:     "sess-tail",
			RemoteAddr:      "127.0.0.1:8188",
			PrivateKeyPEM:   kp.PrivatePEM,
			ProxyPath:       pyPath,
			ProxyArgs:       []string{"-u", "-c", script},
			StartupTimeout:  2 * time.Second,
			StderrTailLines: 4,
		})
		failIf(t, tunErr == nil, "expected OpenTunnel failure")
		proj := diag.Project(context.Background(), tunErr)
		stderrStr, _ := proj.Params["stderr"].(string)
		lines := strings.Split(strings.TrimSpace(stderrStr), "\n")
		failIf(t, len(lines) != 4 || lines[0] != "proxy-err-line-12" || lines[3] != "proxy-err-line-15", "expected last 4 stderr lines, got %q", stderrStr)

		cc := colab.New(colab.Options{PythonPath: pyPath, RPCTimeout: 5 * time.Second, StderrLimit: 1024}, nil)
		defer func() { _ = cc.Close() }()
		cc.UpdateOptions(colab.Options{PythonPath: pyPath, RPCTimeout: 45 * time.Second, StderrLimit: 4096})
		failIf(t, cc.Options().RPCTimeout != 45*time.Second || cc.Options().StderrLimit != 4096, "UpdateOptions did not persist: %+v", cc.Options())
	})

	t.Run("deep dataDir exceeding sockaddr_un limit uses deterministic short unix socket", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("unix domain socket length test applies to non-windows")
		}
		deepDir := filepath.Join(t.TempDir(), strings.Repeat("deep_segment_", 10), "wb_data")
		failIf(t, len(filepath.Join(deepDir, ".workbench.sock")) <= 120, "expected deep path > 120 chars")

		ln, sockPath, err := external.ListenPipe(deepDir)
		mustOKf(t, err, "ListenPipe on deep dataDir failed: %v", err)
		failIf(t, len(sockPath) > 96, "expected short derived socket path <= 96 bytes, got %d (%s)", len(sockPath), sockPath)

		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				c, aErr := ln.Accept()
				if aErr != nil {
					return
				}
				_, _ = c.Write([]byte("deep-ok"))
				_ = c.Close()
			}
		}()
		if _, _, dupErr := external.ListenPipe(deepDir); diag.CodeOf(dupErr) != contract.ErrDataDirLocked {
			_ = ln.Close()
			<-done
			t.Fatalf("expected DATA_DIR_LOCKED on duplicate deep ListenPipe, got %v", dupErr)
		}
		conn, dErr := external.DialPipe(context.Background(), deepDir)
		mustOKf(t, dErr, "DialPipe on deep dataDir failed: %v", dErr)
		got, _ := io.ReadAll(conn)
		_ = conn.Close()
		failIf(t, string(got) != "deep-ok", "unexpected deep pipe payload: %q", string(got))
		_ = ln.Close()
		<-done
		_, statErr := os.Lstat(sockPath)
		failIf(t, !os.IsNotExist(statErr), "expected derived socket removed on Close, statErr=%v", statErr)
	})

	t.Run("llm SceneToTags normalizes tags via ParsePromptTokens and CanonicalKeywordSpace", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"model":"m","choices":[{"message":{"role":"assistant","content":"{\"triggers\":[],\"style\":[\"(Watercolor:1.2), 16:9\"],\"character\":[\"1girl\"],\"wardrobe\":[],\"pose\":[],\"environment\":[],\"lighting\":[\"Rim_Light\"],\"composition\":[],\"negative\":[]}"}}]}`))
		}))
		defer srv.Close()

		cli := llm.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second})
		groups, err := cli.SceneToTags(context.Background(), srv.URL, "", "m", "test scene", []string{"(Cowboy_Shot:1.1)"})
		mustOKf(t, err, "SceneToTags: %v", err)
		failIf(t, !slices.Equal(groups.Style, []string{"watercolor", "16:9"}) || !slices.Equal(groups.Lighting, []string{"rim light"}), "unexpected normalized groups: %+v", groups)
	})
}

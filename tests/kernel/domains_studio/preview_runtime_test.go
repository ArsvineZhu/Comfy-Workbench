package domains_studio_test

import (
	"bufio"
	"bytes"
	"comfy-workbench/internal/adapter/comfyui"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/generation"
	"comfy-workbench/internal/external"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type spyGenerationAssets struct {
	mu           sync.Mutex
	ingestedKind []string
}

func (s *spyGenerationAssets) IngestAsset(_ context.Context, data []byte, filename, originKind string) (string, error) {
	s.mu.Lock()
	s.ingestedKind = append(s.ingestedKind, originKind+":"+filename+":"+fmt.Sprintf("%d", len(data)))
	s.mu.Unlock()
	return "", nil
}

func (s *spyGenerationAssets) ReadAsset(_ context.Context, _ string) ([]byte, error) {
	return minimalPNG, nil
}

func TestEphemeralPreviewStoreEvictionPreSubmitWSAndZeroAssetPollution(t *testing.T) {
	env := newStudioEnv(t, filepath.Join("..", "..", "..", "workflows"), nil)
	ctx := context.Background()

	var wsConnectedBeforeSubmit atomic.Bool
	var wsMu sync.Mutex
	wsConns := map[string]net.Conn{}
	holdFinish := make(chan struct{})
	previewSeen := make(chan string, 4)

	mux := http.NewServeMux()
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
		go func(br *bufio.Reader) {
			for {
				if _, rErr := br.ReadByte(); rErr != nil {
					return
				}
			}
		}(bufio.NewReader(conn))
		wsMu.Lock()
		wsConns[r.URL.Query().Get("clientId")] = conn
		wsMu.Unlock()
	})
	mux.HandleFunc("/prompt", func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		clientID := ""
		if idx := strings.Index(string(rawBody), `"client_id":"`); idx >= 0 {
			rest := string(rawBody)[idx+len(`"client_id":"`):]
			if end := strings.IndexByte(rest, '"'); end >= 0 {
				clientID = rest[:end]
			}
		}
		wsMu.Lock()
		conn := wsConns[clientID]
		wsMu.Unlock()
		if conn != nil {
			wsConnectedBeforeSubmit.Store(true)
			writeWSServerFrame(conn, 0x01, []byte(`{"type":"executing","data":{"prompt_id":"fast_p1","node":"29"}}`))
			writeWSServerFrame(conn, 0x01, []byte(`{"type":"progress","data":{"prompt_id":"fast_p1","node":"29","value":1,"max":4}}`))
			hdr := make([]byte, 8)
			binary.BigEndian.PutUint32(hdr[0:4], 1)
			binary.BigEndian.PutUint32(hdr[4:8], 2)
			writeWSServerFrame(conn, 0x02, append(hdr, minimalPNG...))
		}
		go func(c net.Conn) {
			<-holdFinish
			writeWSServerFrame(c, 0x01, []byte(`{"type":"executed","data":{"prompt_id":"fast_p1","node":"25","output":{"images":[{"filename":"fast_out.png","subfolder":"","type":"output"}]}}}`))
			writeWSServerFrame(c, 0x01, []byte(`{"type":"executing","data":{"prompt_id":"fast_p1","node":null}}`))
		}(conn)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"prompt_id":"fast_p1","number":1,"node_errors":{}}`))
	})
	mux.HandleFunc("/view", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(minimalPNG)
	})
	mux.HandleFunc("/history/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	})
	srv := httptest.NewServer(mux)
	defer func() {
		wsMu.Lock()
		for _, c := range wsConns {
			_ = c.Close()
		}
		wsMu.Unlock()
		srv.Close()
	}()

	spyAssets := &spyGenerationAssets{}
	targets := &dynamicTargetResolver{}
	targets.Set(contract.ComputeTarget{
		ID:      "local-fast",
		Kind:    "local",
		Name:    "Fast Sim",
		BaseURL: srv.URL,
		Online:  true,
	})
	genSvc, err := generation.New(generation.Options{
		DB:       env.db,
		Blobs:    env.blobs,
		Work:     env.eng,
		Config:   env.cfg,
		Comfy:    comfyui.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second}),
		Compiler: env.wfSvc,
		Targets:  targets,
		Assets:   spyAssets,
	})
	mustOK(t, err, err)
	genSvc.RegisterOps(env.cat)

	for i := range 20 {
		tok := genSvc.StorePreview(fmt.Sprintf("evict_%02d", i), 1, "image/png", minimalPNG)
		failIf(t, tok == "", "expected non-empty preview token for slot %d", i)
	}
	if _, evictErr := genSvc.ReadPreviewStream(ctx, contract.MediaPreview, "preview-evict_00-1"); evictErr == nil {
		t.Fatal("expected oldest ephemeral preview entry beyond max 16 capacity to be evicted")
	}
	latestStream, err := genSvc.ReadPreviewStream(ctx, contract.MediaPreview, "preview-evict_19-1")
	mustOKf(t, err, "expected newest ephemeral preview entry to remain readable: %v", err)
	_ = latestStream.Reader.Close()

	subCtx, cancelSub := context.WithCancel(ctx)
	defer cancelSub()
	subEvents, err := env.eng.Subscribe(subCtx, 0)
	mustOK(t, err, err)
	go func() {
		for ev := range subEvents {
			if ju, ok := ev.Event.(contract.EventJobUpdated); ok && ju.Job.Progress != nil && strings.HasPrefix(ju.Job.Progress.PreviewSHA, "preview:") {
				select {
				case previewSeen <- ju.Job.Progress.PreviewSHA:
				default:
				}
			}
		}
	}()

	submitted, err := genSvc.SubmitRun(ctx, "owner", contract.RunSubmitRequest{
		WorkflowName: "NoobAI-VPred-V1",
		Positive:     "1girl, live ephemeral preview",
		Overrides:    map[string]any{"enable_upscale": false, "face_enabled": false},
	})
	mustOK(t, err, err)

	var livePreviewRef string
	select {
	case livePreviewRef = <-previewSeen:
	case <-time.After(4 * time.Second):
		close(holdFinish)
		t.Fatal("timed out waiting for EventGenerationProgress with ephemeral preview token")
	}
	failIf(t, !wsConnectedBeforeSubmit.Load(), "expected /ws session to be pre-opened before POST /prompt")

	token := strings.TrimPrefix(livePreviewRef, "preview:")
	rc, mimeType, err := env.cat.ReadMedia(ctx, auth.OwnerCaller(), "ui", contract.MediaPreview, token)
	mustOKf(t, err, "ReadMedia(MediaPreview, %q) failed while run active: %v", token, err)
	body, err := io.ReadAll(rc)
	_ = rc.Close()
	failIf(t, err != nil || mimeType != "image/png" || !bytes.Equal(body, minimalPNG), "unexpected ephemeral preview mime=%q len=%d err=%v", mimeType, len(body), err)

	close(holdFinish)
	done := waitRunTerminal(t, genSvc, submitted.SubmissionID)
	failIf(t, done.State != "succeeded", "expected succeeded run, got %+v", done)

	if _, _, afterErr := env.cat.ReadMedia(ctx, auth.OwnerCaller(), "ui", contract.MediaPreview, token); afterErr == nil {
		t.Fatalf("expected ephemeral preview %q to be evicted upon run completion", token)
	}

	spyAssets.mu.Lock()
	kinds := append([]string(nil), spyAssets.ingestedKind...)
	spyAssets.mu.Unlock()
	for _, entry := range kinds {
		if strings.HasPrefix(entry, "preview:") {
			t.Fatalf("expected zero preview assets ingested into permanent asset vault, got %v", kinds)
		}
	}
}

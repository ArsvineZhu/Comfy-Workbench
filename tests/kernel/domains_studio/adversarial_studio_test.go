package domains_studio_test

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"comfy-workbench/internal/adapter/comfyui"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/domain/generation"
	"comfy-workbench/internal/domain/workflows"
	"comfy-workbench/internal/external"
)

func TestLiteGraphSubgraphMutualCycleGuard(t *testing.T) {
	baseEnv := newStudioEnv(t, t.TempDir(), nil)
	wfDir := t.TempDir()
	cyclicLiteGraph := `{
	  "id": "cyclic-wf",
	  "nodes": [
	    {"id": 1, "type": "sub-a", "inputs": [], "outputs": [], "widgets_values": []}
	  ],
	  "links": [],
	  "definitions": {
	    "subgraphs": [
	      {
	        "id": "sub-a",
	        "nodes": [{"id": 10, "type": "sub-b", "inputs": [], "outputs": [], "widgets_values": []}],
	        "links": []
	      },
	      {
	        "id": "sub-b",
	        "nodes": [{"id": 20, "type": "sub-a", "inputs": [], "outputs": [], "widgets_values": []}],
	        "links": []
	      }
	    ]
	  }
	}`
	if err := os.WriteFile(filepath.Join(wfDir, "CyclicTest.json"), []byte(cyclicLiteGraph), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := workflows.New(workflows.Options{
		DB:           baseEnv.db,
		Work:         baseEnv.eng,
		Config:       baseEnv.cfg,
		WorkflowsDir: wfDir,
	})
	if diag.CodeOf(err) != contract.ErrValidation {
		t.Fatalf("expected cyclic subgraph definition to be rejected with VALIDATION_ERROR, got %v", err)
	}
}

func TestGenerationMidRunCrashPreservesPartialOutputsAndBatchFailureIsolation(t *testing.T) {
	var (
		mu         sync.Mutex
		seq        int
		crashNext  bool
		failFirst  bool
		wsConns    = map[string]net.Conn{}
		outputData = map[string][]byte{}
		historyMap = map[string]map[string]any{}
		crashed    atomic.Bool
	)

	mux := http.NewServeMux()
	mux.HandleFunc("/object_info", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/interrupt", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/view", func(w http.ResponseWriter, r *http.Request) {
		if crashed.Load() {
			http.Error(w, "upstream crashed", http.StatusBadGateway)
			return
		}
		mu.Lock()
		b, ok := outputData[r.URL.Query().Get("filename")]
		mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(b)
	})
	mux.HandleFunc("/history/", func(w http.ResponseWriter, r *http.Request) {
		if crashed.Load() {
			http.Error(w, "upstream crashed", http.StatusBadGateway)
			return
		}
		pid := strings.TrimPrefix(r.URL.Path, "/history/")
		mu.Lock()
		resp := map[string]any{}
		if h, ok := historyMap[pid]; ok {
			resp[pid] = h
		}
		raw, _ := json.Marshal(resp)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(raw)
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			return
		}
		h := sha1.New()
		_, _ = h.Write([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + base64.StdEncoding.EncodeToString(h.Sum(nil)) + "\r\n\r\n")
		_ = rw.Flush()
		mu.Lock()
		wsConns[r.URL.Query().Get("clientId")] = conn
		mu.Unlock()
	})
	mux.HandleFunc("/prompt", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ClientID string `json:"client_id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		seq++
		curSeq := seq
		pid := fmt.Sprintf("p_%d", curSeq)
		doCrash := crashNext
		crashNext = false
		doFail := failFirst
		failFirst = false
		mu.Unlock()

		go func(promptID, clientID string, crashMidRun, failNode bool) {
			var conn net.Conn
			for range 40 {
				mu.Lock()
				conn = wsConns[clientID]
				mu.Unlock()
				if conn != nil {
					go func(br *bufio.Reader) {
						for {
							if _, rErr := br.ReadByte(); rErr != nil {
								return
							}
						}
					}(bufio.NewReader(conn))
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			stage1Name := promptID + "_stage1.png"
			stage1Bytes := append(append([]byte{}, minimalPNG...), []byte(stage1Name)...)
			if crashMidRun {
				mu.Lock()
				outputData[stage1Name] = stage1Bytes
				mu.Unlock()
				writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"executed","data":{"prompt_id":%q,"node":"25","output":{"images":[{"filename":%q,"subfolder":"","type":"output"}]}}}`, promptID, stage1Name)))
				time.Sleep(50 * time.Millisecond)
				crashed.Store(true)
				if conn != nil {
					_ = conn.Close()
				}
				return
			}
			if failNode {
				errData := map[string]any{"prompt_id": promptID, "node_id": "29", "node_type": "KSampler", "exception_type": "RuntimeError", "exception_message": "NaN tensor"}
				mu.Lock()
				historyMap[promptID] = map[string]any{"status": map[string]any{"status_str": "error", "completed": false, "messages": []any{[]any{"execution_error", errData}}}, "outputs": map[string]any{}}
				mu.Unlock()
				raw, _ := json.Marshal(map[string]any{"type": "execution_error", "data": errData})
				writeWSServerFrame(conn, 0x01, raw)
				return
			}
			mu.Lock()
			outputData[stage1Name] = stage1Bytes
			historyMap[promptID] = map[string]any{
				"status":  map[string]any{"status_str": "success", "completed": true},
				"outputs": map[string]any{"25": map[string]any{"images": []any{map[string]any{"filename": stage1Name, "subfolder": "", "type": "output"}}}},
			}
			mu.Unlock()
			writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"executed","data":{"prompt_id":%q,"node":"25","output":{"images":[{"filename":%q,"subfolder":"","type":"output"}]}}}`, promptID, stage1Name)))
			writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"executing","data":{"prompt_id":%q,"node":null}}`, promptID)))
		}(pid, body.ClientID, doCrash, doFail)

		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"prompt_id":%q,"number":%d,"node_errors":{}}`, pid, curSeq)
	})

	srv := httptest.NewServer(mux)
	defer func() {
		mu.Lock()
		for _, c := range wsConns {
			_ = c.Close()
		}
		mu.Unlock()
		srv.Close()
	}()

	env := newStudioEnv(t, filepath.Join("..", "..", "..", "workflows"), nil)
	ctx := context.Background()
	_, _ = env.cfg.Set(ctx, true, "generation.historyPollInterval", 30*time.Millisecond)
	_, _ = env.cfg.Set(ctx, true, "generation.historyPollTimeout", 150*time.Millisecond)

	targets := &dynamicTargetResolver{}
	targets.Set(contract.ComputeTarget{ID: "local", Kind: "local", Name: "Local", BaseURL: srv.URL, Online: true})
	genSvc, err := generation.New(generation.Options{
		DB: env.db, Blobs: env.blobs, Work: env.eng, Config: env.cfg,
		Comfy: comfyui.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second}), Compiler: env.wfSvc, Targets: targets,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Mid-run crash after stage-1 node output: history poll times out cleanly AND preserves stage-1 partial output!
	mu.Lock()
	crashNext = true
	mu.Unlock()
	crashRun, err := genSvc.SubmitRun(ctx, "owner", contract.RunSubmitRequest{
		WorkflowName: "NoobAI-VPred-V1", Positive: "partial save test",
	})
	if err != nil {
		t.Fatal(err)
	}
	failedView := waitRunTerminal(t, genSvc, crashRun.SubmissionID)
	if failedView.State != "failed" {
		t.Fatalf("expected mid-run crash to fail after HistoryPollTimeout, got %+v", failedView)
	}
	if len(failedView.Outputs) != 1 || failedView.Outputs[0].AssetSHA256 == "" {
		t.Fatalf("expected partial stage-1 output preserved on failed run, got %+v", failedView.Outputs)
	}

	// 2. Batch failure isolation: item 0 fails with node execution_error, item 1 still runs and succeeds!
	crashed.Store(false)
	mu.Lock()
	failFirst = true
	mu.Unlock()
	batchView, err := genSvc.SubmitBatch(ctx, env.ownerAccess(t), contract.BatchSubmitRequest{
		Kind:         "single",
		WorkflowName: "NoobAI-VPred-V1",
		Positive:     "isolation sweep",
		Seeds:        []int64{701, 702},
	})
	if err != nil || len(batchView.Items) != 2 {
		t.Fatalf("SubmitBatch: %+v (%v)", batchView, err)
	}
	isTermItem := func(st string) bool {
		return st == "succeeded" || st == "failed" || st == "cancelled"
	}
	for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		bv, _ := genSvc.GetBatch(ctx, batchView.ID)
		if len(bv.Items) == 2 && isTermItem(bv.Items[0].Status) && isTermItem(bv.Items[1].Status) {
			batchView = bv
			break
		}
	}
	if batchView.Items[0].Status != "failed" || batchView.Items[1].Status != "succeeded" {
		t.Fatalf("expected batch failure isolation (item[0]=failed, item[1]=succeeded), got %+v", batchView.Items)
	}
}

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
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var minimalPNG = []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82}

type dynamicTargetResolver struct {
	mu     sync.Mutex
	target contract.ComputeTarget
}

func (r *dynamicTargetResolver) Set(t contract.ComputeTarget) {
	r.mu.Lock()
	r.target = t
	r.mu.Unlock()
}

func (r *dynamicTargetResolver) ActiveTarget(context.Context) (contract.ComputeTarget, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.target, nil
}

type upstreamComfyMock struct {
	srv         *httptest.Server
	mu          sync.Mutex
	mode        string
	seq         int
	uploads     map[string][]byte
	outputs     map[string][]byte
	history     map[string]map[string]any
	wsClients   map[string]net.Conn
	interrupted atomic.Int32
}

func startUpstreamComfyThroughPythonSim(t *testing.T) (*upstreamComfyMock, string) {
	t.Helper()
	m := &upstreamComfyMock{mode: "normal", uploads: map[string][]byte{}, outputs: map[string][]byte{}, history: map[string]map[string]any{}, wsClients: map[string]net.Conn{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/system_stats", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"system":{"os":"linux","ram_total":68719476736,"ram_free":34359738368},"devices":[{"name":"RTX 4090","type":"cuda","index":0,"vram_total":25769803776,"vram_free":21474836480}]}`))
	})
	mux.HandleFunc("/object_info", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/upload/image", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseMultipartForm(1 << 20)
		f, hdr, err := r.FormFile("image")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		defer func() { _ = f.Close() }()
		raw, _ := io.ReadAll(f)
		m.mu.Lock()
		m.uploads[hdr.Filename] = raw
		m.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"name":%q,"subfolder":"","type":"input"}`, hdr.Filename)
	})
	mux.HandleFunc("/interrupt", func(w http.ResponseWriter, _ *http.Request) {
		m.interrupted.Add(1)
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/history/", func(w http.ResponseWriter, r *http.Request) {
		pid := strings.TrimPrefix(r.URL.Path, "/history/")
		m.mu.Lock()
		payload := map[string]any{}
		if entry, ok := m.history[pid]; ok {
			payload[pid] = entry
		}
		raw, _ := json.Marshal(payload)
		m.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(raw)
	})
	mux.HandleFunc("/view", func(w http.ResponseWriter, r *http.Request) {
		m.mu.Lock()
		data, ok := m.outputs[r.URL.Query().Get("filename")]
		m.mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(data)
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
		m.mu.Lock()
		m.wsClients[r.URL.Query().Get("clientId")] = conn
		m.mu.Unlock()
	})
	mux.HandleFunc("/prompt", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ClientID string         `json:"client_id"`
			Prompt   map[string]any `json:"prompt"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		m.mu.Lock()
		m.seq++
		pid := fmt.Sprintf("prompt_%d", m.seq)
		mode := m.mode
		seq := m.seq
		m.mu.Unlock()
		go m.simulateExecution(pid, body.ClientID, mode)
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"prompt_id":%q,"number":%d,"node_errors":{}}`, pid, seq)
	})
	m.srv = httptest.NewServer(mux)
	t.Cleanup(func() {
		m.mu.Lock()
		for _, c := range m.wsClients {
			_ = c.Close()
		}
		m.mu.Unlock()
		m.srv.Close()
	})
	_, upstreamPort, _ := net.SplitHostPort(strings.TrimPrefix(m.srv.URL, "http://"))
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	mustOK(t, err, err)
	proxyPort := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	cmd := exec.Command("python3", filepath.Join("..", "..", "sim", "fake_local_comfy.py"), "--listen", "127.0.0.1", "--port", strconv.Itoa(proxyPort))
	cmd.Env = append(os.Environ(), "E2E_MOCK_COMFY_PORT="+upstreamPort)
	var simStderr bytes.Buffer
	cmd.Stderr = &simStderr
	mustDoFmt(t, cmd.Start(), "start fake_local_comfy.py: %v")
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	proxyURL := fmt.Sprintf("http://127.0.0.1:%d", proxyPort)
	client := comfyui.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second})
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(30 * time.Millisecond) {
		if stats, sErr := client.SystemStats(context.Background(), proxyURL); sErr == nil && len(stats.Devices) == 1 {
			return m, proxyURL
		}
	}
	t.Fatalf("fake_local_comfy.py not ready on %s: %s", proxyURL, simStderr.String())
	return nil, ""
}

func writeWSServerFrame(conn net.Conn, opcode byte, payload []byte) {
	if conn == nil {
		return
	}
	hdr := []byte{0x80 | opcode, byte(len(payload))}
	if len(payload) >= 126 {
		hdr = []byte{0x80 | opcode, 126, byte(len(payload) >> 8), byte(len(payload))}
	}
	_, _ = conn.Write(append(hdr, payload...))
}

func (m *upstreamComfyMock) waitWSConn(clientID string) net.Conn {
	for i := 0; i < 40; i++ {
		m.mu.Lock()
		c := m.wsClients[clientID]
		m.mu.Unlock()
		if c != nil {
			go func(br *bufio.Reader) {
				for {
					if _, err := br.ReadByte(); err != nil {
						return
					}
				}
			}(bufio.NewReader(c))
			return c
		}
		time.Sleep(10 * time.Millisecond)
	}
	return nil
}

func (m *upstreamComfyMock) simulateExecution(promptID, clientID, mode string) {
	conn := m.waitWSConn(clientID)
	outName := promptID + "_out.png"
	outBytes := append(append([]byte{}, minimalPNG...), []byte(promptID)...)
	switch mode {
	case "node_error":
		time.Sleep(25 * time.Millisecond)
		errData := map[string]any{"prompt_id": promptID, "node_id": "29", "node_type": "KSampler", "exception_type": "RuntimeError", "exception_message": "CUDA out of memory", "traceback": []string{"File sampler.py, line 42"}}
		raw, _ := json.Marshal(map[string]any{"type": "execution_error", "data": errData})
		m.mu.Lock()
		m.history[promptID] = map[string]any{"status": map[string]any{"status_str": "error", "completed": false, "messages": []any{[]any{"execution_error", errData}}}, "outputs": map[string]any{}}
		m.mu.Unlock()
		writeWSServerFrame(conn, 0x01, raw)
	case "drop_ws":
		writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"progress","data":{"prompt_id":%q,"node":"29","value":1,"max":3}}`, promptID)))
		time.Sleep(20 * time.Millisecond)
		if conn != nil {
			_ = conn.Close()
		}
		time.Sleep(60 * time.Millisecond)
		m.mu.Lock()
		m.outputs[outName] = outBytes
		m.history[promptID] = map[string]any{"status": map[string]any{"status_str": "success", "completed": true, "messages": []any{[]any{"execution_success", map[string]any{"prompt_id": promptID}}}}, "outputs": map[string]any{"25": map[string]any{"images": []any{map[string]any{"filename": outName, "subfolder": "", "type": "output"}}}}}
		m.mu.Unlock()
	case "slow_cancel":
		writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"executing","data":{"prompt_id":%q,"node":"29"}}`, promptID)))
		for i := 0; i < 100 && m.interrupted.Load() == 0; i++ {
			time.Sleep(25 * time.Millisecond)
		}
	default:
		writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"executing","data":{"prompt_id":%q,"node":"29"}}`, promptID)))
		writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"progress","data":{"prompt_id":%q,"node":"29","value":2,"max":4}}`, promptID)))
		previewHdr := make([]byte, 8)
		binary.BigEndian.PutUint32(previewHdr[0:4], 1)
		binary.BigEndian.PutUint32(previewHdr[4:8], 2)
		writeWSServerFrame(conn, 0x02, append(previewHdr, minimalPNG...))
		m.mu.Lock()
		m.outputs[outName] = outBytes
		m.history[promptID] = map[string]any{"status": map[string]any{"status_str": "success", "completed": true}, "outputs": map[string]any{"25": map[string]any{"images": []any{map[string]any{"filename": outName, "subfolder": "", "type": "output"}}}}}
		m.mu.Unlock()
		writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"executed","data":{"prompt_id":%q,"node":"25","output":{"images":[{"filename":%q,"subfolder":"","type":"output"}]}}}`, promptID, outName)))
		writeWSServerFrame(conn, 0x01, []byte(fmt.Sprintf(`{"type":"executing","data":{"prompt_id":%q,"node":null}}`, promptID)))
	}
}

func waitRunTerminal(t *testing.T, svc *generation.Service, subID string) contract.RunView {
	t.Helper()
	for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		if rv, err := svc.GetRun(context.Background(), subID); err == nil && (rv.State == "succeeded" || rv.State == "failed" || rv.State == "cancelled") {
			return rv
		}
	}
	t.Fatalf("timed out waiting for run %s terminal state", subID)
	return contract.RunView{}
}

func TestGenerationFourPhaseLifecycleWSDropBatchesCancelAndSlots(t *testing.T) {
	mockComfy, proxyURL := startUpstreamComfyThroughPythonSim(t)
	env := newStudioEnv(t, filepath.Join("..", "..", "..", "workflows"), nil)
	ctx := context.Background()
	_, _ = env.cfg.Set(ctx, true, "generation.historyPollInterval", 40*time.Millisecond)
	targets := &dynamicTargetResolver{}
	targets.Set(contract.ComputeTarget{ID: "local-1", Kind: "local", Name: "Local Sim", BaseURL: proxyURL, Online: true})
	genSvc, err := generation.New(generation.Options{DB: env.db, Blobs: env.blobs, Work: env.eng, Config: env.cfg, Comfy: comfyui.New(external.HTTPOptions{ConnectTimeout: 2 * time.Second}), Compiler: env.wfSvc, Targets: targets})
	mustOK(t, err, err)
	genSvc.RegisterOps(env.cat)
	inSHA, _, err := env.blobs.Put(bytes.NewReader(minimalPNG))
	mustOK(t, err, err)
	subRaw, err := env.cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "runs.submit", json.RawMessage(fmt.Sprintf(`{"workflowName":"CunnyLite-EX-V1","positive":"1girl, beach","negative":"lowres","overrides":{"enable_img2img":true,"enable_upscale":false,"face_enabled":false},"inputAssets":{"scene":%q}}`, inSHA)))
	mustOKf(t, err, "runs.submit: %v", err)
	var submitted contract.RunView
	_ = json.Unmarshal(subRaw, &submitted)
	doneRun := waitRunTerminal(t, genSvc, submitted.SubmissionID)
	failIf(t, doneRun.State != "succeeded" || len(doneRun.Outputs) != 1 || doneRun.Outputs[0].AssetSHA256 == "", "expected succeeded 4-phase run with 1 output, got %+v", doneRun)
	failIf(t, doneRun.Params["overrides"] == nil || doneRun.Params["inputAssets"] == nil, "expected persisted overrides and inputAssets in RunView.Params, got %+v", doneRun.Params)
	if inputs, iErr := genSvc.GetRunInputs(ctx, submitted.SubmissionID); iErr != nil || len(inputs) == 0 || inputs[0].UploadedName == "" {
		t.Fatalf("expected uploaded run_inputs snapshot, got %+v (%v)", inputs, iErr)
	}
	rc, err := env.blobs.Open(doneRun.Outputs[0].AssetSHA256)
	mustOKf(t, err, "harvested blob missing: %v", err)
	_ = rc.Close()
	mockComfy.mu.Lock()
	mockComfy.mode = "drop_ws"
	mockComfy.mu.Unlock()
	dropRun, err := genSvc.SubmitRun(ctx, "owner", contract.RunSubmitRequest{WorkflowName: "NoobAI-VPred-V1", Positive: "ws drop recovery", Overrides: map[string]any{"enable_upscale": false, "face_enabled": false}})
	mustOK(t, err, err)
	if recovered := waitRunTerminal(t, genSvc, dropRun.SubmissionID); recovered.State != "succeeded" || len(recovered.Outputs) != 1 {
		t.Fatalf("expected mid-run WS drop recovery via /history polling, got %+v", recovered)
	}
	targets.Set(contract.ComputeTarget{ID: "colab-1", Kind: "colab", Name: "Colab A100", BaseURL: proxyURL, Online: true})
	mockComfy.mu.Lock()
	mockComfy.mode = "node_error"
	mockComfy.mu.Unlock()
	errRun, err := genSvc.SubmitRun(ctx, "owner", contract.RunSubmitRequest{WorkflowName: "NoobAI-VPred-V1", Positive: "oom test"})
	mustOK(t, err, err)
	failedRun := waitRunTerminal(t, genSvc, errRun.SubmissionID)
	if failedRun.State != "failed" || failedRun.InstanceKind != "colab" || failedRun.Error == nil || failedRun.NodeError == nil || failedRun.NodeError.NodeID != "29" {
		t.Fatalf("expected failed colab run with hydrated Error and NodeError, got %+v", failedRun)
	}
	listedRuns, err := genSvc.ListRuns(ctx, 20)
	mustOK(t, err, err)
	var sawHydratedFailed bool
	for _, lr := range listedRuns {
		if lr.SubmissionID == errRun.SubmissionID {
			sawHydratedFailed = lr.Error != nil && lr.NodeError != nil && lr.NodeError.NodeID == "29"
		}
	}
	failIfMsg(t, !sawHydratedFailed, "expected ListRuns to hydrate RunView.Error and RunView.NodeError")
	jobsList, _ := env.eng.List(ctx, nil, 20)
	sawRemoteJob := false
	for _, jv := range jobsList {
		sawRemoteJob = sawRemoteJob || jv.Kind == contract.JobGenerationRunRemote
	}
	failIfMsg(t, !sawRemoteJob, "expected colab target to schedule JobGenerationRunRemote on DomainRemoteSession")
	targets.Set(contract.ComputeTarget{ID: "local-1", Kind: "local", Name: "Local Sim", BaseURL: proxyURL, Online: true})
	mockComfy.mu.Lock()
	mockComfy.mode = "normal"
	mockComfy.mu.Unlock()
	savedCol, err := env.wfSvc.SaveCollection(ctx, contract.PromptCollection{
		ID: "col-batch", Title: "Batch Pack", WorkflowName: "CunnyLite-EX-V1",
		WorkflowDefault: contract.SceneWorkflowState{Overrides: map[string]any{"enable_upscale": false, "face_enabled": false}},
		Scenes:          []contract.PromptScene{{ID: "s-1", Title: "One", Sections: []contract.TagSection{{ID: "m1", Title: "Main", Tokens: []contract.TagToken{{ID: "t1", Raw: "1girl", Enabled: true}}}}}, {ID: "s-2", Title: "Two", Sections: []contract.TagSection{{ID: "m2", Title: "Main", Tokens: []contract.TagToken{{ID: "t2", Raw: "scenery", Enabled: true}}}}}},
	}, "")
	mustOK(t, err, err)
	ownerAcc := env.ownerAccess(t)
	sweepBatch, err := genSvc.SubmitBatch(ctx, ownerAcc, contract.BatchSubmitRequest{Kind: "single", WorkflowName: "CunnyLite-EX-V1", Positive: "sweep", Seeds: []int64{101, 102}, ControlSweeps: map[string][]any{"steps": {16, 20}}, Overrides: map[string]any{"enable_upscale": false, "face_enabled": false}})
	failIf(t, err != nil || len(sweepBatch.Items) != 4, "expected 4 sweep items, got %+v (%v)", sweepBatch, err)
	colBatch, err := genSvc.SubmitBatch(ctx, ownerAcc, contract.BatchSubmitRequest{Kind: "collection", CollectionID: savedCol.Collection.ID})
	failIf(t, err != nil || len(colBatch.Items) != 2, "expected 2 collection batch items, got %+v (%v)", colBatch, err)
	for _, bid := range []string{sweepBatch.ID, colBatch.ID} {
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(30 * time.Millisecond) {
			bv, _ := genSvc.GetBatch(ctx, bid)
			allDone := true
			for _, it := range bv.Items {
				allDone = allDone && it.Status == "succeeded"
			}
			if allDone {
				break
			}
		}
		finalBatch, _ := genSvc.GetBatch(ctx, bid)
		for _, it := range finalBatch.Items {
			failIf(t, it.Status != "succeeded", "expected batch %s item %d succeeded, got %+v", bid, it.Position, it)
		}
	}
	listedBatches, err := genSvc.ListBatches(ctx, 10)
	failIf(t, err != nil || len(listedBatches) < 2 || len(listedBatches[0].Items) == 0, "expected ListBatches to batch-load items, got %+v err=%v", listedBatches, err)
	mockComfy.interrupted.Store(0)
	mockComfy.mu.Lock()
	mockComfy.mode = "slow_cancel"
	mockComfy.mu.Unlock()
	slowRun, err := genSvc.SubmitRun(ctx, "owner", contract.RunSubmitRequest{WorkflowName: "NoobAI-VPred-V1", Positive: "cancel me"})
	mustOK(t, err, err)
	for i := 0; i < 60; i++ {
		if rv, _ := genSvc.GetRun(ctx, slowRun.SubmissionID); rv.State == "running" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	cancelledView, err := genSvc.CancelRun(ctx, slowRun.SubmissionID)
	failIf(t, err != nil || cancelledView.State != "cancelled" || mockComfy.interrupted.Load() == 0, "expected CancelRun to hit /interrupt and cancel, got state=%s interrupted=%d err=%v", cancelledView.State, mockComfy.interrupted.Load(), err)
	mustDoFmt(t, genSvc.DeleteRun(ctx, doneRun.SubmissionID), "DeleteRun: %v")
}

package perf_test

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/assets"
	"comfy-workbench/internal/domain/dictionary"
	"comfy-workbench/internal/domain/workflows"
	"comfy-workbench/internal/host"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"go.uber.org/goleak"
)

func TestMain(m *testing.M) {
	goleak.VerifyTestMain(m, goleak.IgnoreAnyFunction("github.com/Microsoft/go-winio.ioCompletionProcessor"))
}

func makeSolidPNG(t *testing.T, idx int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	base := color.NRGBA{R: uint8((idx*37 + 19) & 0xff), G: uint8((idx*73 + 53) & 0xff), B: uint8((idx*109 + 97) & 0xff), A: 0xff}
	for y := range 16 {
		for x := range 16 {
			c := base
			if x == (idx%16) && y == ((idx/16)%16) {
				c.R ^= 0x5a
			}
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode(%d): %v", idx, err)
	}
	return buf.Bytes()
}

func dispatchJSON[Out any](ctx context.Context, t *testing.T, h *host.Host, caller auth.Caller, op string, in any) Out {
	t.Helper()
	var payload json.RawMessage
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			t.Fatalf("marshal %s: %v", op, err)
		}
		payload = b
	}
	raw, err := h.Catalog().Dispatch(ctx, caller, "ui", op, payload)
	if err != nil {
		t.Fatalf("Dispatch %s failed: %v", op, err)
	}
	var out Out
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal %s: %v", op, err)
		}
	}
	return out
}

func countAuditRows(ctx context.Context, t *testing.T, h *host.Host) int {
	t.Helper()
	var count int
	if err := h.Runtime().DB.Read(ctx, func(rctx context.Context, q store.Querier) error {
		return q.QueryRowContext(rctx, `SELECT COUNT(*) FROM agent_audit_log`).Scan(&count)
	}); err != nil {
		t.Fatalf("count agent_audit_log: %v", err)
	}
	return count
}

func startPerfHost(t *testing.T, repoRoot string) *host.Host {
	t.Helper()
	dataDir := t.TempDir()
	ctx := context.Background()
	if err := os.WriteFile(filepath.Join(dataDir, "tuning.json"), []byte(`{"store":{"readPoolSize":4}}`), 0o600); err != nil {
		t.Fatalf("write tuning.json: %v", err)
	}
	h, err := host.Start(ctx, host.Options{DataDir: dataDir, RepoRoot: repoRoot, EphemeralSecrets: true})
	if err != nil {
		t.Fatalf("host.Start: %v", err)
	}
	if got := h.Config().Tuning().Store.ReadPoolSize; got != 4 {
		_ = h.Shutdown(ctx)
		t.Fatalf("expected ReadPoolSize=4, got %d", got)
	}
	t.Cleanup(func() {
		if sErr := h.Shutdown(ctx); sErr != nil {
			t.Errorf("host.Shutdown: %v", sErr)
		}
	})
	return h
}

func waitAllJobsDone(t *testing.T, h *host.Host) {
	t.Helper()
	for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline); time.Sleep(15 * time.Millisecond) {
		if !h.Work().HasActiveJobs() {
			return
		}
	}
	t.Fatal("timed out waiting for background jobs to drain")
}

func TestBackendHotPathStructuralAndLatencyBudgets(t *testing.T) {
	modRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	h := startPerfHost(t, modRoot)
	ctx := context.Background()
	owner := auth.OwnerCaller()

	t.Run("ReadPoolNonReentrancyAndFailClosedSafetyPrecedence", func(t *testing.T) {
		srcDir := t.TempDir()
		paths := make([]string, 120)
		for i := range 120 {
			fp := filepath.Join(srcDir, fmt.Sprintf("asset_%03d.png", i))
			if err := os.WriteFile(fp, makeSolidPNG(t, i), 0o600); err != nil {
				t.Fatalf("write %s: %v", fp, err)
			}
			paths[i] = fp
		}
		imported := dispatchJSON[assets.ImportAssetsOutput](ctx, t, h, owner, "assets.import", assets.ImportAssetsInput{Paths: paths})
		if len(imported.Items) != 120 {
			t.Fatalf("expected 120 imported assets, got %d", len(imported.Items))
		}
		waitAllJobsDone(t, h)
		shas := make([]string, 120)
		for i, item := range imported.Items {
			shas[i] = item.Summary.SHA256
		}
		_ = dispatchJSON[contract.VisionNsfwScanOutput](ctx, t, h, owner, "vision.nsfw.scan", contract.VisionNsfwScanInput{SHA256s: shas[:60], UsePixAI: false})
		for i := range 15 {
			lvl := contract.SafetySafe
			if i%2 == 1 {
				lvl = contract.SafetyExplicit
			}
			_ = dispatchJSON[contract.SafetyView](ctx, t, h, owner, "vision.nsfw.setOverride", contract.VisionNsfwOverrideInput{SHA256: shas[i], Level: lvl, Note: "override"})
			_ = dispatchJSON[contract.AssetTagsView](ctx, t, h, owner, "assets.tags.update", assets.UpdateTagsInput{SHA256: shas[i], Add: []string{"nude"}})
		}
		if err := h.Work().Change(ctx, func(c *work.Change) error {
			now := time.Now().UTC().Format(time.RFC3339Nano)
			for _, sha := range shas[60:] {
				if _, e := c.Tx().ExecContext(ctx, `DELETE FROM media_nsfw_cache WHERE sha256 = ?`, sha); e != nil {
					return e
				}
				if _, e := c.Tx().ExecContext(ctx, `INSERT INTO media_nsfw_cache (sha256, threshold_sig, level, score, source, evaluated_at) VALUES (?, 'stale-sig', 'safe', 0.0, 'fast', ?)`, sha, now); e != nil {
					return e
				}
			}
			return nil
		}); err != nil {
			t.Fatalf("seed stale cache rows: %v", err)
		}
		for i := 60; i < 90; i++ {
			tag := "nude"
			if i%2 == 1 {
				tag = "lingerie"
			}
			_ = dispatchJSON[contract.AssetTagsView](ctx, t, h, owner, "assets.tags.update", assets.UpdateTagsInput{SHA256: shas[i], Add: []string{tag}})
		}
		for i := 90; i < 120; i++ {
			_ = dispatchJSON[contract.AssetTagsView](ctx, t, h, owner, "assets.tags.update", assets.UpdateTagsInput{SHA256: shas[i], Add: []string{"1girl", "silver_hair"}})
		}

		singleStart := time.Now()
		listed := dispatchJSON[assets.ListAssetsOutput](ctx, t, h, owner, "assets.list", assets.ListAssetsInput{Limit: 120})
		singleDur := time.Since(singleStart)
		if len(listed.Items) != 120 {
			t.Fatalf("expected 120 listed items, got %d", len(listed.Items))
		}
		bySHA := make(map[string]contract.SafetyView, 120)
		for _, item := range listed.Items {
			bySHA[item.SHA256] = item.Safety
		}
		for i, sha := range shas {
			sv := bySHA[sha]
			switch {
			case i < 15 && i%2 == 0 && (sv.Level != contract.SafetySafe || sv.Blurred || sv.Source != contract.SafetySourceManual):
				t.Fatalf("idx %d expected manual safe override, got %+v", i, sv)
			case i < 15 && i%2 == 1 && (sv.Level != contract.SafetyExplicit || !sv.Blurred || sv.Source != contract.SafetySourceManual):
				t.Fatalf("idx %d expected manual explicit override, got %+v", i, sv)
			case i >= 15 && i < 60 && (sv.Source != contract.SafetySourceFast || sv.Level == contract.SafetyUnknown):
				t.Fatalf("idx %d expected valid fast cache hit, got %+v", i, sv)
			case i >= 60 && i < 90 && i%2 == 0 && (sv.Level != contract.SafetyExplicit || !sv.Blurred):
				t.Fatalf("idx %d expected explicit NSFW tag classification, got %+v", i, sv)
			case i >= 60 && i < 90 && i%2 == 1 && (sv.Level != contract.SafetyQuestionable || !sv.Blurred):
				t.Fatalf("idx %d expected questionable NSFW tag classification, got %+v", i, sv)
			case i >= 90 && (sv.Level != contract.SafetyUnknown || !sv.Blurred):
				t.Fatalf("idx %d expected fail-closed SafetyUnknown+Blurred=true, got %+v", i, sv)
			}
		}

		runtime.GC()
		const workers = 16
		payload, _ := json.Marshal(assets.ListAssetsInput{Limit: 120})
		errs := make(chan error, workers)
		var wg sync.WaitGroup
		start := time.Now()
		for range workers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				cctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
				defer cancel()
				raw, dErr := h.Catalog().Dispatch(cctx, owner, "ui", "assets.list", payload)
				if dErr != nil {
					errs <- dErr
					return
				}
				var out assets.ListAssetsOutput
				if uErr := json.Unmarshal(raw, &out); uErr != nil {
					errs <- uErr
				} else if len(out.Items) != 120 {
					errs <- fmt.Errorf("expected 120 items, got %d", len(out.Items))
				}
			}()
		}
		wg.Wait()
		wall := time.Since(start)
		close(errs)
		for dErr := range errs {
			t.Fatalf("concurrent assets.list failed: %v", dErr)
		}
		t.Logf("PERF assets.list: single_120=%s concurrent_16_wall=%s", singleDur, wall)
		if wall >= 500*time.Millisecond {
			t.Fatalf("16 concurrent assets.list wall-clock %s exceeded 500ms ceiling", wall)
		}
	})

	t.Run("ZeroWriteInteractivePreviewCompile", func(t *testing.T) {
		presetSaved := dispatchJSON[contract.StoredPreset](ctx, t, h, owner, "presets.save", map[string]any{
			"preset": contract.PromptBasePreset{ID: "perf-preset", Title: "Perf Base", StyleTokens: []contract.TagToken{{ID: "p1", Raw: "masterpiece", Enabled: true}}, NegativeTokens: []contract.TagToken{{ID: "n1", Raw: "lowres", Enabled: true}}},
		})
		_ = dispatchJSON[contract.StoredCollection](ctx, t, h, owner, "collections.save", map[string]any{
			"collection": contract.PromptCollection{
				ID: "perf-col", Title: "Perf Collection", WorkflowName: "NoobAI-VPred-V1", BasePresetID: presetSaved.Preset.ID,
				Shared: contract.CollectionShared{Character: []contract.TagToken{{ID: "c1", Raw: "1girl", Enabled: true}, {ID: "c2", Raw: "silver_hair", Enabled: true}}},
				Scenes: []contract.PromptScene{{ID: "scn-1", Title: "Perf Scene", Sections: []contract.TagSection{{ID: "sec-1", Title: "Pose", Tokens: []contract.TagToken{{ID: "s1", Raw: "standing", Enabled: true}, {ID: "s2", Raw: "moonlight", Enabled: true}}}}}},
			},
		})
		minted, err := h.Auth().CreateToken(ctx, auth.CreateTokenReq{
			Name:  "preview-reader",
			Grant: contract.GrantSpec{Scope: contract.ScopeAll, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaStudio: contract.PermRead}, Images: contract.ImgSafeImages},
		})
		if err != nil {
			t.Fatalf("CreateToken: %v", err)
		}
		tokenCaller, err := h.Auth().AuthenticateToken(ctx, minted.Plaintext)
		if err != nil {
			t.Fatalf("AuthenticateToken: %v", err)
		}

		req := workflows.PreviewCompileInput{CollectionID: "perf-col", SceneID: "scn-1"}
		warmOut := dispatchJSON[contract.PreviewCompileOutput](ctx, t, h, tokenCaller, "scene.previewCompile", req)
		if warmOut.Positive == "" || len(warmOut.EffectiveControls) == 0 {
			t.Fatalf("unexpected empty previewCompile output: %+v", warmOut)
		}
		reqRaw, _ := json.Marshal(req)
		beforeRows := countAuditRows(ctx, t, h)
		runtime.GC()
		const runs = 40
		var lastRaw json.RawMessage
		start := time.Now()
		for i := range runs {
			caller := tokenCaller
			if i%2 == 1 {
				caller = owner
			}
			var dErr error
			if lastRaw, dErr = h.Catalog().Dispatch(ctx, caller, "ui", "scene.previewCompile", reqRaw); dErr != nil || len(lastRaw) == 0 {
				t.Fatalf("scene.previewCompile iter %d failed: %v", i, dErr)
			}
		}
		avg := time.Since(start) / runs
		var checkOut contract.PreviewCompileOutput
		if err := json.Unmarshal(lastRaw, &checkOut); err != nil || checkOut.Positive == "" {
			t.Fatalf("unmarshal previewCompile output: %v", err)
		}
		afterRows := countAuditRows(ctx, t, h)
		t.Logf("PERF scene.previewCompile: avg=%s audit_delta=%d", avg, afterRows-beforeRows)
		if afterRows != beforeRows {
			t.Fatalf("expected 0 SQLite audit_log writes during %d scene.previewCompile calls, got delta=%d", runs, afterRows-beforeRows)
		}
		if avg >= 10*time.Millisecond {
			t.Fatalf("scene.previewCompile average latency %s exceeded 10ms ceiling", avg)
		}
	})

	t.Run("IndexedDictionarySearchCachedWorkflowCompileAndStatus", func(t *testing.T) {
		zhOut := dispatchJSON[dictionary.SearchOutput](ctx, t, h, owner, "dictionary.search", dictionary.SearchInput{Query: "呆毛", Limit: 10})
		if !slices.ContainsFunc(zhOut.Items, func(e contract.TagEntry) bool { return e.Tag == "ahoge" }) {
			t.Fatalf("expected CJK search for 呆毛 to find ahoge, got %+v", zhOut.Items)
		}
		aliasOut := dispatchJSON[dictionary.SearchOutput](ctx, t, h, owner, "dictionary.search", dictionary.SearchInput{Query: "heart_(pokemon)", Limit: 5})
		if !slices.ContainsFunc(aliasOut.Items, func(e contract.TagEntry) bool { return e.Tag == "silver_(pokemon)" }) {
			t.Fatalf("expected alias search for heart_(pokemon) to resolve silver_(pokemon), got %+v", aliasOut.Items)
		}
		searchReq := dictionary.SearchInput{Query: "silver", Limit: 25}
		warmSearch := dispatchJSON[dictionary.SearchOutput](ctx, t, h, owner, "dictionary.search", searchReq)
		if len(warmSearch.Items) != 25 || !slices.ContainsFunc(warmSearch.Items, func(e contract.TagEntry) bool { return e.Tag == "silver_trim" }) {
			t.Fatalf("unexpected dictionary.search results for 'silver': count=%d", len(warmSearch.Items))
		}
		searchRaw, _ := json.Marshal(searchReq)
		runtime.GC()
		const searchRuns = 30
		searchStart := time.Now()
		for range searchRuns {
			if raw, dErr := h.Catalog().Dispatch(ctx, owner, "ui", "dictionary.search", searchRaw); dErr != nil || len(raw) == 0 {
				t.Fatalf("dictionary.search dispatch failed: %v", dErr)
			}
		}
		searchAvg := time.Since(searchStart) / searchRuns

		compileReq := contract.WorkflowCompileRequest{WorkflowName: "NoobAI-VPred-V1", Positive: "masterpiece, 1girl, silver_hair, moonlight", Negative: "lowres, bad_anatomy"}
		if warmPlan := dispatchJSON[contract.CompiledWorkflowPlan](ctx, t, h, owner, "workflows.compile", compileReq); len(warmPlan.PromptGraph) == 0 {
			t.Fatalf("expected non-empty compiled PromptGraph")
		}
		compileRaw, _ := json.Marshal(compileReq)
		runtime.GC()
		const compileRuns = 30
		compileStart := time.Now()
		for range compileRuns {
			if raw, dErr := h.Catalog().Dispatch(ctx, owner, "ui", "workflows.compile", compileRaw); dErr != nil || len(raw) == 0 {
				t.Fatalf("workflows.compile dispatch failed: %v", dErr)
			}
		}
		compileAvg := time.Since(compileStart) / compileRuns

		wfDir := t.TempDir()
		srcWF, err := os.ReadFile(filepath.Join(modRoot, "workflows", "NoobAI-VPred-V1.json"))
		if err != nil {
			t.Fatalf("read NoobAI-VPred-V1.json: %v", err)
		}
		wfCopy := filepath.Join(wfDir, "CacheProbe.json")
		if err := os.WriteFile(wfCopy, srcWF, 0o600); err != nil {
			t.Fatalf("write CacheProbe.json: %v", err)
		}
		wfSvc, err := workflows.New(workflows.Options{DB: h.Runtime().DB, Work: h.Work(), Config: h.Config(), WorkflowsDir: wfDir})
		if err != nil {
			t.Fatalf("workflows.New: %v", err)
		}
		if p1, cErr := wfSvc.CompileWorkflow(ctx, contract.WorkflowCompileRequest{WorkflowName: "CacheProbe", Positive: "1girl"}); cErr != nil || p1.WorkflowName != "CacheProbe" {
			t.Fatalf("initial CacheProbe compile failed: %v", cErr)
		}
		if err := os.WriteFile(wfCopy, append(append([]byte(nil), srcWF...), ' ', '\n'), 0o600); err != nil {
			t.Fatalf("rewrite CacheProbe.json: %v", err)
		}
		future := time.Now().Add(2 * time.Second)
		_ = os.Chtimes(wfCopy, future, future)
		if _, err := wfSvc.CompileWorkflow(ctx, contract.WorkflowCompileRequest{WorkflowName: "CacheProbe", Positive: "1girl"}); err != nil {
			t.Fatalf("invalidated CacheProbe compile failed: %v", err)
		}

		if warmSt := dispatchJSON[contract.HostStatus](ctx, t, h, owner, "status", nil); warmSt.Kind != contract.HostReady {
			t.Fatalf("expected HostReady, got %s", warmSt.Kind)
		}
		runtime.GC()
		const statusRuns = 40
		statusStart := time.Now()
		for range statusRuns {
			if raw, dErr := h.Catalog().Dispatch(ctx, owner, "ui", "status", nil); dErr != nil || len(raw) == 0 {
				t.Fatalf("status dispatch failed: %v", dErr)
			}
		}
		statusAvg := time.Since(statusStart) / statusRuns

		t.Logf("PERF dictionary.search=%s workflows.compile=%s status=%s", searchAvg, compileAvg, statusAvg)
		if searchAvg >= 5*time.Millisecond {
			t.Fatalf("dictionary.search average latency %s exceeded 5ms ceiling", searchAvg)
		}
		if compileAvg >= 8*time.Millisecond {
			t.Fatalf("workflows.compile average latency %s exceeded 8ms ceiling", compileAvg)
		}
		if statusAvg >= 3*time.Millisecond {
			t.Fatalf("status average latency %s exceeded 3ms ceiling", statusAvg)
		}
	})
}

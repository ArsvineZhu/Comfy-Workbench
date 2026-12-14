package domains_compute_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"go.uber.org/goleak"

	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/adapter/visionworker"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/domain/compute"
	"comfy-workbench/internal/domain/training"
	"comfy-workbench/internal/domain/vision"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
)

func TestMain(m *testing.M) {
	goleak.VerifyTestMain(m)
}

func repoRootDir(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", ".."))
}

type integratedStack struct {
	dir        string
	repoRoot   string
	simDir     string
	cfg        *config.Handle
	db         *store.DB
	blobs      *store.Blobs
	eng        *work.Engine
	authSvc    *auth.Service
	cat        *catalog.Catalog
	vwClient   *visionworker.Client
	clClient   *colab.Client
	visionSvc  *vision.Service
	computeSvc *compute.Service
	trainSvc   *training.Service
	cleanup    func()
}

func newIntegratedStack(t *testing.T, vwOpts visionworker.Options, proxyTarget string) *integratedStack {
	t.Helper()
	dir := t.TempDir()
	repoRoot := repoRootDir(t)
	simDir := filepath.Join(dir, "sim_colab")
	if err := os.MkdirAll(simDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(dir)
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	if err != nil {
		t.Fatalf("diag.OpenStream: %v", err)
	}
	schema, err := store.NewSchema(work.Schema(), auth.Schema(), vision.Schema(), compute.Schema(), training.Schema())
	if err != nil {
		t.Fatalf("store.NewSchema: %v", err)
	}
	db, wp, err := store.Open(filepath.Join(dir, "workbench.db"), schema, store.Limits{ReadPoolSize: 4})
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	blobs, err := store.NewBlobs(dir)
	if err != nil {
		t.Fatalf("store.NewBlobs: %v", err)
	}
	eng := work.New(db, wp, stream, cfg)
	cfg.BindCommitter(eng)
	authSvc := auth.New(db, eng, stream, cfg)

	pyEnv := append(os.Environ(), "PYTHONPATH="+filepath.Join(repoRoot, "python"), "SIM_COLAB_STATE_DIR="+simDir)
	if len(vwOpts.Env) == 0 {
		vwOpts.Env = pyEnv
	}
	vwOpts.WorkDir = repoRoot
	vwClient := visionworker.New(vwOpts, stream)

	simScript := filepath.Join(repoRoot, "tests", "sim", "sim_colab_worker.py")
	clClient := colab.New(colab.Options{
		PythonPath: "python3",
		WorkerArgs: []string{simScript, "--state-dir", simDir},
		ProxyPath:  "python3",
		ProxyArgs: func(_, _ string) []string {
			return []string{simScript, "--state-dir", simDir, "--ssh-proxy-mode", proxyTarget}
		},
		WorkDir:       repoRoot,
		Env:           pyEnv,
		ShutdownGrace: 2 * time.Second,
		StderrLimit:   32 << 10,
		RPCTimeout:    15 * time.Second,
	}, stream)

	computeSvc := compute.New(dir, db, eng, cfg, clClient, compute.Deps{})
	visionSvc := vision.New(dir, repoRoot, db, blobs, eng, cfg, vwClient, vision.Deps{Cloud: computeSvc})
	trainSvc := training.New(dir, repoRoot, db, blobs, eng, cfg, training.Deps{Vision: visionSvc, Colab: computeSvc})
	authSvc.RegisterSnapshotter(contract.ResLoraProject, trainSvc.Snapshotter())

	cat := catalog.New(dir, eng, authSvc, cfg, stream)
	cat.RegisterSysOps()
	visionSvc.RegisterCatalog(cat)
	computeSvc.RegisterCatalog(cat)
	trainSvc.RegisterCatalog(cat)

	cleanup := func() {
		_ = computeSvc.Shutdown(context.Background())
		_ = vwClient.Close()
		authSvc.Close()
		_ = eng.Shutdown(context.Background())
		_ = db.Close()
		_ = wp.Close()
		_ = stream.Close()
	}
	return &integratedStack{
		dir: dir, repoRoot: repoRoot, simDir: simDir, cfg: cfg, db: db, blobs: blobs,
		eng: eng, authSvc: authSvc, cat: cat, vwClient: vwClient, clClient: clClient,
		visionSvc: visionSvc, computeSvc: computeSvc, trainSvc: trainSvc, cleanup: cleanup,
	}
}

func makeSyntheticPNG(t *testing.T, w, h int, top, bottom color.NRGBA, textComment string) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			c := top
			if (x+y)%3 == 0 || y > h/2 {
				c = bottom
			}
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	raw := buf.Bytes()
	if textComment == "" {
		return raw
	}
	iendPos := len(raw) - 12
	payload := append([]byte("parameters\x00"), []byte(textComment)...)
	var chunk bytes.Buffer
	_ = binary.Write(&chunk, binary.BigEndian, uint32(len(payload)))
	chunk.WriteString("tEXt")
	chunk.Write(payload)
	crc := crc32.ChecksumIEEE(append([]byte("tEXt"), payload...))
	_ = binary.Write(&chunk, binary.BigEndian, crc)
	out := append([]byte{}, raw[:iendPos]...)
	out = append(out, chunk.Bytes()...)
	return append(out, raw[iendPos:]...)
}

func putPNGBlob(t *testing.T, blobs *store.Blobs, pngBytes []byte) string {
	t.Helper()
	sha, _, err := blobs.Put(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("blobs.Put: %v", err)
	}
	return sha
}

func waitJobStatus(t *testing.T, eng *work.Engine, jobID contract.JobID, want contract.JobStatus) contract.JobView {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		v, err := eng.View(context.Background(), jobID)
		if err == nil && v.Status == want {
			return v
		}
		if err == nil && (v.Status == contract.JobFailed || v.Status == contract.JobCancelled) && v.Status != want {
			t.Fatalf("job %s terminated early with %s: %+v", jobID, v.Status, v.Error)
		}
		time.Sleep(25 * time.Millisecond)
	}
	v, _ := eng.View(context.Background(), jobID)
	t.Fatalf("timeout waiting for job %s=%s (current=%s)", jobID, want, v.Status)
	return contract.JobView{}
}

func TestVisionFailClosedNSFWThresholdInvalidationAndWorkerPipeline(t *testing.T) {
	mockWorkerPy := filepath.Join(t.TempDir(), "mock_vision_cv.py")
	mockCode := strings.Join([]string{
		"import json, sys",
		"from pathlib import Path",
		"for raw in sys.stdin.buffer:",
		"    msg = json.loads(raw.decode())",
		"    mid, m, p = msg.get('id'), msg.get('method'), msg.get('params', {})",
		"    if mid is None: continue",
		"    if m == 'vision.tag':",
		"        assert 'rawThreshold' in p and 'generalThreshold' in p",
		"        res = {'categories': {'general': {'1girl': 0.94, 'blue_archive': 0.88}, 'rating': {'rating:safe': 0.97}}, 'providersUsed': ['CPUExecutionProvider']}",
		"    elif m == 'vision.subject_mask':",
		"        Path(p['outputMaskPath']).write_bytes(Path(p['imagePath']).read_bytes())",
		"        res = {'outputMaskPath': p['outputMaskPath'], 'width': 64, 'height': 64}",
		"    elif m == 'vision.detect_watermarks':",
		"        assert 'confidenceMin' in p and 'maxRegions' in p",
		"        res = {'boxes': [{'x': 0.7, 'y': 0.8, 'w': 0.25, 'h': 0.15, 'confidence': 0.91}], 'providersUsed': ['CPUExecutionProvider']}",
		"    elif m == 'vision.oklab':",
		"        res = {'isSubject': bool(p.get('maskPath')), 'coverage': 1.0, 'width': 64, 'height': 64, 'averageHex': '#224488', 'selectedAverageHex': '#224488', 'swatches': [{'hex': '#224488', 'r': 34, 'g': 68, 'b': 136, 'fraction': 1.0}]}",
		"    elif m == 'cv.extract_character_colors':",
		"        assert p['maxColors'] >= 1 and p['familyThreshold'] > 0 and p['jnd'] > 0",
		"        res = {'colors': ['#3366cc', '#ddeeff']}",
		"    else:",
		"        res = {'unloaded': ['all']}",
		"    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'result': res}) + '\\n')",
		"    sys.stdout.flush()",
	}, "\n")
	if err := os.WriteFile(mockWorkerPy, []byte(mockCode), 0o600); err != nil {
		t.Fatal(err)
	}

	st := newIntegratedStack(t, visionworker.Options{PythonPath: "python3"}, "127.0.0.1:9")
	defer st.cleanup()
	ctx := context.Background()

	cleanSHA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 64, 64, color.NRGBA{R: 30, G: 80, B: 180, A: 255}, color.NRGBA{R: 40, G: 140, B: 210, A: 255}, "1girl, landscape"))
	explicitSHA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 64, 64, color.NRGBA{R: 50, G: 60, B: 70, A: 255}, color.NRGBA{R: 80, G: 90, B: 100, A: 255}, "masterpiece, pussy, uncensored"))

	// 1. Fail-closed gate when SafetyUnknown: "blur" blurs & enqueues scan; "hide" blocks + blurs.
	decHide, err := st.visionSvc.MediaPolicyBlocked(ctx, auth.Access{}, cleanSHA, contract.MediaPolicyHide)
	if err != nil {
		t.Fatalf("MediaPolicyBlocked hide: %v", err)
	}
	if !decHide.Blocked || !decHide.Blurred || decHide.Safety.Level != contract.SafetyUnknown || !decHide.Enqueued {
		t.Fatalf("expected fail-closed SafetyUnknown under hide, got %+v", decHide)
	}
	decBlur, err := st.visionSvc.MediaPolicyBlocked(ctx, auth.Access{}, explicitSHA, contract.MediaPolicyBlur)
	if err != nil || decBlur.Blocked || !decBlur.Blurred || decBlur.Safety.Level != contract.SafetyUnknown {
		t.Fatalf("expected fail-closed blurred SafetyUnknown under blur, got %+v err=%v", decBlur, err)
	}

	// Wait for background scan jobs to populate media_nsfw_cache.
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		s1, _ := st.visionSvc.ResolveSafety(ctx, cleanSHA)
		s2, _ := st.visionSvc.ResolveSafety(ctx, explicitSHA)
		if s1.Level == contract.SafetySafe && s2.Level == contract.SafetyExplicit {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	sClean, _ := st.visionSvc.ResolveSafety(ctx, cleanSHA)
	sExp, _ := st.visionSvc.ResolveSafety(ctx, explicitSHA)
	if sClean.Level != contract.SafetySafe || sExp.Level != contract.SafetyExplicit {
		t.Fatalf("expected background scan safe/explicit, got clean=%+v explicit=%+v", sClean, sExp)
	}

	// 2. Real python3 -m workbench_worker.vision_worker subprocess test for vision.oklab + vision.unload.
	palOut, err := st.visionSvc.RecomputePalette(ctx, auth.Access{}, contract.VisionPaletteRecomputeInput{SHA256: cleanSHA, ColorCount: 3})
	if err != nil || len(palOut.Palettes) == 0 || len(palOut.Palettes[0].Swatches) == 0 {
		t.Fatalf("real vision_worker RecomputePalette failed: %+v err=%v", palOut, err)
	}
	if _, err := st.visionSvc.Unload(ctx, auth.Access{}, contract.VisionUnloadInput{ModelKind: "all"}); err != nil {
		t.Fatalf("Unload: %v", err)
	}
	_ = st.vwClient.Close()

	// 3. Threshold signature invalidation vs ClassUser manual override survival.
	overrideSHA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 64, 64, color.NRGBA{R: 20, G: 30, B: 40, A: 255}, color.NRGBA{R: 60, G: 70, B: 80, A: 255}, ""))
	if _, err := st.visionSvc.SetNSFWOverride(ctx, auth.Access{}, contract.VisionNsfwOverrideInput{SHA256: overrideSHA, Level: contract.SafetySafe, Note: "reviewed"}); err != nil {
		t.Fatalf("SetNSFWOverride: %v", err)
	}
	sigBefore := st.visionSvc.ThresholdSignature()
	if _, err := st.cfg.Set(ctx, true, "vision.nsfw.explicitThreshold", 0.44); err != nil {
		t.Fatalf("cfg.Set explicitThreshold: %v", err)
	}
	if sigAfter := st.visionSvc.ThresholdSignature(); sigAfter == sigBefore {
		t.Fatal("expected ThresholdSignature to change when explicitThreshold changed")
	}
	afterCached, _ := st.visionSvc.ResolveSafety(ctx, cleanSHA)
	afterManual, _ := st.visionSvc.ResolveSafety(ctx, overrideSHA)
	if afterCached.Level != contract.SafetyUnknown {
		t.Fatalf("expected derived media_nsfw_cache to invalidate to SafetyUnknown on threshold change, got %+v", afterCached)
	}
	if afterManual.Level != contract.SafetySafe || afterManual.Source != contract.SafetySourceManual {
		t.Fatalf("expected ClassUser manual override to survive threshold change, got %+v", afterManual)
	}

	// 4. Explicit threshold forwarding for Analyze, DetectWatermarks, UpdateWatermarks, ExtractCharacterColors, and CSV EvaluateNSFW.
	for _, rel := range []string{"pixai-tagger-v1.0/model_fp16.onnx", "pixai-tagger-v1.0/config.json", "u2net/u2net.onnx", "watermark/yolo11.onnx"} {
		p := filepath.Join(st.dir, "vision_models", filepath.FromSlash(rel))
		if err := store.CommitBytes(p, []byte("stub")); err != nil {
			t.Fatal(err)
		}
	}
	mockClient := visionworker.New(visionworker.Options{
		PythonPath: "python3", VisionArgs: []string{mockWorkerPy}, CVArgs: []string{mockWorkerPy},
		ShutdownGrace: time.Second, RPCTimeout: 5 * time.Second, CVTimeout: 5 * time.Second,
	}, nil)
	defer func() { _ = mockClient.Close() }()
	mockVision := vision.New(st.dir, st.repoRoot, st.db, st.blobs, st.eng, st.cfg, mockClient, vision.Deps{})

	anOut, err := mockVision.Analyze(ctx, auth.Access{}, contract.VisionAnalyzeInput{SHA256: cleanSHA, PreferGPU: false})
	if err != nil || !anOut.HasMask || len(anOut.AutoTags) < 2 {
		t.Fatalf("Analyze failed: %+v err=%v", anOut, err)
	}
	confirmedRect := []contract.WatermarkRect{{X: 0.1, Y: 0.1, W: 0.2, H: 0.2, Confidence: 1.0}}
	if _, err := mockVision.UpdateWatermarks(ctx, auth.Access{}, contract.VisionWatermarkUpdateInput{SHA256: cleanSHA, Confirmed: confirmedRect}); err != nil {
		t.Fatalf("UpdateWatermarks: %v", err)
	}
	wmView, err := mockVision.DetectWatermarks(ctx, auth.Access{}, contract.VisionWatermarkDetectInput{SHA256: cleanSHA})
	if err != nil || len(wmView.Confirmed) != 1 || len(wmView.Candidates) != 1 {
		t.Fatalf("DetectWatermarks should preserve confirmed rects and add candidates: %+v err=%v", wmView, err)
	}
	ccOut, err := mockVision.ExtractCharacterColors(ctx, auth.Access{}, contract.VisionCharacterColorsInput{SHA256: cleanSHA})
	if err != nil || len(ccOut.Colors) != 2 || ccOut.Colors[0].Hex != "#3366CC" {
		t.Fatalf("ExtractCharacterColors failed: %+v err=%v", ccOut, err)
	}
	csvFile := filepath.Join(st.dir, "eval.csv")
	if err := os.WriteFile(csvFile, []byte("target,label\n"+cleanSHA+",0\n"+explicitSHA+",1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	evalRep, err := mockVision.EvaluateNSFW(ctx, auth.Access{}, csvFile)
	if err != nil || evalRep.TruePositives != 1 || evalRep.TrueNegatives != 1 || evalRep.Precision != 1.0 || evalRep.Recall != 1.0 {
		t.Fatalf("unexpected EvaluateNSFW report: %+v err=%v", evalRep, err)
	}
}

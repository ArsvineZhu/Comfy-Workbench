package domains_compute_test

import (
	"bytes"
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
	"compress/zlib"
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
)

func resolveTestPython(t *testing.T) string {
	t.Helper()
	root := repoRootDir(t)
	cands := []string{
		filepath.Join(root, ".venv", "Scripts", "python.exe"),
		filepath.Join(root, "python", ".venv", "Scripts", "python.exe"),
		filepath.Join(root, ".venv", "bin", "python"),
		filepath.Join(root, "python", ".venv", "bin", "python"),
	}
	for _, p := range cands {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	if runtime.GOOS == "windows" {
		return "python"
	}
	return "python3"
}

func TestMain(m *testing.M) {
	goleak.VerifyTestMain(m, goleak.IgnoreAnyFunction("github.com/Microsoft/go-winio.ioCompletionProcessor"))
}

func repoRootDir(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	failIfMsg(t, !ok, "runtime.Caller failed")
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

func resolveSimColabScript(t *testing.T, repoRoot, tempDir string) string {
	t.Helper()
	orig := filepath.Join(repoRoot, "tests", "sim", "sim_colab_worker.py")
	raw, err := os.ReadFile(orig)
	mustOKf(t, err, "read sim_colab_worker.py: %v", err)
	src := string(raw)
	patched := src
	if !strings.Contains(patched, `"confirmOnly"`) {
		patched = strings.ReplaceAll(patched,
			`{"id": req_id, "promptId": prompt_id, "title": title, "message": message, "secret": True}`,
			`{"id": req_id, "promptId": prompt_id, "title": title, "message": message, "secret": False, "confirmOnly": True}`,
		)
		patched = strings.ReplaceAll(patched,
			`if cancelled or not code.strip() or code.strip() == "DENY":`,
			`if cancelled or code.strip() == "DENY":`,
		)
	}
	if !strings.Contains(patched, `"syncedCheckpoint"`) {
		patched = strings.ReplaceAll(patched,
			`"tailLog": "LORA_TRAIN_SYNCED done",`,
			`"tailLog": "LORA_TRAIN_SYNCED done", "syncedCheckpoint": str(params.get("checkpoint", "")),`,
		)
	}
	if patched == src {
		return orig
	}
	dst := filepath.Join(tempDir, "sim_colab_worker.py")
	mustDo(t, os.WriteFile(dst, []byte(patched), 0o700))
	return dst
}

func newIntegratedStack(t *testing.T, vwOpts visionworker.Options, proxyTarget string) *integratedStack {
	t.Helper()
	dir := t.TempDir()
	repoRoot := repoRootDir(t)
	simDir := filepath.Join(dir, "sim_colab")
	mustDo(t, os.MkdirAll(simDir, 0o700))
	cfg, err := config.Load(dir)
	mustOKf(t, err, "config.Load: %v", err)
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	mustOKf(t, err, "diag.OpenStream: %v", err)
	schema, err := store.NewSchema(work.Schema(), auth.Schema(), vision.Schema(), compute.Schema(), training.Schema())
	mustOKf(t, err, "store.NewSchema: %v", err)
	db, wp, err := store.Open(filepath.Join(dir, "workbench.db"), schema, store.Limits{ReadPoolSize: 4})
	mustOKf(t, err, "store.Open: %v", err)
	blobs, err := store.NewBlobs(dir)
	mustOKf(t, err, "store.NewBlobs: %v", err)
	eng := work.New(db, wp, stream, cfg)
	cfg.BindCommitter(eng)
	authSvc := auth.New(db, eng, stream, cfg)
	pyEnv := append(os.Environ(), "PYTHONPATH="+filepath.Join(repoRoot, "python"), "SIM_COLAB_STATE_DIR="+simDir)
	if len(vwOpts.Env) == 0 {
		vwOpts.Env = pyEnv
	}
	vwOpts.WorkDir = repoRoot
	vwClient := visionworker.New(vwOpts, stream)
	simScript := resolveSimColabScript(t, repoRoot, dir)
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
	computeSvc := compute.New(dir, db, eng, cfg, clClient, compute.Deps{RepoRoot: repoRoot})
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
	return &integratedStack{dir: dir, repoRoot: repoRoot, simDir: simDir, cfg: cfg, db: db, blobs: blobs, eng: eng, authSvc: authSvc, cat: cat, vwClient: vwClient, clClient: clClient, visionSvc: visionSvc, computeSvc: computeSvc, trainSvc: trainSvc, cleanup: cleanup}
}

func makeSyntheticPNG(t *testing.T, w, h int, top, bottom color.NRGBA, textComment string) []byte {
	t.Helper()
	return makeSyntheticPNGChunk(t, w, h, top, bottom, textComment, false)
}

func makeSyntheticPNGChunk(t *testing.T, w, h int, top, bottom color.NRGBA, textComment string, compressedZTXt bool) []byte {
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
	mustDo(t, png.Encode(&buf, img))
	raw := buf.Bytes()
	if textComment == "" {
		return raw
	}
	iendPos := len(raw) - 12
	chunkType := "tEXt"
	var payload []byte
	if compressedZTXt {
		chunkType = "zTXt"
		var zb bytes.Buffer
		zw := zlib.NewWriter(&zb)
		_, _ = zw.Write([]byte(textComment))
		_ = zw.Close()
		payload = append([]byte("parameters\x00\x00"), zb.Bytes()...)
	} else {
		payload = append([]byte("parameters\x00"), []byte(textComment)...)
	}
	var chunk bytes.Buffer
	_ = binary.Write(&chunk, binary.BigEndian, uint32(len(payload)))
	chunk.WriteString(chunkType)
	chunk.Write(payload)
	crc := crc32.ChecksumIEEE(append([]byte(chunkType), payload...))
	_ = binary.Write(&chunk, binary.BigEndian, crc)
	out := append([]byte{}, raw[:iendPos]...)
	out = append(out, chunk.Bytes()...)
	return append(out, raw[iendPos:]...)
}

func putPNGBlob(t *testing.T, blobs *store.Blobs, pngBytes []byte) string {
	t.Helper()
	sha, _, err := blobs.Put(bytes.NewReader(pngBytes))
	mustOKf(t, err, "blobs.Put: %v", err)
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
		failIf(t, err == nil && (v.Status == contract.JobFailed || v.Status == contract.JobCancelled) && v.Status != want, "job %s terminated early with %s: %+v", jobID, v.Status, v.Error)
		time.Sleep(25 * time.Millisecond)
	}
	v, _ := eng.View(context.Background(), jobID)
	t.Fatalf("timeout waiting for job %s=%s (current=%s)", jobID, want, v.Status)
	return contract.JobView{}
}

func TestVisionFailClosedNSFWThresholdInvalidationAndWorkerPipeline(t *testing.T) {
	mockWorkerPy := filepath.Join(t.TempDir(), "mock_vision_cv.py")
	mockCode := strings.Join([]string{
		"import json, sys", "from pathlib import Path", "for raw in sys.stdin.buffer:", "    msg = json.loads(raw.decode())", "    mid, m, p = msg.get('id'), msg.get('method'), msg.get('params', {})", "    if mid is None: continue", "    if m == 'vision.tag':", "        assert 'rawThreshold' in p and 'generalThreshold' in p",
		"        res = {'categories': {'general': {'1girl': 0.94, 'blue_archive': 0.88}, 'rating': {'rating:safe': 0.97}}, 'providersUsed': ['CPUExecutionProvider']}", "    elif m == 'vision.subject_mask':", "        Path(p['outputMaskPath']).write_bytes(Path(p['imagePath']).read_bytes())", "        res = {'outputMaskPath': p['outputMaskPath'], 'width': 64, 'height': 64}", "    elif m == 'vision.detect_watermarks':", "        assert 'confidenceMin' in p and 'maxRegions' in p",
		"        res = {'boxes': [{'x': 0.7, 'y': 0.8, 'w': 0.25, 'h': 0.15, 'confidence': 0.91}], 'providersUsed': ['CPUExecutionProvider']}", "    elif m == 'vision.oklab':", "        res = {'isSubject': bool(p.get('maskPath')), 'coverage': 1.0, 'width': 64, 'height': 64, 'averageHex': '#224488', 'selectedAverageHex': '#224488', 'swatches': [{'hex': '#224488', 'r': 34, 'g': 68, 'b': 136, 'fraction': 1.0}]}", "    elif m == 'cv.extract_character_colors':",
		"        assert p['maxColors'] >= 1 and p['familyThreshold'] > 0 and p['jnd'] > 0", "        res = {'colors': ['#3366cc', '#ddeeff']}", "    else:", "        res = {'unloaded': ['all']}", "    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'result': res}) + '\\n')", "    sys.stdout.flush()",
	}, "\n")
	mustDo(t, os.WriteFile(mockWorkerPy, []byte(mockCode), 0o600))
	st := newIntegratedStack(t, visionworker.Options{PythonPath: resolveTestPython(t)}, "127.0.0.1:9")
	defer st.cleanup()
	ctx := context.Background()

	// Verify prefix word-boundary matching ("cum " matches "cum" / "cum_on_body" and NEVER "cumulus").
	failIf(t, st.visionSvc.IsNSFWTag("cumulus") || st.visionSvc.IsNSFWTag("cumulonimbus"), "prefix:cum  must not false-positive on cumulus")
	failIf(t, !st.visionSvc.IsNSFWTag("cum") || !st.visionSvc.IsNSFWTag("cum_on_body") || !st.visionSvc.IsNSFWTag("(nipples:1.2)"), "expected cum, cum_on_body, and weighted nipples to classify as NSFW")

	// Verify baseline fallback vocabulary when nsfw_keywords.txt is missing/unreadable.
	isolatedRoot := t.TempDir()
	fallbackVision := vision.New(st.dir, isolatedRoot, st.db, st.blobs, nil, nil, nil, vision.Deps{})
	failIf(t, !fallbackVision.IsNSFWTag("nude") || !fallbackVision.IsNSFWTag("lingerie") || fallbackVision.IsNSFWTag("cumulus"), "baseline fallback vocabulary failed when nsfw_keywords.txt is absent")

	// Verify compressed zTXt PNG text chunk screening detects explicit prompt keywords.
	ztxtExplicitSHA := putPNGBlob(t, st.blobs, makeSyntheticPNGChunk(t, 64, 64, color.NRGBA{R: 50, G: 60, B: 70, A: 255}, color.NRGBA{R: 80, G: 90, B: 100, A: 255}, "masterpiece, pussy, uncensored", true))
	ztxtScan, err := st.visionSvc.ScanNSFW(ctx, auth.Access{}, contract.VisionNsfwScanInput{SHA256s: []string{ztxtExplicitSHA}})
	failIf(t, err != nil || ztxtScan.Results[ztxtExplicitSHA].Level != contract.SafetyExplicit, "expected compressed zTXt explicit PNG chunk to scan as SafetyExplicit, got %+v err=%v", ztxtScan, err)

	cleanSHA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 64, 64, color.NRGBA{R: 30, G: 80, B: 180, A: 255}, color.NRGBA{R: 40, G: 140, B: 210, A: 255}, "1girl, landscape"))
	explicitSHA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 64, 64, color.NRGBA{R: 50, G: 60, B: 70, A: 255}, color.NRGBA{R: 80, G: 90, B: 100, A: 255}, "masterpiece, pussy, uncensored"))
	decHide, err := st.visionSvc.MediaPolicyBlocked(ctx, auth.Access{}, cleanSHA, contract.MediaPolicyHide)
	mustOKf(t, err, "MediaPolicyBlocked hide: %v", err)
	failIf(t, !decHide.Blocked || !decHide.Blurred || decHide.Safety.Level != contract.SafetyUnknown || !decHide.Enqueued, "expected fail-closed SafetyUnknown under hide, got %+v", decHide)
	decBlur, err := st.visionSvc.MediaPolicyBlocked(ctx, auth.Access{}, explicitSHA, contract.MediaPolicyBlur)
	failIf(t, err != nil || decBlur.Blocked || !decBlur.Blurred || decBlur.Safety.Level != contract.SafetyUnknown, "expected fail-closed blurred SafetyUnknown under blur, got %+v err=%v", decBlur, err)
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
	failIf(t, sClean.Level != contract.SafetySafe || sExp.Level != contract.SafetyExplicit, "expected background scan safe/explicit, got clean=%+v explicit=%+v", sClean, sExp)
	palOut, err := st.visionSvc.RecomputePalette(ctx, auth.Access{}, contract.VisionPaletteRecomputeInput{SHA256: cleanSHA, ColorCount: 3})
	failIf(t, err != nil || len(palOut.Palettes) == 0 || len(palOut.Palettes[0].Swatches) == 0, "real vision_worker RecomputePalette failed: %+v err=%v", palOut, err)
	if _, err := st.visionSvc.Unload(ctx, auth.Access{}, contract.VisionUnloadInput{ModelKind: "all"}); err != nil {
		t.Fatalf("Unload: %v", err)
	}
	_ = st.vwClient.Close()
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
	failIf(t, afterCached.Level != contract.SafetyUnknown, "expected derived media_nsfw_cache to invalidate to SafetyUnknown on threshold change, got %+v", afterCached)
	failIf(t, afterManual.Level != contract.SafetySafe || afterManual.Source != contract.SafetySourceManual, "expected ClassUser manual override to survive threshold change, got %+v", afterManual)
	for _, rel := range []string{"pixai-tagger-v1.0/model_fp16.onnx", "pixai-tagger-v1.0/config.json", "u2net/u2net.onnx", "watermark/yolo11.onnx"} {
		p := filepath.Join(st.dir, "vision_models", filepath.FromSlash(rel))
		mustDo(t, store.CommitBytes(p, []byte("stub")))
	}
	mockClient := visionworker.New(visionworker.Options{PythonPath: "python3", VisionArgs: []string{mockWorkerPy}, CVArgs: []string{mockWorkerPy}, ShutdownGrace: time.Second, RPCTimeout: 5 * time.Second, CVTimeout: 5 * time.Second}, nil)
	defer func() { _ = mockClient.Close() }()
	mockVision := vision.New(st.dir, st.repoRoot, st.db, st.blobs, st.eng, st.cfg, mockClient, vision.Deps{})
	anOut, err := mockVision.Analyze(ctx, auth.Access{}, contract.VisionAnalyzeInput{SHA256: cleanSHA, PreferGPU: false})
	failIf(t, err != nil || !anOut.HasMask || len(anOut.AutoTags) < 2, "Analyze failed: %+v err=%v", anOut, err)
	confirmedRect := []contract.WatermarkRect{{X: 0.1, Y: 0.1, W: 0.2, H: 0.2, Confidence: 1.0}}
	if _, err := mockVision.UpdateWatermarks(ctx, auth.Access{}, contract.VisionWatermarkUpdateInput{SHA256: cleanSHA, Confirmed: confirmedRect}); err != nil {
		t.Fatalf("UpdateWatermarks: %v", err)
	}
	wmView, err := mockVision.DetectWatermarks(ctx, auth.Access{}, contract.VisionWatermarkDetectInput{SHA256: cleanSHA})
	failIf(t, err != nil || len(wmView.Confirmed) != 1 || len(wmView.Candidates) != 1, "DetectWatermarks should preserve confirmed rects and add candidates: %+v err=%v", wmView, err)
	ccOut, err := mockVision.ExtractCharacterColors(ctx, auth.Access{}, contract.VisionCharacterColorsInput{SHA256: cleanSHA})
	failIf(t, err != nil || len(ccOut.Colors) != 2 || ccOut.Colors[0].Hex != "#3366CC", "ExtractCharacterColors failed: %+v err=%v", ccOut, err)
	csvFile := filepath.Join(st.dir, "eval.csv")
	mustDo(t, os.WriteFile(csvFile, []byte("target,label\n"+cleanSHA+",0\n"+explicitSHA+",1\n"), 0o600))
	evalRep, err := mockVision.EvaluateNSFW(ctx, auth.Access{}, csvFile)
	failIf(t, err != nil || evalRep.TruePositives != 1 || evalRep.TrueNegatives != 1 || evalRep.Precision != 1.0 || evalRep.Recall != 1.0, "unexpected EvaluateNSFW report: %+v err=%v", evalRep, err)
}

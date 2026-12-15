package domains_core_test

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/domain/assets"
	"comfy-workbench/internal/domain/dictionary"
	"comfy-workbench/internal/domain/models"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"compress/zlib"
	"context"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"path/filepath"
	"testing"
	"time"
)

type testEnv struct {
	dir    string
	cfg    *config.Handle
	db     *store.DB
	blobs  *store.Blobs
	work   *work.Engine
	auth   *auth.Service
	cat    *catalog.Catalog
	dict   *dictionary.Service
	models *models.Service
	assets *assets.Service
	safety *stubSafetyEvaluator
}

type stubSafetyEvaluator struct {
	views   map[string]contract.SafetyView
	blocked map[string]bool
	failErr error
}

func (s *stubSafetyEvaluator) EvaluateAssetSafety(_ context.Context, sha string) (contract.SafetyView, error) {
	if s.failErr != nil {
		return contract.SafetyView{}, s.failErr
	}
	if v, ok := s.views[sha]; ok {
		return v, nil
	}
	return contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}, nil
}

func (s *stubSafetyEvaluator) EvaluateAssetsSafety(ctx context.Context, shas []string) (map[string]contract.SafetyView, error) {
	if s.failErr != nil {
		return nil, s.failErr
	}
	out := make(map[string]contract.SafetyView, len(shas))
	for _, sha := range shas {
		v, _ := s.EvaluateAssetSafety(ctx, sha)
		out[sha] = v
	}
	return out, nil
}

func (s *stubSafetyEvaluator) MediaPolicyBlocked(_ context.Context, sha string) (bool, contract.SafetyView, error) {
	if s.failErr != nil {
		return true, contract.SafetyView{}, s.failErr
	}
	v, ok := s.views[sha]
	if !ok {
		v = contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}
	}
	if b, has := s.blocked[sha]; has {
		return b, v, nil
	}
	return v.Level != contract.SafetySafe, v, nil
}

func (s *stubSafetyEvaluator) EnqueueSafetyScan(_ context.Context, _ string, _ string) error {
	return s.failErr
}

func must(t *testing.T, err error) {
	t.Helper()
	mustOK(t, err, err)
}

func newTestEnv(t *testing.T, httpClient *http.Client) *testEnv {
	t.Helper()
	dir := t.TempDir()
	repoRoot, _ := filepath.Abs(filepath.Join("..", "..", ".."))
	cfg, err := config.Load(dir)
	must(t, err)
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	must(t, err)
	schema, err := store.NewSchema(work.Schema(), auth.Schema(), dictionary.Schema(), models.Schema(), assets.Schema())
	must(t, err)
	db, wp, err := store.Open(filepath.Join(dir, "workbench.db"), schema, store.Limits{ReadPoolSize: 2})
	must(t, err)
	blobs, err := store.NewBlobs(dir)
	must(t, err)
	eng := work.New(db, wp, stream, cfg)
	cfg.BindCommitter(eng)
	authSvc := auth.New(db, eng, stream, cfg)
	cat := catalog.New(dir, eng, authSvc, cfg, stream)
	cat.RegisterSysOps()
	if httpClient == nil {
		httpClient = external.NewHTTP(external.PolicyExternal, external.HTTPOptions{RequestTimeout: 10 * time.Second})
	}
	secrets := map[string]string{"huggingface.token": "hf_unit_test_token"}
	safety := &stubSafetyEvaluator{views: map[string]contract.SafetyView{}, blocked: map[string]bool{}}
	dictSvc, err := dictionary.New(db, eng, cfg, dir, repoRoot)
	must(t, err)
	modelsSvc, err := models.New(db, eng, cfg, httpClient, models.SecretReaderFunc(func(k string) (string, error) {
		return secrets[k], nil
	}), models.Options{DataDir: dir, RepoRoot: repoRoot})
	must(t, err)
	assetsSvc, err := assets.New(db, eng, blobs, cfg, safety, assets.Options{DataDir: dir})
	must(t, err)
	authSvc.RegisterSnapshotter(contract.ResAsset, assetsSvc.Snapshotter())
	must(t, dictSvc.Register(cat))
	must(t, modelsSvc.Register(cat))
	must(t, assetsSvc.Register(cat))
	t.Cleanup(func() {
		authSvc.Close()
		_ = eng.Shutdown(context.Background())
		_ = db.Close()
		_ = wp.Close()
		_ = stream.Close()
	})
	return &testEnv{dir: dir, cfg: cfg, db: db, blobs: blobs, work: eng, auth: authSvc, cat: cat, dict: dictSvc, models: modelsSvc, assets: assetsSvc, safety: safety}
}

func callOp[Out any](t *testing.T, cat *catalog.Catalog, caller auth.Caller, op string, in any) Out {
	t.Helper()
	var rawIn json.RawMessage
	if in != nil {
		rawIn, _ = json.Marshal(in)
	}
	rawOut, err := cat.Dispatch(context.Background(), caller, "cli", op, rawIn)
	must(t, err)
	var out Out
	must(t, json.Unmarshal(rawOut, &out))
	return out
}

func buildPNGWithChunks(t *testing.T, w, h int, fill color.NRGBA, textChunks, ztxtChunks map[string]string) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetNRGBA(x, y, color.NRGBA{R: fill.R ^ uint8(x), G: fill.G ^ uint8(y), B: fill.B, A: 0xff})
		}
	}
	var base bytes.Buffer
	must(t, png.Encode(&base, img))
	src := base.Bytes()
	iendOffset := len(src) - 12
	var out bytes.Buffer
	out.Write(src[:iendOffset])
	writeChunk := func(cType string, payload []byte) {
		var lenBuf [4]byte
		binary.BigEndian.PutUint32(lenBuf[:], uint32(len(payload)))
		out.Write(lenBuf[:])
		out.WriteString(cType)
		out.Write(payload)
		crc := crc32.NewIEEE()
		_, _ = crc.Write([]byte(cType))
		_, _ = crc.Write(payload)
		binary.BigEndian.PutUint32(lenBuf[:], crc.Sum32())
		out.Write(lenBuf[:])
	}
	for k, v := range textChunks {
		writeChunk("tEXt", append(append([]byte(k), 0), []byte(v)...))
	}
	for k, v := range ztxtChunks {
		var zb bytes.Buffer
		zw := zlib.NewWriter(&zb)
		_, _ = zw.Write([]byte(v))
		_ = zw.Close()
		writeChunk("zTXt", append(append([]byte(k), 0, 0), zb.Bytes()...))
	}
	out.Write(src[iendOffset:])
	return out.Bytes()
}

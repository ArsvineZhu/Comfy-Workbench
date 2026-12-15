package catalog_test

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"path/filepath"
	"regexp"
	"sync/atomic"
	"testing"
	"time"
)

func TestHotReloadWorkSlotsAndFontFamilySanitization(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.Load(dir)
	mustOK(t, err, err)
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	mustOK(t, err, err)
	defer func() { _ = stream.Close() }()
	schema, err := store.NewSchema(work.Schema(), auth.Schema())
	mustOK(t, err, err)
	db, wp, err := store.Open(filepath.Join(dir, "sysops.db"), schema, store.Limits{ReadPoolSize: 2})
	mustOK(t, err, err)
	defer func() {
		_ = db.Close()
		_ = wp.Close()
	}()
	eng := work.New(db, wp, stream, cfg)
	defer func() { _ = eng.Shutdown(context.Background()) }()
	cfg.BindCommitter(eng)
	authSvc := auth.New(db, eng, stream, cfg)
	defer authSvc.Close()
	cat := catalog.New(dir, eng, authSvc, cfg, stream)
	cat.RegisterSysOps()

	var runningCount atomic.Int32
	releaseCh := make(chan struct{})
	eng.RegisterJob(work.JobKind{
		Name:   "test.gpu.hold",
		Domain: contract.DomainLocalGPU,
		Run: func(ctx context.Context, _ *work.Job) (any, error) {
			runningCount.Add(1)
			defer runningCount.Add(-1)
			select {
			case <-releaseCh:
				return nil, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		},
	})

	ctx := context.Background()
	_, err = eng.Enqueue(ctx, nil, work.EnqueueReq{Kind: "test.gpu.hold", Label: "GPU 1"})
	mustOK(t, err, err)
	_, err = eng.Enqueue(ctx, nil, work.EnqueueReq{Kind: "test.gpu.hold", Label: "GPU 2"})
	mustOK(t, err, err)

	for range 40 {
		if runningCount.Load() == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	time.Sleep(40 * time.Millisecond)
	failIf(t, runningCount.Load() != 1, "expected initial localGpu slot limit 1, got %d running", runningCount.Load())

	_, err = cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "config.set", json.RawMessage(`{"key":"work.slots.localGpu","value":2}`))
	mustOKf(t, err, "config.set work.slots.localGpu: %v", err)

	reachedTwo := false
	for range 80 {
		if runningCount.Load() == 2 {
			reachedTwo = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	close(releaseCh)
	failIf(t, !reachedTwo, "expected hot-updated work.slots.localGpu=2 to immediately dispatch second job")

	for _, tc := range []struct {
		file   string
		want   string
		wantOK bool
	}{
		{"JetBrainsMono-Regular.ttf", "JetBrainsMono", true},
		{"JetBrainsMono-BoldItalic.otf", "JetBrainsMono", true},
		{"Noto_Sans_Regular.ttc", "Noto_Sans", true},
		{"Inter-Medium.woff2", "Inter", true},
		{"CascadiaCode-VariableFont_wght.ttf", "CascadiaCode", true},
		{"Inter[wght].ttf", "", false},
		{"NotoSans.CJK-Bold.ttc", "", false},
		{"README.txt", "", false},
	} {
		got, ok := catalog.CleanFontFamilyName(tc.file)
		failIf(t, ok != tc.wantOK || got != tc.want, "CleanFontFamilyName(%q) = (%q, %v), want (%q, %v)", tc.file, got, ok, tc.want, tc.wantOK)
	}

	fontsRaw, err := cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "system.fonts", nil)
	mustOKf(t, err, "system.fonts: %v", err)
	var fontsOut catalog.SystemFontsOutput
	mustOK(t, json.Unmarshal(fontsRaw, &fontsOut), nil)
	reValid := regexp.MustCompile(`^[A-Za-z0-9 _-]+$`)
	seen := map[string]bool{}
	for _, fam := range fontsOut.Fonts {
		failIf(t, !reValid.MatchString(fam), "discovered font %q violates appearance.*FontFamily regex", fam)
		failIf(t, seen[fam], "duplicate font family %q returned by system.fonts", fam)
		seen[fam] = true
	}
}

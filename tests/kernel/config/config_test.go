package config_test

import (
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type recordingDiskCommitter struct {
	mu      sync.Mutex
	commits []recordedCommit
}

type recordedCommit struct {
	path   string
	data   []byte
	events []contract.StagedEvent
}

func (r *recordingDiskCommitter) CommitFile(_ context.Context, path string, data []byte, events ...contract.StagedEvent) error {
	if err := store.CommitBytes(path, data); err != nil {
		return err
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	evCopy := make([]contract.StagedEvent, len(events))
	copy(evCopy, events)
	r.mu.Lock()
	r.commits = append(r.commits, recordedCommit{path: path, data: cp, events: evCopy})
	r.mu.Unlock()
	return nil
}

func (r *recordingDiskCommitter) last() recordedCommit {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.commits[len(r.commits)-1]
}

func TestGeneratedRegistryDefaultsAndTypedSnapshots(t *testing.T) {
	descs := config.RegistryDescriptors()
	failIf(t, len(descs) != 134, "len(RegistryDescriptors()) = %d, want 134", len(descs))
	h, err := config.Load(t.TempDir())
	mustOKf(t, err, "Load empty dir: %v", err)
	prefs := h.Prefs()
	tuning := h.Tuning()
	failIf(t, prefs.Appearance.Locale != "zh-CN" || prefs.Appearance.Theme != "dark" || !prefs.Appearance.ShowTagTranslations, "unexpected appearance defaults: %+v", prefs.Appearance)
	failIf(t, prefs.Generation.RunWaitTimeout != 10*time.Minute || prefs.Generation.BatchProtectedThreshold != 16, "unexpected generation defaults: %+v", prefs.Generation)
	failIf(t, tuning.Studio.Preview.PaletteInterval != 160*time.Millisecond || prefs.Studio.ReferenceGallery.Limit != 24, "unexpected studio defaults: prefs=%+v tuning=%+v", prefs.Studio, tuning.Studio)
	failIf(t, prefs.Intelligence.Enabled || prefs.Intelligence.Model != "gpt-4o-mini" || prefs.Intelligence.Temperature != 0.2, "unexpected intelligence defaults: %+v", prefs.Intelligence)
	failIf(t, prefs.Compute.Local.Host != "127.0.0.1" || prefs.Compute.Local.Port != 8188, "unexpected compute.local defaults: %+v", prefs.Compute.Local)
	failIf(t, prefs.Compute.Stager.FreeReserveBytes != int64(8589934592), "FreeReserveBytes = %d, want 8589934592", prefs.Compute.Stager.FreeReserveBytes)
	if !slices.Equal(prefs.Compute.DefaultStageTiers, []string{"required", "styleLora", "characterLora"}) {
		t.Fatalf("DefaultStageTiers = %v", prefs.Compute.DefaultStageTiers)
	}
	failIf(t, prefs.Vision.Nsfw.ExplicitThreshold != 0.32 || prefs.Vision.Worker.IdleTimeout != 5*time.Minute, "unexpected vision defaults: %+v", prefs.Vision)
	failIf(t, prefs.Lora.Train.Resolution != 1024 || prefs.Lora.Cloud.LoraRoot != "/content/drive/MyDrive/ComfyUI_Cloud/lora", "unexpected lora defaults: %+v", prefs.Lora)
	failIf(t, prefs.Auth.Token.DefaultExpiry != 720*time.Hour || prefs.Ui.Gallery.PageSize != 80, "unexpected auth/ui preference defaults: expiry=%v pageSize=%d", prefs.Auth.Token.DefaultExpiry, prefs.Ui.Gallery.PageSize)
	failIf(t, tuning.Diag.Stream.MaxBytes != int64(10485760) || tuning.Diag.Stream.KeepFiles != 3, "unexpected diag.stream defaults: %+v", tuning.Diag.Stream)
	failIf(t, tuning.Work.Slots.LocalGpu != 1 || tuning.Work.Slots.Network != 4 || tuning.Work.ShutdownGrace != 10*time.Second, "unexpected work tuning defaults: %+v", tuning.Work)
	failIf(t, len(h.List()) != 134 || len(h.Descriptors()) != 134, "List/Descriptors length mismatch")
}

func TestLoadValidationErrorsIncludeFileAndKeyPath(t *testing.T) {
	cases := []struct {
		name     string
		fileName string
		content  string
		wantKey  string
	}{
		{name: "unknown leaf key in preferences.toml", fileName: "preferences.toml", content: "[appearance]\nnonExistentFlag = true\n", wantKey: "appearance.nonExistentFlag"},
		{name: "unknown section in preferences.toml", fileName: "preferences.toml", content: "[mysterySection]\nfoo = 1\n", wantKey: "mysterySection"},
		{name: "tuning key placed inside preferences.toml", fileName: "preferences.toml", content: "[diag.stream]\nmaxBytes = 20971520\n", wantKey: "diag.stream"},
		{name: "preferences key placed inside tuning.json", fileName: "tuning.json", content: `{"appearance": {"theme": "light"}}`, wantKey: "appearance"},
		{name: "unknown leaf key in tuning.json", fileName: "tuning.json", content: `{"diag": {"stream": {"unknownLimit": 10}}}`, wantKey: "diag.stream.unknownLimit"},
		{name: "wrong type float for int in preferences.toml", fileName: "preferences.toml", content: "[appearance]\nmonoFontSize = 14.5\n", wantKey: "appearance.monoFontSize"},
		{name: "wrong type string for int in tuning.json", fileName: "tuning.json", content: `{"store": {"readPoolSize": "four"}}`, wantKey: "store.readPoolSize"},
		{name: "invalid enum choice", fileName: "preferences.toml", content: "[appearance]\ntheme = \"cyberpunk\"\n", wantKey: "appearance.theme"},
		{name: "invalid stage profile enum", fileName: "preferences.toml", content: "[compute]\ndefaultStageProfile = \"unknown_profile\"\n", wantKey: "compute.defaultStageProfile"},
		{name: "invalid list choice in stage tiers", fileName: "preferences.toml", content: "[compute]\ndefaultStageTiers = [\"required\", \"bogusTier\"]\n", wantKey: "compute.defaultStageTiers"},
		{
			name:     "regex pattern mismatch",
			fileName: "preferences.toml",
			content:  "[intelligence]\nbaseUrl = \"ftp://invalid-scheme\"\n",
			wantKey:  "intelligence.baseUrl",
		},
		{name: "below minimum range", fileName: "preferences.toml", content: "[compute.local]\nport = 0\n", wantKey: "compute.local.port"},
		{name: "above maximum range", fileName: "preferences.toml", content: "[vision.nsfw]\nexplicitThreshold = 1.5\n", wantKey: "vision.nsfw.explicitThreshold"},
		{name: "duration out of range", fileName: "tuning.json", content: `{"work": {"shutdownGrace": "10ms"}}`, wantKey: "work.shutdownGrace"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			fullPath := filepath.Join(dir, tc.fileName)
			mustDoArg(t, os.WriteFile(fullPath, []byte(tc.content), 0o600), "write %s: %v", fullPath)
			_, err := config.Load(dir)
			failIf(t, err == nil, "expected Load to fail for %s", tc.name)
			if got := diag.CodeOf(err); got != contract.ErrValidation {
				t.Fatalf("CodeOf(err) = %q, want %q (err=%v)", got, contract.ErrValidation, err)
			}
			proj := diag.Project(context.Background(), err)
			failIf(t, proj.Params["file"] != fullPath, "proj.Params[file] = %v, want %q", proj.Params["file"], fullPath)
			failIf(t, proj.Params["key"] != tc.wantKey, "proj.Params[key] = %v, want %q (msg=%s)", proj.Params["key"], tc.wantKey, proj.Message)
			failIf(t, !strings.Contains(proj.Message, tc.fileName) || !strings.Contains(proj.Message, tc.wantKey), "proj.Message %q missing file %q or key %q", proj.Message, tc.fileName, tc.wantKey)
		})
	}
}

func TestSetResetPermissionsNonDefaultPersistenceAndRestartSemantics(t *testing.T) {
	dir := t.TempDir()
	h, err := config.Load(dir)
	mustOKf(t, err, "Load: %v", err)
	rec := &recordingDiskCommitter{}
	h.BindCommitter(rec)
	ctx := context.Background()
	out, err := h.Set(ctx, false, "appearance.theme", "light")
	mustOKf(t, err, "Set(token, appearance.theme): %v", err)
	failIf(t, out.Value != "light" || out.Effect != contract.EffectImmediate || out.PendingRestart, "unexpected outcome: %+v", out)
	failIf(t, h.Prefs().Appearance.Theme != "light", "Prefs().Appearance.Theme = %q, want light", h.Prefs().Appearance.Theme)
	last := rec.last()
	diskStr := string(last.data)
	failIf(t, !strings.Contains(diskStr, "light") || strings.Contains(diskStr, "zh-CN"), "preferences.toml should contain only non-default keys, got:\n%s", diskStr)
	failIf(t, len(last.events) != 1, "expected 1 staged event, got %d", len(last.events))
	cfgEv, ok := last.events[0].Event.(contract.EventConfigChanged)
	failIf(t, !ok || cfgEv.Key != "appearance.theme" || cfgEv.PendingRestart, "unexpected EventConfigChanged: %+v", last.events[0].Event)
	if _, err := h.Set(ctx, false, "diag.stream.maxBytes", 20971520); diag.CodeOf(err) != contract.ErrForbidden {
		t.Fatalf("Set(token, diag.stream.maxBytes) code = %q, want ErrForbidden", diag.CodeOf(err))
	}
	if _, err := h.Set(ctx, false, "auth.token.maxExpiry", "1000h"); diag.CodeOf(err) != contract.ErrForbidden {
		t.Fatalf("Set(token, auth.token.maxExpiry) code = %q, want ErrForbidden", diag.CodeOf(err))
	}
	if _, err := h.Reset(ctx, false, "diag.stream.maxBytes"); diag.CodeOf(err) != contract.ErrForbidden {
		t.Fatalf("Reset(token, diag.stream.maxBytes) code = %q, want ErrForbidden", diag.CodeOf(err))
	}
	portOut, err := h.Set(ctx, true, "compute.local.port", 9199)
	mustOKf(t, err, "Set(owner, compute.local.port): %v", err)
	failIf(t, !portOut.PendingRestart || portOut.Effect != contract.EffectRestart, "expected PendingRestart=true on EffectRestart key: %+v", portOut)
	failIf(t, h.Prefs().Compute.Local.Port != 8188, "active Prefs().Compute.Local.Port swapped prematurely to %d, want boot value 8188", h.Prefs().Compute.Local.Port)
	view, err := h.Get("compute.local.port")
	mustOKf(t, err, "Get(compute.local.port): %v", err)
	failIf(t, view.Value != 9199 || view.IsDefault || !view.PendingRestart, "unexpected Get view for pending restart key: %+v", view)
	if !slices.Equal(h.PendingRestart(), []string{"compute.local.port"}) {
		t.Fatalf("PendingRestart() = %v, want [compute.local.port]", h.PendingRestart())
	}
	if _, err := h.Set(ctx, true, "diag.stream.maxBytes", int64(20971520)); err != nil {
		t.Fatalf("Set(diag.stream.maxBytes): %v", err)
	}
	failIf(t, h.Tuning().Diag.Stream.MaxBytes != 20971520, "Tuning().Diag.Stream.MaxBytes = %d, want 20971520", h.Tuning().Diag.Stream.MaxBytes)
	if _, err := h.Set(ctx, true, "store.readPoolSize", 8); err != nil {
		t.Fatalf("Set(store.readPoolSize): %v", err)
	}
	failIf(t, h.Tuning().Store.ReadPoolSize != 4, "active Tuning().Store.ReadPoolSize swapped prematurely to %d, want 4", h.Tuning().Store.ReadPoolSize)
	if !slices.Equal(h.PendingRestart(), []string{"compute.local.port", "store.readPoolSize"}) {
		t.Fatalf("PendingRestart() = %v", h.PendingRestart())
	}
	restarted, err := config.Load(dir)
	mustOKf(t, err, "Load after simulated restart: %v", err)
	failIf(t, restarted.Prefs().Compute.Local.Port != 9199 || restarted.Prefs().Appearance.Theme != "light", "restarted Prefs did not load persisted values: port=%d theme=%s", restarted.Prefs().Compute.Local.Port, restarted.Prefs().Appearance.Theme)
	failIf(t, restarted.Tuning().Store.ReadPoolSize != 8 || restarted.Tuning().Diag.Stream.MaxBytes != 20971520, "restarted Tuning did not load persisted values: pool=%d maxBytes=%d", restarted.Tuning().Store.ReadPoolSize, restarted.Tuning().Diag.Stream.MaxBytes)
	failIf(t, len(restarted.PendingRestart()) != 0, "restarted PendingRestart() = %v, want empty", restarted.PendingRestart())
	resetOut, err := h.Reset(ctx, true, "compute.local.port")
	mustOKf(t, err, "Reset(compute.local.port): %v", err)
	failIf(t, resetOut.PendingRestart || resetOut.Value != 8188, "unexpected Reset outcome: %+v", resetOut)
	if !slices.Equal(h.PendingRestart(), []string{"store.readPoolSize"}) {
		t.Fatalf("PendingRestart() after Reset = %v, want [store.readPoolSize]", h.PendingRestart())
	}
}

func TestLockFreeConcurrentSnapshotsUnderRace(t *testing.T) {
	h, err := config.Load(t.TempDir())
	mustOKf(t, err, "Load: %v", err)
	ctx := context.Background()
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 100 {
				p := h.Prefs()
				tn := h.Tuning()
				errIf(t, p.Appearance.MonoFontSize < 8 || tn.Diag.Stream.KeepFiles < 0, "corrupted snapshot read")
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		themes := []string{"dark", "light", "system"}
		for i := range 30 {
			if _, err := h.Set(ctx, true, "appearance.theme", themes[i%len(themes)]); err != nil {
				t.Errorf("concurrent Set theme: %v", err)
			}
			if _, err := h.Set(ctx, true, "diag.stream.keepFiles", (i%5)+1); err != nil {
				t.Errorf("concurrent Set keepFiles: %v", err)
			}
		}
	}()
	wg.Wait()
}

func TestEveryRegisteredConfigKeyHasLiveProductionConsumer(t *testing.T) {
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	mustOKf(t, err, "resolve repo root: %v", err)

	type prodFile struct {
		rel  string
		body string
		isGo bool
	}
	var files []prodFile
	for _, dir := range []string{"cmd", "internal", "apps/desktop/src", "python"} {
		base := filepath.Join(repoRoot, filepath.FromSlash(dir))
		walkErr := filepath.WalkDir(base, func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			ext := filepath.Ext(path)
			if ext != ".go" && ext != ".ts" && ext != ".tsx" && ext != ".py" {
				return nil
			}
			rel, relErr := filepath.Rel(repoRoot, path)
			if relErr != nil {
				return relErr
			}
			slashRel := filepath.ToSlash(rel)
			if strings.HasPrefix(slashRel, "internal/config/") ||
				strings.HasPrefix(slashRel, "apps/desktop/src/infra/i18n/") ||
				strings.HasSuffix(slashRel, "_test.go") ||
				strings.Contains(slashRel, "/tests/") {
				return nil
			}
			raw, readErr := os.ReadFile(path)
			if readErr != nil {
				return readErr
			}
			files = append(files, prodFile{rel: slashRel, body: string(raw), isGo: ext == ".go"})
			return nil
		})
		mustOKf(t, walkErr, "walk %s: %v", dir, walkErr)
	}
	failIf(t, len(files) < 50, "expected >= 50 production source files, got %d", len(files))

	pascal := func(seg string) string {
		if seg == "" {
			return ""
		}
		return strings.ToUpper(seg[:1]) + seg[1:]
	}

	var deadKeys []string
	for _, desc := range config.RegistryDescriptors() {
		rawSegs := strings.Split(desc.Key, ".")
		parts := make([]string, 0, len(rawSegs))
		for _, s := range rawSegs {
			parts = append(parts, pascal(s))
		}
		leafSel := "." + parts[len(parts)-1]
		parentTok := parts[0]
		if len(parts) >= 2 {
			parentTok = parts[len(parts)-2]
		}
		quotedDouble := `"` + desc.Key + `"`
		quotedSingle := `'` + desc.Key + `'`

		matched := false
		for _, f := range files {
			if strings.Contains(f.body, quotedDouble) || strings.Contains(f.body, quotedSingle) {
				matched = true
				break
			}
			if f.isGo && strings.Contains(f.body, leafSel) && strings.Contains(f.body, parentTok) {
				matched = true
				break
			}
		}
		if !matched {
			deadKeys = append(deadKeys, desc.Key)
		}
	}
	if len(deadKeys) > 0 {
		t.Fatalf("found %d registered config keys with zero production consumers: %v", len(deadKeys), deadKeys)
	}
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func mustDoArg(t testing.TB, err error, format string, arg any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, arg, err)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}

func errIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Errorf(format, args...)
	}
}

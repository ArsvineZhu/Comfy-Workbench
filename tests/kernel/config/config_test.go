package config_test

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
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
	r.commits = append(r.commits, recordedCommit{
		path:   path,
		data:   cp,
		events: evCopy,
	})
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
	if len(descs) != 142 {
		t.Fatalf("len(RegistryDescriptors()) = %d, want 142", len(descs))
	}

	h, err := config.Load(t.TempDir())
	if err != nil {
		t.Fatalf("Load empty dir: %v", err)
	}

	prefs := h.Prefs()
	tuning := h.Tuning()

	if prefs.Appearance.Locale != "zh-CN" || prefs.Appearance.Theme != "dark" || !prefs.Appearance.ShowTagTranslations {
		t.Fatalf("unexpected appearance defaults: %+v", prefs.Appearance)
	}
	if prefs.Generation.RunWaitTimeout != 10*time.Minute || prefs.Generation.BatchProtectedThreshold != 16 {
		t.Fatalf("unexpected generation defaults: %+v", prefs.Generation)
	}
	if prefs.Studio.Preview.PaletteInterval != 160*time.Millisecond || prefs.Studio.ReferenceGallery.Limit != 24 {
		t.Fatalf("unexpected studio defaults: %+v", prefs.Studio)
	}
	if prefs.Intelligence.Enabled || prefs.Intelligence.Model != "gpt-4o-mini" || prefs.Intelligence.Temperature != 0.2 {
		t.Fatalf("unexpected intelligence defaults: %+v", prefs.Intelligence)
	}
	if prefs.Compute.Local.Host != "127.0.0.1" || prefs.Compute.Local.Port != 8188 {
		t.Fatalf("unexpected compute.local defaults: %+v", prefs.Compute.Local)
	}
	if prefs.Compute.Stager.FreeReserveBytes != int64(8589934592) {
		t.Fatalf("FreeReserveBytes = %d, want 8589934592", prefs.Compute.Stager.FreeReserveBytes)
	}
	if !slices.Equal(prefs.Compute.DefaultStageTiers, []string{"required", "styleLora", "characterLora"}) {
		t.Fatalf("DefaultStageTiers = %v", prefs.Compute.DefaultStageTiers)
	}
	if prefs.Vision.Nsfw.ExplicitThreshold != 0.32 || prefs.Vision.Worker.IdleTimeout != 5*time.Minute {
		t.Fatalf("unexpected vision defaults: %+v", prefs.Vision)
	}
	if prefs.Lora.Train.Resolution != 1024 || prefs.Lora.Cloud.LoraRoot != "/content/drive/MyDrive/ComfyUI_Cloud/lora" {
		t.Fatalf("unexpected lora defaults: %+v", prefs.Lora)
	}
	if prefs.Auth.Token.DefaultExpiry != 720*time.Hour || prefs.Ui.Gallery.PageSize != 80 {
		t.Fatalf("unexpected auth/ui preference defaults: expiry=%v pageSize=%d", prefs.Auth.Token.DefaultExpiry, prefs.Ui.Gallery.PageSize)
	}

	if tuning.Diag.Stream.MaxBytes != int64(10485760) || tuning.Diag.Stream.KeepFiles != 3 {
		t.Fatalf("unexpected diag.stream defaults: %+v", tuning.Diag.Stream)
	}
	if tuning.Work.Slots.LocalGpu != 1 || tuning.Work.Slots.Network != 4 || tuning.Work.ShutdownGrace != 10*time.Second {
		t.Fatalf("unexpected work tuning defaults: %+v", tuning.Work)
	}
	if len(h.List()) != 142 || len(h.Descriptors()) != 142 {
		t.Fatalf("List/Descriptors length mismatch")
	}
}

func TestLoadValidationErrorsIncludeFileAndKeyPath(t *testing.T) {
	cases := []struct {
		name     string
		fileName string
		content  string
		wantKey  string
	}{
		{
			name:     "unknown leaf key in preferences.toml",
			fileName: "preferences.toml",
			content:  "[appearance]\nnonExistentFlag = true\n",
			wantKey:  "appearance.nonExistentFlag",
		},
		{
			name:     "unknown section in preferences.toml",
			fileName: "preferences.toml",
			content:  "[mysterySection]\nfoo = 1\n",
			wantKey:  "mysterySection",
		},
		{
			name:     "tuning key placed inside preferences.toml",
			fileName: "preferences.toml",
			content:  "[diag.stream]\nmaxBytes = 20971520\n",
			wantKey:  "diag.stream",
		},
		{
			name:     "preferences key placed inside tuning.json",
			fileName: "tuning.json",
			content:  `{"appearance": {"theme": "light"}}`,
			wantKey:  "appearance",
		},
		{
			name:     "unknown leaf key in tuning.json",
			fileName: "tuning.json",
			content:  `{"diag": {"stream": {"unknownLimit": 10}}}`,
			wantKey:  "diag.stream.unknownLimit",
		},
		{
			name:     "wrong type float for int in preferences.toml",
			fileName: "preferences.toml",
			content:  "[appearance]\nmonoFontSize = 14.5\n",
			wantKey:  "appearance.monoFontSize",
		},
		{
			name:     "wrong type string for int in tuning.json",
			fileName: "tuning.json",
			content:  `{"store": {"readPoolSize": "four"}}`,
			wantKey:  "store.readPoolSize",
		},
		{
			name:     "invalid enum choice",
			fileName: "preferences.toml",
			content:  "[appearance]\ntheme = \"cyberpunk\"\n",
			wantKey:  "appearance.theme",
		},
		{
			name:     "regex pattern mismatch",
			fileName: "preferences.toml",
			content:  "[intelligence]\nbaseUrl = \"ftp://invalid-scheme\"\n",
			wantKey:  "intelligence.baseUrl",
		},
		{
			name:     "below minimum range",
			fileName: "preferences.toml",
			content:  "[compute.local]\nport = 0\n",
			wantKey:  "compute.local.port",
		},
		{
			name:     "above maximum range",
			fileName: "preferences.toml",
			content:  "[vision.nsfw]\nexplicitThreshold = 1.5\n",
			wantKey:  "vision.nsfw.explicitThreshold",
		},
		{
			name:     "duration out of range",
			fileName: "tuning.json",
			content:  `{"work": {"shutdownGrace": "10ms"}}`,
			wantKey:  "work.shutdownGrace",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			fullPath := filepath.Join(dir, tc.fileName)
			if err := os.WriteFile(fullPath, []byte(tc.content), 0o600); err != nil {
				t.Fatalf("write %s: %v", fullPath, err)
			}

			_, err := config.Load(dir)
			if err == nil {
				t.Fatalf("expected Load to fail for %s", tc.name)
			}
			if got := diag.CodeOf(err); got != contract.ErrValidation {
				t.Fatalf("CodeOf(err) = %q, want %q (err=%v)", got, contract.ErrValidation, err)
			}

			proj := diag.Project(context.Background(), err)
			if proj.Params["file"] != fullPath {
				t.Fatalf("proj.Params[file] = %v, want %q", proj.Params["file"], fullPath)
			}
			if proj.Params["key"] != tc.wantKey {
				t.Fatalf("proj.Params[key] = %v, want %q (msg=%s)", proj.Params["key"], tc.wantKey, proj.Message)
			}
			if !strings.Contains(proj.Message, tc.fileName) || !strings.Contains(proj.Message, tc.wantKey) {
				t.Fatalf("proj.Message %q missing file %q or key %q", proj.Message, tc.fileName, tc.wantKey)
			}
		})
	}
}

func TestSetResetPermissionsNonDefaultPersistenceAndRestartSemantics(t *testing.T) {
	dir := t.TempDir()
	h, err := config.Load(dir)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	rec := &recordingDiskCommitter{}
	h.BindCommitter(rec)
	ctx := context.Background()

	// Non-owner token caller CAN update AudienceToken preferences.
	out, err := h.Set(ctx, false, "appearance.theme", "light")
	if err != nil {
		t.Fatalf("Set(token, appearance.theme): %v", err)
	}
	if out.Value != "light" || out.Effect != contract.EffectImmediate || out.PendingRestart {
		t.Fatalf("unexpected outcome: %+v", out)
	}
	if h.Prefs().Appearance.Theme != "light" {
		t.Fatalf("Prefs().Appearance.Theme = %q, want light", h.Prefs().Appearance.Theme)
	}

	// Verify disk file contains ONLY the modified non-default key and emitted EventConfigChanged.
	last := rec.last()
	diskStr := string(last.data)
	if !strings.Contains(diskStr, "light") || strings.Contains(diskStr, "zh-CN") {
		t.Fatalf("preferences.toml should contain only non-default keys, got:\n%s", diskStr)
	}
	if len(last.events) != 1 {
		t.Fatalf("expected 1 staged event, got %d", len(last.events))
	}
	cfgEv, ok := last.events[0].Event.(contract.EventConfigChanged)
	if !ok || cfgEv.Key != "appearance.theme" || cfgEv.PendingRestart {
		t.Fatalf("unexpected EventConfigChanged: %+v", last.events[0].Event)
	}

	// Non-owner token caller MUST BE FORBIDDEN from CarrierTuning/AudienceInternal and AudienceOwner settings.
	if _, err := h.Set(ctx, false, "diag.stream.maxBytes", 20971520); diag.CodeOf(err) != contract.ErrForbidden {
		t.Fatalf("Set(token, diag.stream.maxBytes) code = %q, want ErrForbidden", diag.CodeOf(err))
	}
	if _, err := h.Set(ctx, false, "auth.token.maxExpiry", "1000h"); diag.CodeOf(err) != contract.ErrForbidden {
		t.Fatalf("Set(token, auth.token.maxExpiry) code = %q, want ErrForbidden", diag.CodeOf(err))
	}
	if _, err := h.Reset(ctx, false, "diag.stream.maxBytes"); diag.CodeOf(err) != contract.ErrForbidden {
		t.Fatalf("Reset(token, diag.stream.maxBytes) code = %q, want ErrForbidden", diag.CodeOf(err))
	}

	// Owner modifies EffectRestart settings: persisted to disk + PendingRestart(), WITHOUT swapping active snapshot!
	portOut, err := h.Set(ctx, true, "compute.local.port", 9199)
	if err != nil {
		t.Fatalf("Set(owner, compute.local.port): %v", err)
	}
	if !portOut.PendingRestart || portOut.Effect != contract.EffectRestart {
		t.Fatalf("expected PendingRestart=true on EffectRestart key: %+v", portOut)
	}
	if h.Prefs().Compute.Local.Port != 8188 {
		t.Fatalf("active Prefs().Compute.Local.Port swapped prematurely to %d, want boot value 8188", h.Prefs().Compute.Local.Port)
	}
	view, err := h.Get("compute.local.port")
	if err != nil {
		t.Fatalf("Get(compute.local.port): %v", err)
	}
	if view.Value != 9199 || view.IsDefault || !view.PendingRestart {
		t.Fatalf("unexpected Get view for pending restart key: %+v", view)
	}
	if !slices.Equal(h.PendingRestart(), []string{"compute.local.port"}) {
		t.Fatalf("PendingRestart() = %v, want [compute.local.port]", h.PendingRestart())
	}

	// Modify tuning immediate + restart keys as owner.
	if _, err := h.Set(ctx, true, "diag.stream.maxBytes", int64(20971520)); err != nil {
		t.Fatalf("Set(diag.stream.maxBytes): %v", err)
	}
	if h.Tuning().Diag.Stream.MaxBytes != 20971520 {
		t.Fatalf("Tuning().Diag.Stream.MaxBytes = %d, want 20971520", h.Tuning().Diag.Stream.MaxBytes)
	}
	if _, err := h.Set(ctx, true, "store.readPoolSize", 8); err != nil {
		t.Fatalf("Set(store.readPoolSize): %v", err)
	}
	if h.Tuning().Store.ReadPoolSize != 4 {
		t.Fatalf("active Tuning().Store.ReadPoolSize swapped prematurely to %d, want 4", h.Tuning().Store.ReadPoolSize)
	}
	if !slices.Equal(h.PendingRestart(), []string{"compute.local.port", "store.readPoolSize"}) {
		t.Fatalf("PendingRestart() = %v", h.PendingRestart())
	}

	// Fresh Load(dir) simulates host restart: picks up persisted 9199, "light", 20971520, and 8 with zero PendingRestart!
	restarted, err := config.Load(dir)
	if err != nil {
		t.Fatalf("Load after simulated restart: %v", err)
	}
	if restarted.Prefs().Compute.Local.Port != 9199 || restarted.Prefs().Appearance.Theme != "light" {
		t.Fatalf("restarted Prefs did not load persisted values: port=%d theme=%s",
			restarted.Prefs().Compute.Local.Port, restarted.Prefs().Appearance.Theme)
	}
	if restarted.Tuning().Store.ReadPoolSize != 8 || restarted.Tuning().Diag.Stream.MaxBytes != 20971520 {
		t.Fatalf("restarted Tuning did not load persisted values: pool=%d maxBytes=%d",
			restarted.Tuning().Store.ReadPoolSize, restarted.Tuning().Diag.Stream.MaxBytes)
	}
	if len(restarted.PendingRestart()) != 0 {
		t.Fatalf("restarted PendingRestart() = %v, want empty", restarted.PendingRestart())
	}

	// Resetting compute.local.port back to boot value (8188) on original handle clears it from PendingRestart.
	resetOut, err := h.Reset(ctx, true, "compute.local.port")
	if err != nil {
		t.Fatalf("Reset(compute.local.port): %v", err)
	}
	if resetOut.PendingRestart || resetOut.Value != 8188 {
		t.Fatalf("unexpected Reset outcome: %+v", resetOut)
	}
	if !slices.Equal(h.PendingRestart(), []string{"store.readPoolSize"}) {
		t.Fatalf("PendingRestart() after Reset = %v, want [store.readPoolSize]", h.PendingRestart())
	}
}

func TestLockFreeConcurrentSnapshotsUnderRace(t *testing.T) {
	h, err := config.Load(t.TempDir())
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	ctx := context.Background()

	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 100 {
				p := h.Prefs()
				tn := h.Tuning()
				if p.Appearance.MonoFontSize < 8 || tn.Diag.Stream.KeepFiles < 0 {
					t.Errorf("corrupted snapshot read")
				}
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

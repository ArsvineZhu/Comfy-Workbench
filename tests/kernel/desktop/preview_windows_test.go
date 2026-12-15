package desktop_test

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

func TestDesktopEphemeralPreviewRoutesAndWindowsBridgeBoot(t *testing.T) {
	ctx := context.Background()
	fakeRepo := t.TempDir()
	mustDoFmt(t, os.MkdirAll(filepath.Join(fakeRepo, "workflows"), 0o755), "mkdir workflows: %v")
	embeddedColab := filepath.Join(fakeRepo, "runtime", "python", "Scripts", "colab.exe")
	mustDoFmt(t, os.MkdirAll(filepath.Dir(embeddedColab), 0o755), "mkdir Scripts: %v")
	mustDoFmt(t, os.WriteFile(embeddedColab, []byte("colab"), 0o755), "write colab.exe: %v")

	bridge := host.NewDesktopBridge(ctx, host.DesktopConfig{
		DataDir:  filepath.Join(t.TempDir(), "data"),
		RepoRoot: fakeRepo,
	})
	defer bridge.Close()

	boot := bridge.BootStatus(ctx)
	failIf(t, boot.Status.Kind != contract.HostReady || boot.BootError != nil, "expected ready bridge boot with fake Windows Colab layout, got %+v", boot)

	staticFS := fstest.MapFS{"index.html": {Data: []byte("<!doctype html><div>ok</div>")}}
	handler := host.NewAssetHandler(staticFS, bridge)

	for _, path := range []string{
		"/_wb/media/preview/preview-run42-1",
		"/_wb/media/blob/preview:preview-run42-1",
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		failIf(t, rec.Code != http.StatusNotFound, "GET %s: expected 404 for unknown ephemeral preview, got %d", path, rec.Code)
		failIf(t, rec.Header().Get("Cache-Control") != "no-store", "GET %s: expected Cache-Control: no-store, got %q", path, rec.Header().Get("Cache-Control"))
		failIf(t, rec.Header().Get("X-Content-Type-Options") != "nosniff", "GET %s: missing nosniff", path)
	}

	postRec := httptest.NewRecorder()
	handler.ServeHTTP(postRec, httptest.NewRequest(http.MethodPost, "/_wb/media/preview/preview-run42-1", nil))
	failIf(t, postRec.Code != http.StatusMethodNotAllowed || postRec.Header().Get("Cache-Control") != "no-store", "POST preview: expected 405 no-store, got %d %v", postRec.Code, postRec.Header())

	statusRaw, err := bridge.Dispatch(ctx, "compute.status", "{}")
	failIf(t, err != nil || !strings.Contains(string(statusRaw), `"local"`), "compute.status dispatch failed: %v %s", err, string(statusRaw))
}

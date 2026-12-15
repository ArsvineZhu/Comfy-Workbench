package desktop_test

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/assets"
	"comfy-workbench/internal/host"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func encodeSolidPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 8, 8))
	for y := range 8 {
		for x := range 8 {
			img.SetNRGBA(x, y, color.NRGBA{R: 0x22, G: 0x88, B: 0xdd, A: 0xff})
		}
	}
	var buf bytes.Buffer
	mustDoFmt(t, png.Encode(&buf, img), "encode png: %v")
	return buf.Bytes()
}

func TestDesktopBridgeDispatchBootFailureAndAssetHandlerFailClosed(t *testing.T) {
	ctx := context.Background()
	blockedFile := filepath.Join(t.TempDir(), "not-a-dir")
	mustDoFmt(t, os.WriteFile(blockedFile, []byte("x"), 0o600), "write blocked path: %v")
	failedBridge := host.NewDesktopBridge(ctx, host.DesktopConfig{DataDir: blockedFile})
	defer failedBridge.Close()
	failedBoot := failedBridge.BootStatus(ctx)
	failIf(t, failedBoot.Status.Kind != contract.HostFailed || failedBoot.BootError == nil || failedBoot.Status.Error == nil, "expected failed boot status with bootError, got %+v", failedBoot)
	if _, err := failedBridge.Dispatch(ctx, "status", "{}"); err == nil {
		t.Fatal("expected Dispatch on failed bridge to return boot error")
	} else {
		var apiErr contract.APIError
		failIf(t, !errors.As(err, &apiErr) || apiErr.Code != failedBoot.BootError.Code, "expected forwarded boot APIError %q, got %v", failedBoot.BootError.Code, err)
		var marshaled contract.APIError
		if uErr := json.Unmarshal(failedBridge.MarshalError(err), &marshaled); uErr != nil || marshaled.Code != apiErr.Code {
			t.Fatalf("MarshalError roundtrip failed: %v %+v", uErr, marshaled)
		}
	}
	failedHandler := host.NewAssetHandler(fstest.MapFS{"index.html": {Data: []byte("<html>ok</html>")}}, failedBridge)
	rec503 := httptest.NewRecorder()
	failedHandler.ServeHTTP(rec503, httptest.NewRequest(http.MethodGet, "/_wb/media/blob/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", nil))
	failIf(t, rec503.Code != http.StatusServiceUnavailable || rec503.Header().Get("X-Content-Type-Options") != "nosniff", "expected 503 nosniff on failed bridge media read, got %d %v", rec503.Code, rec503.Header())
	dataDir := filepath.Join(t.TempDir(), "data")
	bridge := host.NewDesktopBridge(ctx, host.DesktopConfig{DataDir: dataDir})
	defer bridge.Close()
	readyBoot := bridge.BootStatus(ctx)
	failIf(t, readyBoot.Status.Kind != contract.HostReady || readyBoot.BootError != nil, "expected ready boot status, got %+v", readyBoot)
	failIf(t, !strings.HasPrefix(bridge.SingleInstanceID(), "comfy-workbench.desktop.") || bridge.HasActiveJobs(), "unexpected single-instance id %q or active jobs", bridge.SingleInstanceID())
	if rawStatus, err := bridge.Dispatch(ctx, "status", ""); err != nil || !strings.Contains(string(rawStatus), `"ready"`) {
		t.Fatalf("Dispatch(status) failed: %v %s", err, string(rawStatus))
	}
	bridge.BindDialogs(
		func(opts contract.FileDialogOpts) ([]string, error) { return []string{"/tmp/" + opts.Title}, nil },
		func(title string) (string, error) { return "/dir/" + title, nil },
	)
	if files, err := bridge.PickFiles(contract.FileDialogOpts{Title: "a.png"}); err != nil || len(files) != 1 || files[0] != "/tmp/a.png" {
		t.Fatalf("PickFiles unexpected: %v %v", files, err)
	}
	if dir, err := bridge.PickDirectory("out"); err != nil || dir != "/dir/out" {
		t.Fatalf("PickDirectory unexpected: %q %v", dir, err)
	}
	eventsCh := make(chan string, 8)
	pumpCtx, cancelPump := context.WithCancel(ctx)
	defer cancelPump()
	bridge.StartEventPump(pumpCtx, func(name string, _ any) {
		select {
		case eventsCh <- name:
		default:
		}
	})
	pngBytes := encodeSolidPNG(t)
	upIn, _ := json.Marshal(assets.UploadAssetInput{DataB64: base64.StdEncoding.EncodeToString(pngBytes), SourceName: "dot.png"})
	upRaw, err := bridge.Dispatch(ctx, "assets.upload", string(upIn))
	mustOKf(t, err, "Dispatch(assets.upload) failed: %v", err)
	var detail contract.AssetDetail
	if err := json.Unmarshal(upRaw, &detail); err != nil || detail.Summary.SHA256 == "" {
		t.Fatalf("unmarshal uploaded asset: %v %+v", err, detail)
	}
	sha := detail.Summary.SHA256
	maskDir := filepath.Join(dataDir, "assets", "masks")
	if err := os.MkdirAll(maskDir, 0o755); err != nil || os.WriteFile(filepath.Join(maskDir, sha+".png"), pngBytes, 0o600) != nil {
		t.Fatalf("seed mask png failed")
	}
	select {
	case evName := <-eventsCh:
		failIf(t, evName != "workbench:event", "unexpected event name %q", evName)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for workbench:event from StartEventPump")
	}
	staticFS := fstest.MapFS{"index.html": {Data: []byte("<!doctype html><div id='app'>spa</div>")}, "assets/app.js": {Data: []byte("console.log('ok');")}}
	handler := host.NewAssetHandler(staticFS, bridge)
	for _, tc := range []struct {
		method, path,
		wantCache string
		wantStatus int
	}{
		{http.MethodGet, "/_wb/media/blob/" + sha, "private, max-age=31536000, immutable", http.StatusOK},
		{http.MethodGet, "/_wb/media/original/" + sha, "private, max-age=31536000, immutable", http.StatusOK},
		{http.MethodGet, "/_wb/media/thumb/" + sha, "private, max-age=31536000, immutable", http.StatusOK},
		{http.MethodGet, "/_wb/media/mask/" + sha, "private, no-cache", http.StatusOK},
		{http.MethodHead, "/_wb/media/blob/" + sha, "private, max-age=31536000, immutable", http.StatusOK},
		{http.MethodPost, "/_wb/media/blob/" + sha, "no-store", http.StatusMethodNotAllowed},
		{http.MethodGet, "/_wb/media/unknown/" + sha, "no-store", http.StatusNotFound},
		{http.MethodGet, "/_wb/media/blob/..%2Fsecret", "no-store", http.StatusNotFound},
		{http.MethodGet, "/_wb/media/blob/ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "no-store", http.StatusNotFound},
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		failIf(t, rec.Code != tc.wantStatus, "%s %s: status=%d want=%d body=%s", tc.method, tc.path, rec.Code, tc.wantStatus, rec.Body.String())
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" ||
			rec.Header().Get("Cross-Origin-Resource-Policy") != "same-origin" ||
			rec.Header().Get("Content-Security-Policy") != "default-src 'none'; sandbox" ||
			rec.Header().Get("Cache-Control") != tc.wantCache {
			t.Fatalf("%s %s: unexpected fail-closed headers: %v", tc.method, tc.path, rec.Header())
		}
		failIf(t, tc.method == http.MethodHead && rec.Body.Len() != 0, "HEAD %s expected empty body, got %d bytes", tc.path, rec.Body.Len())
	}
	jsRec := httptest.NewRecorder()
	handler.ServeHTTP(jsRec, httptest.NewRequest(http.MethodGet, "/assets/app.js", nil))
	failIf(t, jsRec.Code != http.StatusOK || !strings.Contains(jsRec.Body.String(), "console.log('ok')") || strings.Contains(jsRec.Header().Get("Content-Type"), "text/html"), "static JS asset failed: %d ct=%q body=%q", jsRec.Code, jsRec.Header().Get("Content-Type"), jsRec.Body.String())
	spaRec := httptest.NewRecorder()
	handler.ServeHTTP(spaRec, httptest.NewRequest(http.MethodGet, "/studio/scene-1", nil))
	failIf(t, spaRec.Code != http.StatusOK || !strings.Contains(spaRec.Body.String(), "spa") || spaRec.Header().Get("X-Content-Type-Options") != "nosniff", "SPA fallback failed: %d %s", spaRec.Code, spaRec.Body.String())
	cmd := exec.CommandContext(ctx, "go", "run", "../../../cmd/desktop", "--self-check", "--data-dir", filepath.Join(t.TempDir(), "selfcheck"))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("cmd/desktop --self-check failed: %v\n%s", err, string(out))
	}
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func mustDoFmt(t testing.TB, err error, format string) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, err)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}

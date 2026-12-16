package host

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"testing/fstest"
	"time"
)

const fallbackIndexHTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Comfy Workbench</title></head><body><div id="root"></div></body></html>`

type DesktopConfig struct {
	DataDir             string
	LocalConfigPath     string
	RepoRoot            string
	DistDir             string
	WebviewUserDataPath string
	WebviewArgs         string
	Background          bool
	SelfCheck           bool
}

type BootStatusView struct {
	Status    contract.HostStatus `json:"status"`
	BootError *contract.APIError  `json:"bootError,omitempty"`
}

type DesktopBridge struct {
	dataDir     string
	host        *Host
	bootErr     *contract.APIError
	mu          sync.RWMutex
	pickFilesFn func(contract.FileDialogOpts) ([]string, error)
	pickDirFn   func(string) (string, error)
	pumpCancel  context.CancelFunc
	pumpWG      sync.WaitGroup
	closeOnce   sync.Once
}

func NewDesktopBridge(ctx context.Context, cfg DesktopConfig) *DesktopBridge {
	dir, err := external.ResolveDataDir(cfg.DataDir, cfg.LocalConfigPath)
	if err != nil {
		dir = strings.TrimSpace(cfg.DataDir)
	}
	h, startErr := Start(ctx, Options{
		DataDir:         cfg.DataDir,
		LocalConfigPath: cfg.LocalConfigPath,
		RepoRoot:        cfg.RepoRoot,
	})
	if startErr != nil {
		apiErr := projectDesktopError(ctx, startErr)
		return &DesktopBridge{dataDir: dir, bootErr: &apiErr}
	}
	if h.DataDir() != "" {
		dir = h.DataDir()
	}
	return &DesktopBridge{dataDir: dir, host: h}
}

func projectDesktopError(ctx context.Context, err error) contract.APIError {
	var apiErr contract.APIError
	if !errors.As(err, &apiErr) {
		apiErr = diag.Project(ctx, err)
	}
	if apiErr.Code == "" {
		apiErr.Code = contract.ErrInternal
	}
	return apiErr
}

func (b *DesktopBridge) SingleInstanceID() string {
	sum := sha256.Sum256([]byte(filepath.Clean(strings.ToLower(strings.TrimSpace(b.dataDir)))))
	return "comfy-workbench.desktop." + hex.EncodeToString(sum[:6])
}

func (b *DesktopBridge) BindDialogs(pickFiles func(contract.FileDialogOpts) ([]string, error), pickDir func(string) (string, error)) {
	b.mu.Lock()
	b.pickFilesFn = pickFiles
	b.pickDirFn = pickDir
	b.mu.Unlock()
}

func (b *DesktopBridge) BootStatus(ctx context.Context) BootStatusView {
	apiErr := b.fallbackBootError()
	if b.host != nil {
		st, err := b.host.Status(ctx)
		if err == nil {
			return BootStatusView{Status: st}
		}
		apiErr = projectDesktopError(ctx, err)
	}
	return BootStatusView{
		Status: contract.HostStatus{
			Kind:    contract.HostFailed,
			Build:   contract.Build,
			DataDir: b.dataDir,
			Error:   &apiErr,
		},
		BootError: &apiErr,
	}
}

func (b *DesktopBridge) Dispatch(ctx context.Context, name string, rawInput string) (json.RawMessage, error) {
	if b.host == nil {
		return nil, b.fallbackBootError()
	}
	payload := json.RawMessage("{}")
	if trimmed := strings.TrimSpace(rawInput); trimmed != "" {
		payload = json.RawMessage(trimmed)
	}
	out, err := b.host.Catalog().Dispatch(diag.WithTrace(ctx, diag.NewTrace()), auth.OwnerCaller(), "ui", strings.TrimSpace(name), payload)
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(out)) == 0 {
		return json.RawMessage("null"), nil
	}
	return out, nil
}

func (b *DesktopBridge) PickFiles(opts contract.FileDialogOpts) ([]string, error) {
	b.mu.RLock()
	fn := b.pickFilesFn
	b.mu.RUnlock()
	if fn == nil {
		return []string{}, nil
	}
	paths, err := fn(opts)
	if err != nil {
		return nil, projectDesktopError(context.Background(), err)
	}
	return append([]string{}, paths...), nil
}

func (b *DesktopBridge) PickDirectory(title string) (string, error) {
	b.mu.RLock()
	fn := b.pickDirFn
	b.mu.RUnlock()
	if fn == nil {
		return "", nil
	}
	dir, err := fn(title)
	if err != nil {
		return "", projectDesktopError(context.Background(), err)
	}
	return dir, nil
}

func (b *DesktopBridge) ReadMedia(ctx context.Context, variant contract.MediaVariant, sha string) (io.ReadCloser, string, error) {
	if b.host == nil {
		return nil, "", b.fallbackBootError()
	}
	return b.host.Catalog().ReadMedia(diag.WithTrace(ctx, diag.NewTrace()), auth.OwnerCaller(), "ui", variant, sha)
}

func (b *DesktopBridge) HasActiveJobs() bool {
	return b.host != nil && b.host.Work() != nil && b.host.Work().HasActiveJobs()
}

func (b *DesktopBridge) MarshalError(err error) []byte {
	if err == nil {
		return nil
	}
	raw, mErr := json.Marshal(projectDesktopError(context.Background(), err))
	if mErr != nil {
		return nil
	}
	return raw
}

func (b *DesktopBridge) StartEventPump(parent context.Context, emit func(name string, payload any)) {
	if b.host == nil || emit == nil {
		return
	}
	pumpCtx, cancel := context.WithCancel(parent)
	b.mu.Lock()
	prev := b.pumpCancel
	b.pumpCancel = cancel
	b.mu.Unlock()
	if prev != nil {
		prev()
	}
	if ch, err := b.host.Catalog().Subscribe(pumpCtx, auth.OwnerCaller(), "ui", 0); err == nil {
		b.pumpWG.Add(1)
		go func() {
			defer b.pumpWG.Done()
			for ev := range ch {
				emit("workbench:event", ev)
			}
		}()
	}
}

func (b *DesktopBridge) Close() {
	b.closeOnce.Do(func() {
		b.mu.Lock()
		cancel := b.pumpCancel
		b.pumpCancel = nil
		b.mu.Unlock()
		if cancel != nil {
			cancel()
		}
		b.pumpWG.Wait()
		if b.host != nil {
			shutCtx, shutCancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer shutCancel()
			_ = b.host.Shutdown(shutCtx)
		}
	})
}

func (b *DesktopBridge) fallbackBootError() contract.APIError {
	if b.bootErr != nil {
		return *b.bootErr
	}
	return contract.APIError{Code: contract.ErrHostBoot, Message: "workbench host failed to initialize"}
}

func ResolveStaticFS(cfg DesktopConfig) fs.FS {
	dirs := []string{
		cfg.DistDir,
		filepath.Join(cfg.RepoRoot, "apps", "desktop", "dist"),
		filepath.Join("apps", "desktop", "dist"),
	}
	if exe, err := os.Executable(); err == nil {
		d := filepath.Dir(exe)
		dirs = append([]string{cfg.DistDir, filepath.Join(d, "dist"), filepath.Join(d, "apps", "desktop", "dist")}, dirs[1:]...)
	}
	for _, dir := range dirs {
		if d := strings.TrimSpace(dir); d != "" {
			if st, err := os.Stat(filepath.Join(d, "index.html")); err == nil && !st.IsDir() {
				return os.DirFS(d)
			}
		}
	}
	return fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte(fallbackIndexHTML), Mode: 0o644}}
}

func NewAssetHandler(staticFS fs.FS, bridge *DesktopBridge) http.Handler {
	fileServer := http.FileServerFS(staticFS)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		if variant, mediaID, matched, ok := parseMediaPath(r.URL.Path); matched {
			w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				w.Header().Set("Allow", "GET, HEAD")
				w.Header().Set("Cache-Control", "no-store")
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			if !ok {
				w.Header().Set("Cache-Control", "no-store")
				http.NotFound(w, r)
				return
			}
			if bridge == nil {
				w.Header().Set("Cache-Control", "no-store")
				http.Error(w, "workbench host unavailable", http.StatusServiceUnavailable)
				return
			}
			rc, mimeType, err := bridge.ReadMedia(r.Context(), variant, mediaID)
			if err != nil {
				w.Header().Set("Cache-Control", "no-store")
				http.Error(w, err.Error(), statusForMediaError(err))
				return
			}
			defer func() { _ = rc.Close() }()
			cacheHdr := "private, max-age=31536000, immutable"
			switch variant {
			case contract.MediaMask:
				cacheHdr = "private, no-cache"
			case contract.MediaPreview:
				cacheHdr = "no-store"
			default:
			}
			w.Header().Set("Content-Type", mimeType)
			w.Header().Set("Cache-Control", cacheHdr)
			if r.Method == http.MethodGet {
				_, _ = io.Copy(w, rc)
			}
			return
		}
		clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if clean != "" && clean != "." {
			if st, err := fs.Stat(staticFS, clean); err == nil && !st.IsDir() {
				fileServer.ServeHTTP(w, r)
				return
			}
		}
		if indexBytes, err := fs.ReadFile(staticFS, "index.html"); err == nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			if r.Method != http.MethodHead {
				_, _ = w.Write(indexBytes)
			}
			return
		}
		http.NotFound(w, r)
	})
}

func parseMediaPath(rawPath string) (contract.MediaVariant, string, bool, bool) {
	rest, ok := strings.CutPrefix(rawPath, "/_wb/media/")
	if !ok {
		if rest, ok = strings.CutPrefix(rawPath, "/media/"); !ok {
			return "", "", false, false
		}
	}
	rawVariant, rawID, hasSlash := strings.Cut(rest, "/")
	decodedID, err := url.PathUnescape(rawID)
	if !hasSlash || rawVariant == "" || err != nil || decodedID == "" || strings.Contains(decodedID, "..") || strings.ContainsAny(decodedID, `/\`) {
		return "", "", true, false
	}
	variantMap := map[string]contract.MediaVariant{
		"blob":     contract.MediaBlob,
		"original": contract.MediaBlob,
		"thumb":    contract.MediaThumb,
		"mask":     contract.MediaMask,
		"preview":  contract.MediaPreview,
	}
	v, valid := variantMap[rawVariant]
	if !valid {
		return "", "", true, false
	}
	if v == contract.MediaPreview {
		decodedID = strings.TrimSpace(strings.TrimPrefix(decodedID, "preview:"))
		return contract.MediaPreview, decodedID, true, decodedID != ""
	}
	if previewToken, isPreview := strings.CutPrefix(decodedID, "preview:"); isPreview {
		previewToken = strings.TrimSpace(previewToken)
		return contract.MediaPreview, previewToken, true, previewToken != ""
	}
	return v, decodedID, true, true
}

var mediaErrorStatus = map[contract.ErrorCode]int{
	contract.ErrNotFound:           http.StatusNotFound,
	contract.ErrValidation:         http.StatusBadRequest,
	contract.ErrUnauthorized:       http.StatusForbidden,
	contract.ErrForbidden:          http.StatusForbidden,
	contract.ErrGrantRequired:      http.StatusForbidden,
	contract.ErrDataDirLocked:      http.StatusServiceUnavailable,
	contract.ErrDataDirUnusable:    http.StatusServiceUnavailable,
	contract.ErrDataSchemaMismatch: http.StatusServiceUnavailable,
	contract.ErrHostBoot:           http.StatusServiceUnavailable,
}

func statusForMediaError(err error) int {
	var apiErr contract.APIError
	if errors.As(err, &apiErr) && mediaErrorStatus[apiErr.Code] != 0 {
		return mediaErrorStatus[apiErr.Code]
	}
	return http.StatusInternalServerError
}

package host

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"sync"
)

type Runtime struct {
	DataDir                    string
	LocalConfigPath            string
	DB                         *store.DB
	WritePool                  *store.WritePool
	Blobs                      *store.Blobs
	Stream                     *diag.Stream
	Config                     *config.Handle
	Work                       *work.Engine
	Auth                       *auth.Service
	Catalog                    *catalog.Catalog
	Keyring                    *external.Keyring
	LoopbackHTTP, ExternalHTTP *http.Client
	closers                    []func(context.Context) error
}

func (rt *Runtime) AddCloser(fn func(context.Context) error) {
	if fn != nil {
		rt.closers = append(rt.closers, fn)
	}
}

type DomainModule interface {
	SchemaFragments() []store.Fragment
	Wire(rt *Runtime) error
}

type Options struct {
	DataDir, LocalConfigPath, RepoRoot string
	EphemeralSecrets                   bool
	Modules                            []DomainModule
	Screenshot                         catalog.ScreenshotFunc
}

type Host struct {
	rt          *Runtime
	lock        io.Closer
	pipeLn      net.Listener
	pipePath    string
	serveCtx    context.Context
	serveCancel context.CancelFunc
	serveWG     sync.WaitGroup
	closeOnce   sync.Once
	closeErr    error
}

func (h *Host) DataDir() string { return h.rt.DataDir }

func (h *Host) PipePath() string { return h.pipePath }

func (h *Host) Runtime() *Runtime { return h.rt }

func (h *Host) Catalog() *catalog.Catalog { return h.rt.Catalog }

func (h *Host) Auth() *auth.Service { return h.rt.Auth }

func (h *Host) Work() *work.Engine { return h.rt.Work }

func (h *Host) Config() *config.Handle { return h.rt.Config }

func (h *Host) Stream() *diag.Stream { return h.rt.Stream }

func (h *Host) Status(ctx context.Context) (contract.HostStatus, error) {
	var st contract.HostStatus
	raw, err := h.Catalog().Dispatch(ctx, auth.OwnerCaller(), "ui", "status", nil)
	if err != nil {
		return contract.HostStatus{Kind: contract.HostFailed, Build: contract.Build}, err
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return st, err
	}
	if h.rt != nil && h.rt.Config != nil {
		tun := h.rt.Config.Tuning()
		st.UITuning = &contract.UITuningView{
			PaletteIntervalMs:         int(tun.Studio.Preview.PaletteInterval.Milliseconds()),
			SampleSide:                tun.Studio.Preview.SampleSide,
			HueFamilies:               tun.Studio.Preview.HueFamilies,
			PreviewMaxColors:          tun.Studio.Preview.MaxColors,
			JobLogMaxLines:            tun.Ui.JobLog.MaxLines,
			SubjectCanvasMaxPreviewPx: tun.Ui.SubjectCanvas.MaxPreviewDim,
			LoraGroupChipLimit:        tun.Ui.Lora.GroupChipLimit,
			LoraFlatChipLimit:         tun.Ui.Lora.FlatChipLimit,
		}
	}
	return st, nil
}

func (h *Host) Shutdown(ctx context.Context) error {
	h.closeOnce.Do(func() {
		if h.pipeLn != nil {
			_ = h.pipeLn.Close()
		}
		if h.serveCancel != nil {
			h.serveCancel()
		}
		h.serveWG.Wait()
		if rt := h.Runtime(); rt != nil {
			hadActive := h.Work() != nil && h.Work().HasActiveJobs()
			pendingRestart := 0
			if h.Config() != nil {
				pendingRestart = len(h.Config().PendingRestart())
			}
			if h.Work() != nil {
				_ = h.Work().Shutdown(ctx)
			}
			for i := len(rt.closers) - 1; i >= 0; i-- {
				_ = rt.closers[i](ctx)
			}
			if h.Auth() != nil {
				h.Auth().Close()
			}
			for _, cli := range []*http.Client{rt.LoopbackHTTP, rt.ExternalHTTP} {
				if cli != nil {
					cli.CloseIdleConnections()
				}
			}
			if rt.DB != nil {
				_ = rt.DB.Close()
			}
			if rt.WritePool != nil {
				_ = rt.WritePool.Close()
			}
			if h.Stream() != nil {
				h.Stream().Info(ctx, "host.shutdown", map[string]any{"dataDir": rt.DataDir, "hadActiveJobs": hadActive, "pendingRestart": pendingRestart})
				_ = h.Stream().Close()
			}
		}
		if h.lock != nil {
			_ = h.lock.Close()
		}
	})
	return h.closeErr
}

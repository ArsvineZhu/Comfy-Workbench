package host

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"sync"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
)

type Runtime struct {
	DataDir      string
	DB           *store.DB
	WritePool    *store.WritePool
	Blobs        *store.Blobs
	Stream       *diag.Stream
	Config       *config.Handle
	Work         *work.Engine
	Auth         *auth.Service
	Catalog      *catalog.Catalog
	Keyring      *external.Keyring
	LoopbackHTTP *http.Client
	ExternalHTTP *http.Client
}

type DomainModule interface {
	SchemaFragments() []store.Fragment
	Wire(rt *Runtime) error
}

type Options struct {
	DataDir          string
	LocalConfigPath  string
	EphemeralSecrets bool
	Modules          []DomainModule
	Screenshot       catalog.ScreenshotFunc
}

type Host struct {
	rt       *Runtime
	lock     io.Closer
	pipeLn   net.Listener
	pipePath string

	serveCtx    context.Context
	serveCancel context.CancelFunc
	serveWG     sync.WaitGroup
	closeOnce   sync.Once
	closeErr    error
}

func (h *Host) DataDir() string           { return h.rt.DataDir }
func (h *Host) PipePath() string          { return h.pipePath }
func (h *Host) Runtime() *Runtime         { return h.rt }
func (h *Host) Catalog() *catalog.Catalog { return h.rt.Catalog }
func (h *Host) Auth() *auth.Service       { return h.rt.Auth }
func (h *Host) Work() *work.Engine        { return h.rt.Work }
func (h *Host) Config() *config.Handle    { return h.rt.Config }
func (h *Host) Stream() *diag.Stream      { return h.rt.Stream }

func (h *Host) Status(ctx context.Context) (contract.HostStatus, error) {
	var st contract.HostStatus
	raw, err := h.Catalog().Dispatch(ctx, auth.OwnerCaller(), "ui", "status", nil)
	if err != nil {
		return contract.HostStatus{
			Kind:  contract.HostFailed,
			Build: contract.Build,
		}, err
	}
	return st, json.Unmarshal(raw, &st)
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
			pendingRestart := len(h.Config().PendingRestart())
			if h.Auth() != nil {
				h.Auth().Close()
			}
			if h.Work() != nil {
				_ = h.Work().Shutdown(ctx)
			}
			if rt.LoopbackHTTP != nil {
				rt.LoopbackHTTP.CloseIdleConnections()
			}
			if rt.ExternalHTTP != nil {
				rt.ExternalHTTP.CloseIdleConnections()
			}
			if rt.DB != nil {
				_ = rt.DB.Close()
			}
			if rt.WritePool != nil {
				_ = rt.WritePool.Close()
			}
			if h.Stream() != nil {
				h.Stream().Info(ctx, "host.shutdown", map[string]any{
					"dataDir":        rt.DataDir,
					"hadActiveJobs":  hadActive,
					"pendingRestart": pendingRestart,
				})
				_ = h.Stream().Close()
			}
		}
		if h.lock != nil {
			_ = h.lock.Close()
		}
	})
	return h.closeErr
}

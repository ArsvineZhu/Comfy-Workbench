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
	"errors"
	"io"
	"path/filepath"
	"time"
)

func Start(ctx context.Context, opts Options) (*Host, error) {
	bootCtx := diag.WithTrace(ctx, diag.NewTrace())
	dataDir, err := external.ResolveDataDir(opts.DataDir, opts.LocalConfigPath)
	if err != nil {
		return nil, diag.Project(bootCtx, err)
	}
	stream, err := diag.OpenStream(dataDir, diag.StreamLimits{})
	if err != nil {
		return nil, diag.Project(bootCtx, err)
	}
	abortBoot := func(cause error, closers ...io.Closer) (*Host, error) {
		stream.LogFailure(bootCtx, "host.boot", cause)
		for i := len(closers) - 1; i >= 0; i-- {
			if closers[i] != nil {
				_ = closers[i].Close()
			}
		}
		_ = stream.Close()
		return nil, diag.Project(bootCtx, cause)
	}
	lock, err := external.LockDataDir(dataDir)
	if err != nil {
		return abortBoot(err)
	}
	cfg, err := config.Load(dataDir)
	if err != nil {
		return abortBoot(err, lock)
	}
	tun := cfg.Tuning()
	stream.SetLimits(diag.StreamLimits{MaxBytes: tun.Diag.Stream.MaxBytes, KeepFiles: tun.Diag.Stream.KeepFiles})
	modules := opts.Modules
	if modules == nil {
		modules = DefaultModules(opts.RepoRoot)
	}
	fragments := []store.Fragment{work.Schema(), auth.Schema()}
	for _, m := range modules {
		fragments = append(fragments, m.SchemaFragments()...)
	}
	schema, err := store.NewSchema(fragments...)
	if err != nil {
		return abortBoot(diag.Wrap(err, contract.ErrHostBoot, "invalid store schema definition", nil), lock)
	}
	db, wp, err := store.Open(filepath.Join(dataDir, "workbench.db"), schema, store.Limits{ReadPoolSize: tun.Store.ReadPoolSize, BusyTimeout: 5 * time.Second})
	if err != nil {
		var smPtr *store.ErrSchemaMismatch
		if errors.As(err, &smPtr) && smPtr != nil {
			return abortBoot(diag.Wrap(err, contract.ErrDataSchemaMismatch, smPtr.Error(), map[string]any{"expected": smPtr.Expected, "found": smPtr.Found}), lock)
		}
		return abortBoot(diag.Wrap(err, contract.ErrDataDirUnusable, "cannot open workbench database", nil), lock)
	}
	blobs, err := store.NewBlobs(dataDir)
	if err != nil {
		return abortBoot(diag.Wrap(err, contract.ErrDataDirUnusable, "cannot initialize blob store", nil), lock, wp, db)
	}
	workEngine := work.New(db, wp, stream, cfg)
	cfg.BindCommitter(workEngine)
	authSvc := auth.New(db, workEngine, stream, cfg)
	cat := catalog.New(dataDir, workEngine, authSvc, cfg, stream)
	if opts.Screenshot != nil {
		cat.SetScreenshotProvider(opts.Screenshot)
	}
	cat.RegisterSysOps()
	httpOpts := external.HTTPOptions{
		MaxRedirects: tun.External.Http.MaxRedirects, RequestTimeout: tun.External.Http.RequestTimeout,
		ConnectTimeout: tun.External.Http.ConnectTimeout, ExternalConnectTimeout: tun.External.Http.ExternalConnectTimeout,
	}
	rt := &Runtime{
		DataDir: dataDir, LocalConfigPath: opts.LocalConfigPath, DB: db, WritePool: wp, Blobs: blobs, Stream: stream, Config: cfg, Work: workEngine, Auth: authSvc, Catalog: cat,
		Keyring:      external.NewKeyring(dataDir, opts.EphemeralSecrets),
		LoopbackHTTP: external.NewHTTP(external.PolicyLoopback, httpOpts), ExternalHTTP: external.NewHTTP(external.PolicyExternal, httpOpts),
	}
	wireFoundation(rt)
	teardownRuntime := func(cause error) (*Host, error) {
		_ = workEngine.Shutdown(bootCtx)
		for i := len(rt.closers) - 1; i >= 0; i-- {
			_ = rt.closers[i](bootCtx)
		}
		authSvc.Close()
		return abortBoot(cause, lock, wp, db)
	}
	for _, m := range modules {
		if err := m.Wire(rt); err != nil {
			return teardownRuntime(diag.Wrap(err, contract.ErrHostBoot, "domain module wire failed", nil))
		}
	}
	if err := workEngine.ReconcileOnBoot(bootCtx); err != nil {
		return teardownRuntime(diag.Wrap(err, contract.ErrHostBoot, "job boot reconciliation failed", nil))
	}
	pipeLn, pipePath, err := external.ListenPipe(dataDir)
	if err != nil {
		return teardownRuntime(err)
	}
	serveCtx, serveCancel := context.WithCancel(context.Background())
	h := &Host{rt: rt, lock: lock, pipeLn: pipeLn, pipePath: pipePath, serveCtx: serveCtx, serveCancel: serveCancel}
	h.serveWG.Add(1)
	go h.acceptLoop()
	st, _ := h.Status(bootCtx)
	stream.Info(bootCtx, "host.ready", map[string]any{"dataDir": dataDir, "pipe": pipePath, "build": st.Build, "operations": len(cat.Descriptors())})
	return h, nil
}

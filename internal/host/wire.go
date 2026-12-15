package host

import (
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"sync"
)

type WorkerRPCPayload struct {
	Spec   external.WorkerSpec `json:"spec"`
	Method string              `json:"method"`
	Params map[string]any      `json:"params,omitempty"`
}

func wireFoundation(rt *Runtime) {
	_ = contract.RegisteredUnions()
	rt.Catalog.SetActiveTargetProvider(func() string { return "local" })
	blobReader := func(_ context.Context, variant contract.MediaVariant, sha string) (*catalog.MediaStream, error) {
		if rt.Blobs == nil || !rt.Blobs.Exists(sha) {
			return nil, diag.NewFault(contract.ErrNotFound, "media blob not found", map[string]any{"sha256": sha, "variant": string(variant)})
		}
		rc, err := rt.Blobs.Open(sha)
		if err != nil {
			return nil, err
		}
		head := make([]byte, 512)
		n, _ := rc.Read(head)
		_ = rc.Close()
		mimeType := "application/octet-stream"
		if n > 0 {
			mimeType = http.DetectContentType(head[:n])
		}
		rc2, err := rt.Blobs.Open(sha)
		if err != nil {
			return nil, err
		}
		return &catalog.MediaStream{
			Reader:      rc2,
			MimeType:    mimeType,
			Area:        contract.AreaAssets,
			Sensitivity: contract.SensSafeImage,
		}, nil
	}
	for _, variant := range []contract.MediaVariant{contract.MediaBlob, contract.MediaThumb, contract.MediaMask} {
		rt.Catalog.RegisterMediaReader(variant, blobReader)
	}
	rt.Catalog.RegisterMediaReader(contract.MediaPreview, func(_ context.Context, _ contract.MediaVariant, token string) (*catalog.MediaStream, error) {
		return nil, diag.NewFault(contract.ErrNotFound, "ephemeral preview not found", map[string]any{"token": token})
	})
	rt.Auth.RegisterSnapshotter(contract.ResAsset, &blobAssetSnapshotter{blobs: rt.Blobs})
	rt.Work.RegisterJob(work.JobKind{
		Name:   "worker.rpc",
		Domain: contract.DomainLocalGPU,
		Run: func(ctx context.Context, j *work.Job) (any, error) {
			var payload WorkerRPCPayload
			if err := j.Payload(&payload); err != nil {
				return nil, diag.Wrap(err, contract.ErrValidation, "invalid worker.rpc job payload", nil)
			}
			spec := payload.Spec
			if rt.Config != nil {
				tun := rt.Config.Tuning()
				if spec.StderrLimit <= 0 {
					spec.StderrLimit = int(tun.External.Process.StderrRing)
				}
				if spec.Grace <= 0 {
					spec.Grace = tun.Work.ShutdownGrace
				}
				if spec.RpcTimeout <= 0 {
					spec.RpcTimeout = tun.External.Worker.RpcTimeout
				}
			}
			callCtx := diag.WithTrace(ctx, j.Trace().Child())
			wc, err := external.StartWorker(callCtx, spec, rt.Stream)
			if err != nil {
				return nil, err
			}
			defer func() { _ = wc.Close() }()
			var result any
			hooks := &external.WorkerHooks{
				OnProgress: j.Progress,
				OnOutput:   j.Output,
				OnPrompt:   j.AwaitInput,
			}
			if err := wc.Call(callCtx, payload.Method, payload.Params, &result, hooks); err != nil {
				return nil, err
			}
			return map[string]any{"jobId": string(j.ID()), "result": result}, nil
		},
	})
}

type blobAssetSnapshotter struct{ blobs *store.Blobs }

func (b *blobAssetSnapshotter) Revision(_ context.Context, id string) (string, error) {
	if b.blobs == nil {
		return "0", nil
	}
	shas, err := b.blobs.ListSHAs()
	if err != nil {
		return "0", err
	}
	h := sha256.New()
	_, _ = io.WriteString(h, id)
	for _, s := range shas {
		_, _ = io.WriteString(h, s)
	}
	return hex.EncodeToString(h.Sum(nil))[:16], nil
}

func (b *blobAssetSnapshotter) Snapshot(_ context.Context, id string) (json.RawMessage, error) {
	return json.Marshal(map[string]any{"id": id, "exists": b.blobs != nil && b.blobs.Exists(id)})
}

func (b *blobAssetSnapshotter) Restore(_ context.Context, id string, snapshot json.RawMessage) error {
	var state struct {
		Exists bool `json:"exists"`
	}
	if err := json.Unmarshal(snapshot, &state); err != nil {
		return err
	}
	if !state.Exists && b.blobs != nil && b.blobs.Exists(id) {
		return b.blobs.Delete(id)
	}
	return nil
}

func (h *Host) StartStdioTunnel(ctx context.Context, port int, cmdPath string, args []string) (int, io.Closer, error) {
	ln, boundPort, err := external.ListenLoopback(port)
	if err != nil {
		return 0, nil, diag.Wrap(err, contract.ErrUpstream, "cannot bind loopback tunnel listener", nil)
	}
	tunCtx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			tcpConn, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(client net.Conn) {
				defer wg.Done()
				proc, err := external.StartProc(tunCtx, external.ProcSpec{
					Path:       cmdPath,
					Args:       args,
					StdinPipe:  true,
					StdoutPipe: true,
				})
				if err != nil {
					_ = client.Close()
					return
				}
				if h.Stream() != nil {
					h.Stream().Info(tunCtx, "tunnel.proc.started", map[string]any{"pid": proc.PID()})
				}
				remote := external.NewStdioConn(proc.Stdout(), proc.Stdin(), func() error {
					proc.Kill()
					return proc.Wait()
				})
				var copyWG sync.WaitGroup
				done := make(chan struct{}, 2)
				pump := func(dst io.Writer, src io.Reader) {
					defer copyWG.Done()
					_, _ = io.Copy(dst, src)
					done <- struct{}{}
				}
				copyWG.Add(2)
				go pump(remote, client)
				go pump(client, remote)
				select {
				case <-done:
				case <-tunCtx.Done():
				}
				_ = client.Close()
				_ = remote.Close()
				copyWG.Wait()
			}(tcpConn)
		}
	}()
	return boundPort, closerFunc(func() error {
		cancel()
		err := ln.Close()
		wg.Wait()
		return err
	}), nil
}

type closerFunc func() error

func (f closerFunc) Close() error { return f() }

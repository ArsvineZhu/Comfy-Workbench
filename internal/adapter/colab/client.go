package colab

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"runtime"
	"strings"
	"sync"
)

type Client struct {
	stream *diag.Stream
	mu     sync.Mutex
	opts   Options
	worker *external.WorkerClient
	closed bool
}

func New(opts Options, stream *diag.Stream) *Client {
	return &Client{stream: stream, opts: normalizeOptions(opts)}
}

func (c *Client) UpdateOptions(opts Options) {
	c.mu.Lock()
	c.opts = normalizeOptions(opts)
	if c.worker != nil && c.opts.RPCTimeout > 0 {
		c.worker.SetRPCTimeout(c.opts.RPCTimeout)
	}
	c.mu.Unlock()
}

func (c *Client) Options() Options {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.opts
}

func normalizeOptions(opts Options) Options {
	if strings.TrimSpace(opts.PythonPath) == "" {
		opts.PythonPath = "python3"
		if runtime.GOOS == "windows" {
			opts.PythonPath = "python"
		}
	}
	if len(opts.WorkerArgs) == 0 {
		opts.WorkerArgs = []string{"-m", "workbench_worker.colab_worker"}
	}
	if strings.TrimSpace(opts.ProxyPath) == "" {
		opts.ProxyPath = "colab"
	}
	if opts.ProxyArgs == nil {
		opts.ProxyArgs = func(sessionName, sshKeyPath string) []string {
			args := []string{"ssh", "--proxy-mode", "--session", sessionName}
			if strings.TrimSpace(sshKeyPath) != "" {
				args = append(args, "--identity", sshKeyPath)
			}
			return args
		}
	}
	return opts
}

type emptyParams struct{}

func (c *Client) AuthStatus(ctx context.Context) (AuthStatusResult, error) {
	var out AuthStatusResult
	return out, c.call(ctx, "colab.auth.status", emptyParams{}, &out, nil)
}

func (c *Client) AuthStart(ctx context.Context) (AuthStartResult, error) {
	var out AuthStartResult
	return out, c.call(ctx, "colab.auth.start", emptyParams{}, &out, nil)
}

func (c *Client) AuthComplete(ctx context.Context, flowID, code string) error {
	var out struct {
		OK bool `json:"ok"`
	}
	return c.call(ctx, "colab.auth.complete", AuthCompleteRequest{FlowID: flowID, Code: code}, &out, nil)
}

func (c *Client) AuthLogout(ctx context.Context) error {
	var out struct {
		OK bool `json:"ok"`
	}
	return c.call(ctx, "colab.auth.logout", emptyParams{}, &out, nil)
}

func (c *Client) ListSessions(ctx context.Context, queryTimeoutS float64) ([]SessionInfo, error) {
	var out struct {
		Sessions []SessionInfo `json:"sessions"`
	}
	if err := c.call(ctx, "colab.sessions.list", ListSessionsRequest{QueryTimeout: queryTimeoutS}, &out, nil); err != nil {
		return nil, err
	}
	if out.Sessions == nil {
		return []SessionInfo{}, nil
	}
	return out.Sessions, nil
}

func (c *Client) CreateSession(ctx context.Context, req CreateSessionRequest, hooks *external.WorkerHooks) (SessionInfo, error) {
	var out struct {
		Session SessionInfo `json:"session"`
	}
	return out.Session, c.call(ctx, "colab.sessions.create", req, &out, hooks)
}

func (c *Client) StopSession(ctx context.Context, req StopSessionRequest) (bool, error) {
	var out struct {
		Stopped bool `json:"stopped"`
	}
	return out.Stopped, c.call(ctx, "colab.sessions.stop", req, &out, nil)
}

func (c *Client) Usage(ctx context.Context, queryTimeoutS float64) (UsageResult, error) {
	var out UsageResult
	return out, c.call(ctx, "colab.sessions.usage", ListSessionsRequest{QueryTimeout: queryTimeoutS}, &out, nil)
}

func (c *Client) DriveCheck(ctx context.Context, session, driveRoot string, queryTimeoutS float64) (bool, error) {
	var out struct {
		Mounted bool `json:"mounted"`
	}
	req := DriveRequest{
		Session:      session,
		DriveRoot:    driveRoot,
		QueryTimeout: queryTimeoutS,
	}
	return out.Mounted, c.call(ctx, "colab.drive.check", req, &out, nil)
}

func (c *Client) DriveMount(ctx context.Context, req DriveRequest, hooks *external.WorkerHooks) (bool, error) {
	var out struct {
		Mounted bool `json:"mounted"`
	}
	return out.Mounted, c.call(ctx, "colab.drive.mount", req, &out, hooks)
}

func (c *Client) Exec(ctx context.Context, req ExecRequest, hooks *external.WorkerHooks) (ExecResult, error) {
	var out ExecResult
	return out, c.call(ctx, "colab.exec", req, &out, hooks)
}

func (c *Client) StageModels(ctx context.Context, req StageModelsRequest, hooks *external.WorkerHooks) (StageModelsResult, error) {
	var out StageModelsResult
	return out, c.call(ctx, "colab.stage_models", req, &out, hooks)
}

func (c *Client) SyncShareURL(ctx context.Context, req SyncShareURLRequest, hooks *external.WorkerHooks) (ExecResult, error) {
	var out ExecResult
	return out, c.call(ctx, "colab.sync_share_url", req, &out, hooks)
}

func (c *Client) LoraReadiness(ctx context.Context, req LoraReadinessRequest) (LoraReadinessResult, error) {
	var out LoraReadinessResult
	return out, c.call(ctx, "colab.lora.readiness", req, &out, nil)
}

func (c *Client) LoraFetchModels(ctx context.Context, req LoraFetchModelsRequest, hooks *external.WorkerHooks) (ExecResult, error) {
	var out ExecResult
	return out, c.call(ctx, "colab.lora.fetch_models", req, &out, hooks)
}

func (c *Client) LoraTrainStart(ctx context.Context, req LoraTrainStartRequest, hooks *external.WorkerHooks) (LoraTrainStartResult, error) {
	var out LoraTrainStartResult
	return out, c.call(ctx, "colab.lora.train_start", req, &out, hooks)
}

func (c *Client) LoraTrainSync(ctx context.Context, req LoraTrainSyncRequest) (LoraTrainSyncResult, error) {
	var out LoraTrainSyncResult
	return out, c.call(ctx, "colab.lora.train_sync", req, &out, nil)
}

func (c *Client) UploadChunked(ctx context.Context, req UploadChunkedRequest, hooks *external.WorkerHooks) (UploadChunkedResult, error) {
	var out UploadChunkedResult
	return out, c.call(ctx, "colab.upload_chunked", req, &out, hooks)
}

func (c *Client) ListKernels(ctx context.Context, session string, queryTimeoutS float64) ([]KernelInfo, error) {
	var out struct {
		Kernels []KernelInfo `json:"kernels"`
	}
	return out.Kernels, c.call(ctx, "colab.kernel.list", ClearSSHRequest{Session: session, QueryTimeout: queryTimeoutS}, &out, nil)
}

func (c *Client) DeleteKernel(ctx context.Context, session, kernelID string, queryTimeoutS float64) (bool, error) {
	var out struct {
		Deleted bool `json:"deleted"`
	}
	req := struct {
		Session      string  `json:"session"`
		KernelID     string  `json:"kernelId"`
		QueryTimeout float64 `json:"queryTimeout"`
	}{
		Session:      session,
		KernelID:     kernelID,
		QueryTimeout: queryTimeoutS,
	}
	return out.Deleted, c.call(ctx, "colab.kernel.delete", req, &out, nil)
}

func (c *Client) StartBackgroundKernel(ctx context.Context, req StartBgKernelRequest) (StartBgKernelResult, error) {
	var out StartBgKernelResult
	return out, c.call(ctx, "colab.kernel.start_bg", req, &out, nil)
}

func (c *Client) VisionBatch(ctx context.Context, req VisionBatchRequest, hooks *external.WorkerHooks) (VisionBatchResult, error) {
	var out VisionBatchResult
	return out, c.call(ctx, "colab.vision_batch", req, &out, hooks)
}

func (c *Client) ClearSSHSessions(ctx context.Context, session string, queryTimeoutS float64) (int, error) {
	var out struct {
		Cleared int `json:"cleared"`
	}
	return out.Cleared, c.call(ctx, "colab.clear_ssh_sessions", ClearSSHRequest{Session: session, QueryTimeout: queryTimeoutS}, &out, nil)
}

func (c *Client) Close() error {
	c.mu.Lock()
	c.closed = true
	wc := c.worker
	c.worker = nil
	c.mu.Unlock()
	if wc != nil {
		return wc.Close()
	}
	return nil
}

func (c *Client) call(ctx context.Context, method string, params any, result any, hooks *external.WorkerHooks) error {
	wc, err := c.ensureWorker()
	if err != nil {
		return err
	}
	err = wc.Call(ctx, method, params, result, hooks)
	if err != nil && diag.CodeOf(err) == contract.ErrWorkerUnavailable {
		var stale *external.WorkerClient
		c.mu.Lock()
		if c.worker == wc {
			stale = c.worker
			c.worker = nil
		}
		c.mu.Unlock()
		if stale != nil {
			_ = stale.Close()
		}
	}
	return err
}

func (c *Client) ensureWorker() (*external.WorkerClient, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, diag.NewFault(contract.ErrWorkerUnavailable, "colab client is closed", nil)
	}
	if c.worker != nil {
		return c.worker, nil
	}
	opts := c.opts
	wc, err := external.StartWorker(context.Background(), external.WorkerSpec{
		Name:        "colab",
		Path:        opts.PythonPath,
		Args:        append([]string(nil), opts.WorkerArgs...),
		Dir:         opts.WorkDir,
		Env:         append([]string(nil), opts.Env...),
		Grace:       opts.ShutdownGrace,
		StderrLimit: opts.StderrLimit,
		RpcTimeout:  opts.RPCTimeout,
	}, c.stream)
	if err != nil {
		return nil, err
	}
	c.worker = wc
	return wc, nil
}

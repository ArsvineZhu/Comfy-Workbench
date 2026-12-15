package visionworker

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"math"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Client supervises a warm resident vision_worker subprocess with idle eviction
type Client struct {
	stream      *diag.Stream
	mu          sync.Mutex
	opts        Options
	resident    *external.WorkerClient
	activeCalls int
	idleTimer   *time.Timer
	closed      bool
}

func New(opts Options, stream *diag.Stream) *Client {
	return &Client{stream: stream, opts: normalizeOptions(opts)}
}

func (c *Client) Options() Options {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.opts
}

func (c *Client) UpdateOptions(opts Options) {
	c.mu.Lock()
	c.opts = normalizeOptions(opts)
	if c.resident != nil && c.opts.RPCTimeout > 0 {
		c.resident.SetRPCTimeout(c.opts.RPCTimeout)
	}
	c.mu.Unlock()
}

func normalizeOptions(opts Options) Options {
	if strings.TrimSpace(opts.PythonPath) == "" {
		opts.PythonPath = "python3"
		if runtime.GOOS == "windows" {
			opts.PythonPath = "python"
		}
	}
	if len(opts.VisionArgs) == 0 {
		opts.VisionArgs = []string{"-m", "workbench_worker.vision_worker"}
	}
	if len(opts.CVArgs) == 0 {
		opts.CVArgs = []string{"-m", "workbench_worker.cv_worker"}
	}
	return opts
}

func (c *Client) Tag(ctx context.Context, req TagRequest, hooks *external.WorkerHooks) (TagResult, error) {
	if strings.TrimSpace(req.ImagePath) == "" || strings.TrimSpace(req.ModelPath) == "" || strings.TrimSpace(req.ConfigPath) == "" {
		return TagResult{}, diag.NewFault(contract.ErrValidation, "vision.tag requires imagePath, modelPath, and configPath", nil)
	}
	if !validUnitInterval(req.RawThreshold) || !validUnitInterval(req.GeneralThreshold) {
		return TagResult{}, diag.NewFault(contract.ErrValidation, "vision.tag thresholds must be finite in [0, 1]", nil)
	}
	var out TagResult
	return out, c.callResident(ctx, "vision.tag", req, &out, hooks)
}

func (c *Client) SubjectMask(ctx context.Context, req SubjectMaskRequest, hooks *external.WorkerHooks) (SubjectMaskResult, error) {
	if strings.TrimSpace(req.ImagePath) == "" || strings.TrimSpace(req.ModelPath) == "" || strings.TrimSpace(req.OutputMaskPath) == "" {
		return SubjectMaskResult{}, diag.NewFault(contract.ErrValidation, "vision.subject_mask requires imagePath, modelPath, and outputMaskPath", nil)
	}
	var out SubjectMaskResult
	return out, c.callResident(ctx, "vision.subject_mask", req, &out, hooks)
}

func (c *Client) DetectWatermarks(ctx context.Context, req DetectWatermarksRequest, hooks *external.WorkerHooks) (DetectWatermarksResult, error) {
	if strings.TrimSpace(req.ImagePath) == "" || strings.TrimSpace(req.ModelPath) == "" {
		return DetectWatermarksResult{}, diag.NewFault(contract.ErrValidation, "vision.detect_watermarks requires imagePath and modelPath", nil)
	}
	if !validUnitInterval(req.ConfidenceMin) || req.MaxRegions < 1 {
		return DetectWatermarksResult{}, diag.NewFault(contract.ErrValidation, "vision.detect_watermarks requires confidenceMin in [0,1] and maxRegions >= 1", nil)
	}
	var out DetectWatermarksResult
	return out, c.callResident(ctx, "vision.detect_watermarks", req, &out, hooks)
}

func (c *Client) Oklab(ctx context.Context, req OklabRequest, hooks *external.WorkerHooks) (OklabResult, error) {
	if strings.TrimSpace(req.ImagePath) == "" {
		return OklabResult{}, diag.NewFault(contract.ErrValidation, "vision.oklab requires imagePath", nil)
	}
	if !validUnitInterval(req.Threshold) || req.ColorCount < 1 || req.ColorCount > (1<<5) {
		return OklabResult{}, diag.NewFault(contract.ErrValidation, "vision.oklab requires threshold in [0,1] and colorCount in [1,32]", nil)
	}
	var out OklabResult
	return out, c.callResident(ctx, "vision.oklab", req, &out, hooks)
}

func (c *Client) Unload(ctx context.Context, modelKind string) ([]string, error) {
	if strings.TrimSpace(modelKind) == "" {
		modelKind = "all"
	}
	switch modelKind {
	case "all", "pixai", "u2net", "watermark":
	default:
		return nil, diag.NewFault(contract.ErrValidation, "unsupported vision unload modelKind", map[string]any{"modelKind": modelKind})
	}
	c.mu.Lock()
	hasRes := c.resident != nil
	c.mu.Unlock()
	if !hasRes {
		return []string{}, nil
	}
	var out struct {
		Unloaded []string `json:"unloaded"`
	}
	if err := c.callResident(ctx, "vision.unload", struct {
		ModelKind string `json:"modelKind"`
	}{ModelKind: modelKind}, &out, nil); err != nil {
		return nil, err
	}
	if out.Unloaded == nil {
		return []string{}, nil
	}
	return out.Unloaded, nil
}

func (c *Client) ExtractCharacterColors(ctx context.Context, req CharacterColorsRequest, hooks *external.WorkerHooks) ([]string, error) {
	if strings.TrimSpace(req.ImagePath) == "" {
		return nil, diag.NewFault(contract.ErrValidation, "cv.extract_character_colors requires imagePath", nil)
	}
	if req.MaxColors < 1 || req.MaxColors > 0x0c || math.IsNaN(req.FamilyThreshold) || req.FamilyThreshold <= 0 || math.IsNaN(req.JND) || req.JND <= 0 {
		return nil, diag.NewFault(contract.ErrValidation, "invalid cv.extract_character_colors thresholds", nil)
	}
	c.mu.Lock()
	closed := c.closed
	opts := c.opts
	c.mu.Unlock()
	if closed {
		return nil, diag.NewFault(contract.ErrWorkerUnavailable, "visionworker client is closed", nil)
	}
	callCtx := ctx
	if opts.CVTimeout > 0 {
		var cancel context.CancelFunc
		callCtx, cancel = context.WithTimeout(ctx, opts.CVTimeout)
		defer cancel()
	}
	wc, err := external.StartWorker(callCtx, external.WorkerSpec{Name: "cv", Path: opts.PythonPath, Args: append([]string(nil), opts.CVArgs...), Dir: opts.WorkDir, Env: append([]string(nil), opts.Env...), Grace: opts.ShutdownGrace, StderrLimit: opts.StderrLimit, RpcTimeout: opts.CVTimeout}, c.stream)
	if err != nil {
		return nil, err
	}
	defer func() { _ = wc.Close() }()
	var out struct {
		Colors []string `json:"colors"`
	}
	if err := wc.Call(callCtx, "cv.extract_character_colors", req, &out, hooks); err != nil {
		return nil, err
	}
	return out.Colors, nil
}

func (c *Client) Close() error {
	c.mu.Lock()
	c.closed = true
	if c.idleTimer != nil {
		c.idleTimer.Stop()
		c.idleTimer = nil
	}
	wc := c.resident
	c.resident = nil
	c.mu.Unlock()
	if wc != nil {
		return wc.Close()
	}
	return nil
}

func (c *Client) callResident(ctx context.Context, method string, params any, result any, hooks *external.WorkerHooks) error {
	wc, err := c.acquireResident()
	if err != nil {
		return err
	}
	callErr := wc.Call(ctx, method, params, result, hooks)
	c.releaseResident(wc, callErr)
	return callErr
}

func (c *Client) acquireResident() (*external.WorkerClient, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, diag.NewFault(contract.ErrWorkerUnavailable, "visionworker client is closed", nil)
	}
	if c.idleTimer != nil {
		c.idleTimer.Stop()
		c.idleTimer = nil
	}
	if c.resident != nil {
		c.activeCalls++
		return c.resident, nil
	}
	opts := c.opts
	wc, err := external.StartWorker(context.Background(), external.WorkerSpec{Name: "vision", Path: opts.PythonPath, Args: append([]string(nil), opts.VisionArgs...), Dir: opts.WorkDir, Env: append([]string(nil), opts.Env...), Grace: opts.ShutdownGrace, StderrLimit: opts.StderrLimit, RpcTimeout: opts.RPCTimeout}, c.stream)
	if err != nil {
		return nil, err
	}
	c.resident = wc
	c.activeCalls = 1
	return wc, nil
}

func (c *Client) releaseResident(wc *external.WorkerClient, callErr error) {
	var stale *external.WorkerClient
	c.mu.Lock()
	if c.activeCalls > 0 {
		c.activeCalls--
	}
	if callErr != nil && diag.CodeOf(callErr) == contract.ErrWorkerUnavailable && c.resident == wc {
		stale = c.resident
		c.resident = nil
	}
	if c.resident != nil && c.activeCalls == 0 && !c.closed && c.opts.IdleTimeout > 0 {
		c.idleTimer = time.AfterFunc(c.opts.IdleTimeout, c.evictIdleResident)
	}
	c.mu.Unlock()
	if stale != nil {
		_ = stale.Close()
	}
}

func (c *Client) evictIdleResident() {
	c.mu.Lock()
	if c.closed || c.activeCalls > 0 || c.resident == nil {
		c.mu.Unlock()
		return
	}
	wc := c.resident
	c.resident = nil
	c.idleTimer = nil
	c.mu.Unlock()
	_ = wc.Close()
}

func validUnitInterval(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0.0 && v <= 1.0
}

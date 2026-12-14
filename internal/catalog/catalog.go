package catalog

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"sync"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
)

type CallCtx struct {
	Caller auth.Caller
	Access auth.Access
	Via    string
	Trace  diag.Trace
	Work   *work.Engine
	Auth   *auth.Service
	Config *config.Handle
	Stream *diag.Stream
}

type registeredOp struct {
	desc   Descriptor
	decode func(raw json.RawMessage) (any, error)
	invoke func(ctx context.Context, x *CallCtx, decoded any) (any, error)
}

type ScreenshotFunc func(ctx context.Context) (string, string, error) // base64, mimeType, error

type Catalog struct {
	work    *work.Engine
	auth    *auth.Service
	cfg     *config.Handle
	stream  *diag.Stream
	dataDir string

	mu          sync.RWMutex
	ops         map[string]registeredOp
	media       map[contract.MediaVariant]MediaReader
	screenshot  ScreenshotFunc
	activeTgtFn func() string
}

func New(dataDir string, workEngine *work.Engine, authSvc *auth.Service, cfg *config.Handle, stream *diag.Stream) *Catalog {
	c := &Catalog{
		work:    workEngine,
		auth:    authSvc,
		cfg:     cfg,
		stream:  stream,
		dataDir: dataDir,
		ops:     map[string]registeredOp{},
		media:   map[contract.MediaVariant]MediaReader{},
	}
	if authSvc != nil {
		authSvc.BindProposalExecutor(func(ctx context.Context, op string, rawInput json.RawMessage) error {
			_, err := c.Dispatch(ctx, auth.OwnerCaller(), "proposal", op, rawInput)
			return err
		})
	}
	if workEngine != nil {
		workEngine.RegisterJob(work.JobKind{
			Name:   "catalog.protected",
			Domain: contract.DomainLocalCPU,
			Run: func(ctx context.Context, j *work.Job) (any, error) {
				var payload protectedCallPayload
				if err := j.Payload(&payload); err != nil {
					return nil, err
				}
				rawOut, err := c.Dispatch(ctx, auth.OwnerCaller(), "job", payload.Op, payload.Input)
				if err != nil {
					return nil, err
				}
				return rawOut, nil
			},
		})
	}
	return c
}

type protectedCallPayload struct {
	Op    string          `json:"op"`
	Input json.RawMessage `json:"input"`
}

func (c *Catalog) SetScreenshotProvider(fn ScreenshotFunc) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.screenshot = fn
}

func (c *Catalog) SetActiveTargetProvider(fn func() string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.activeTgtFn = fn
}

func Register[In, Out any](c *Catalog, d Descriptor, fn func(ctx context.Context, x *CallCtx, in In) (Out, error)) {
	if d.Name == "" {
		panic("catalog.Register: descriptor Name is empty")
	}
	if d.Risk == "" {
		d.Risk = RiskNormal
	}
	d.InputType = reflect.TypeFor[In]()
	d.OutputType = reflect.TypeFor[Out]()

	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.ops[d.Name]; exists {
		panic(fmt.Sprintf("catalog.Register: duplicate operation %q", d.Name))
	}
	c.ops[d.Name] = registeredOp{
		desc: d,
		decode: func(raw json.RawMessage) (any, error) {
			return strictDecodeJSON[In](raw)
		},
		invoke: func(ctx context.Context, x *CallCtx, decoded any) (any, error) {
			return fn(ctx, x, decoded.(In))
		},
	}
}

func (c *Catalog) Descriptors() []Descriptor {
	c.mu.RLock()
	defer c.mu.RUnlock()
	names := make([]string, 0, len(c.ops))
	for name := range c.ops {
		names = append(names, name)
	}
	sort.Strings(names)
	out := make([]Descriptor, 0, len(names))
	for _, name := range names {
		out = append(out, c.ops[name].desc)
	}
	return out
}

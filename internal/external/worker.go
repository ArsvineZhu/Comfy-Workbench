package external

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

type ProcSpec struct {
	Path        string
	Args        []string
	Dir         string
	Env         []string
	Grace       time.Duration
	StderrLimit int
	StdinPipe   bool
	StdoutPipe  bool
	Detached    bool
}

type ringBuffer struct {
	mu   sync.Mutex
	buf  []byte
	cap  int
	head int
	full bool
}

func newRingBuffer(capacity int) *ringBuffer {
	if capacity <= 0 {
		capacity = 65536
	}
	return &ringBuffer{
		buf: make([]byte, capacity),
		cap: capacity,
	}
}

func (r *ringBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	total := len(p)
	if total >= r.cap {
		copy(r.buf, p[total-r.cap:])
		r.head = 0
		r.full = true
		return total, nil
	}
	first := r.cap - r.head
	if total <= first {
		copy(r.buf[r.head:], p)
		r.head += total
		if r.head == r.cap {
			r.head = 0
			r.full = true
		}
	} else {
		copy(r.buf[r.head:], p[:first])
		rem := total - first
		copy(r.buf[0:], p[first:])
		r.head = rem
		r.full = true
	}
	return total, nil
}

func (r *ringBuffer) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.full {
		return string(r.buf[:r.head])
	}
	out := make([]byte, r.cap)
	n := copy(out, r.buf[r.head:])
	copy(out[n:], r.buf[:r.head])
	return string(out)
}

type WorkerSpec struct {
	Name        string
	Path        string
	Args        []string
	Dir         string
	Env         []string
	Grace       time.Duration
	StderrLimit int
	RpcTimeout  time.Duration
}

type WorkerHooks struct {
	OnProgress func(contract.JobProgress)
	OnOutput   func(stream, line string)
	OnPrompt   func(ctx context.Context, prompt contract.InteractivePrompt) (string, error)
}

type rpcErrorObj struct {
	Code    int            `json:"code"`
	Message string         `json:"message"`
	Data    map[string]any `json:"data,omitempty"`
}

type rpcEnvelope struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      *int64          `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcErrorObj    `json:"error,omitempty"`
}

type pendingCall struct {
	id         int64
	ctx        context.Context
	hooks      *WorkerHooks
	respCh     chan rpcEnvelope
	activityCh chan bool // true = prompt started (pause idle timer), false = activity/prompt ended
}

type WorkerClient struct {
	name       string
	proc       *Proc
	procCancel context.CancelFunc
	stream     *diag.Stream
	rpcTimeout time.Duration

	nextID    atomic.Int64
	writeMu   sync.Mutex
	mu        sync.Mutex
	pending   map[int64]*pendingCall
	closed    bool
	closeErr  error
	readerEnd chan struct{}
	promptWG  sync.WaitGroup
}

func StartWorker(ctx context.Context, spec WorkerSpec, stream *diag.Stream) (*WorkerClient, error) {
	stderrLimit := spec.StderrLimit
	if stderrLimit <= 0 {
		stderrLimit = 65536
	}
	grace := spec.Grace
	if grace <= 0 {
		grace = 5 * time.Second
	}
	rpcTimeout := spec.RpcTimeout
	if rpcTimeout <= 0 {
		rpcTimeout = 120 * time.Second
	}
	if spec.Name == "" {
		spec.Name = "worker"
	}

	procCtx, procCancel := context.WithCancel(ctx)
	proc, err := StartProc(procCtx, ProcSpec{
		Path:        spec.Path,
		Args:        spec.Args,
		Dir:         spec.Dir,
		Env:         spec.Env,
		Grace:       grace,
		StderrLimit: stderrLimit,
		StdinPipe:   true,
		StdoutPipe:  true,
	})
	if err != nil {
		procCancel()
		return nil, err
	}

	wc := &WorkerClient{
		name:       spec.Name,
		proc:       proc,
		procCancel: procCancel,
		stream:     stream,
		rpcTimeout: rpcTimeout,
		pending:    map[int64]*pendingCall{},
		readerEnd:  make(chan struct{}),
	}
	go wc.readLoop()
	return wc, nil
}

func (w *WorkerClient) writeJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	if w.proc.Stdin() == nil {
		return diag.NewFault(contract.ErrWorkerUnavailable, "worker stdin closed", nil)
	}
	_, err = w.proc.Stdin().Write(raw)
	return err
}

func encodeRPCParams(params any) (json.RawMessage, error) {
	if params == nil {
		return json.RawMessage(`{}`), nil
	}
	raw, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(raw)) == 0 || string(bytes.TrimSpace(raw)) == "null" {
		return json.RawMessage(`{}`), nil
	}
	return raw, nil
}

func mapWorkerErrorCode(rpcCode int, data map[string]any) contract.ErrorCode {
	if data != nil {
		if cs, ok := data["code"].(string); ok && cs != "" {
			return contract.ErrorCode(cs)
		}
		if ec, ok := data["errorCode"].(string); ok && ec != "" {
			switch ec {
			case "CANCELLED":
				return contract.ErrCancelled
			case "TIMEOUT":
				return contract.ErrTimeout
			case "INVALID_INPUT":
				return contract.ErrValidation
			case "INTERNAL":
				return contract.ErrInternal
			default:
				return contract.ErrUpstream
			}
		}
	}
	switch rpcCode {
	case -32700, -32600, -32602:
		return contract.ErrValidation
	case -32601:
		return contract.ErrNotFound
	case -32800:
		return contract.ErrCancelled
	default:
		return contract.ErrUpstream
	}
}

func (w *WorkerClient) Call(ctx context.Context, method string, params any, result any, hooks *WorkerHooks) error {
	id := w.nextID.Add(1)
	rawParams, err := encodeRPCParams(params)
	if err != nil {
		return diag.Wrap(err, contract.ErrValidation, "failed to encode worker rpc params", nil)
	}

	pc := &pendingCall{
		id:         id,
		ctx:        ctx,
		hooks:      hooks,
		respCh:     make(chan rpcEnvelope, 1),
		activityCh: make(chan bool, 16),
	}

	w.mu.Lock()
	if w.closed {
		cerr := w.closeErr
		w.mu.Unlock()
		if cerr != nil {
			return cerr
		}
		return diag.NewFault(contract.ErrWorkerUnavailable, "worker closed", nil)
	}
	w.pending[id] = pc
	w.mu.Unlock()

	defer func() {
		w.mu.Lock()
		delete(w.pending, id)
		w.mu.Unlock()
	}()

	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  rawParams,
	}
	if tid := diag.TraceFrom(ctx).ID; tid != "" {
		req["traceId"] = tid
	}
	if err := w.writeJSON(req); err != nil {
		return diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to write worker request", map[string]any{"stderr": w.proc.Stderr()})
	}

	var timer *time.Timer
	var timerC <-chan time.Time
	if w.rpcTimeout > 0 {
		timer = time.NewTimer(w.rpcTimeout)
		defer timer.Stop()
		timerC = timer.C
	}

	for {
		select {
		case env, ok := <-pc.respCh:
			if !ok {
				w.mu.Lock()
				cerr := w.closeErr
				w.mu.Unlock()
				if cerr != nil {
					return cerr
				}
				return diag.NewFault(contract.ErrWorkerUnavailable, "worker exited unexpectedly", map[string]any{"stderr": w.proc.Stderr()})
			}
			if env.Error != nil {
				code := mapWorkerErrorCode(env.Error.Code, env.Error.Data)
				return diag.NewFault(code, env.Error.Message, env.Error.Data)
			}
			if result != nil && len(env.Result) > 0 && string(env.Result) != "null" {
				if err := json.Unmarshal(env.Result, result); err != nil {
					return diag.Wrap(err, contract.ErrUpstream, "invalid worker rpc result json", nil)
				}
			}
			return nil

		case paused := <-pc.activityCh:
			if timer != nil {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				if paused {
					timerC = nil
				} else {
					timer.Reset(w.rpcTimeout)
					timerC = timer.C
				}
			}

		case <-timerC:
			_ = w.writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"method":  "$/cancel",
				"params":  map[string]any{"id": id},
			})
			return diag.NewFault(contract.ErrTimeout, fmt.Sprintf("worker rpc %s timed out", method), map[string]any{"method": method})

		case <-ctx.Done():
			_ = w.writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"method":  "$/cancel",
				"params":  map[string]any{"id": id},
			})
			return diag.Wrap(ctx.Err(), diag.CodeOf(ctx.Err()), "worker rpc cancelled", map[string]any{"method": method})
		}
	}
}

func (w *WorkerClient) readLoop() {
	defer close(w.readerEnd)
	sc := bufio.NewScanner(w.proc.Stdout())
	sc.Buffer(make([]byte, 64*1024), 16*1024*1024)

	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var env rpcEnvelope
		if err := json.Unmarshal(line, &env); err != nil {
			continue
		}
		if env.Method != "" && env.ID == nil {
			w.handleNotification(env.Method, env.Params)
			continue
		}
		if env.ID != nil {
			w.mu.Lock()
			pc, ok := w.pending[*env.ID]
			w.mu.Unlock()
			if ok {
				select {
				case pc.respCh <- env:
				default:
				}
			}
		}
	}

	scErr := sc.Err()
	_ = w.proc.Wait()
	stderrText := w.proc.Stderr()

	w.mu.Lock()
	w.closed = true
	msg := "worker process terminated"
	if scErr != nil {
		msg = fmt.Sprintf("worker pipe error: %v", scErr)
	}
	if stderrText != "" {
		msg = fmt.Sprintf("%s (stderr: %s)", msg, stderrText)
	}
	w.closeErr = diag.NewFault(contract.ErrWorkerUnavailable, msg, nil)
	for id, pc := range w.pending {
		close(pc.respCh)
		delete(w.pending, id)
	}
	w.mu.Unlock()
}

func (w *WorkerClient) resolveTargetCall(raw json.RawMessage) *pendingCall {
	var probe struct {
		ID        *int64 `json:"id"`
		CallID    *int64 `json:"callId"`
		RequestID *int64 `json:"requestId"`
	}
	_ = json.Unmarshal(raw, &probe)

	w.mu.Lock()
	defer w.mu.Unlock()
	for _, candidate := range []*int64{probe.CallID, probe.ID, probe.RequestID} {
		if candidate != nil {
			if pc, ok := w.pending[*candidate]; ok {
				return pc
			}
		}
	}
	var latest *pendingCall
	for _, pc := range w.pending {
		if latest == nil || pc.id > latest.id {
			latest = pc
		}
	}
	return latest
}

func notifyActivity(pc *pendingCall, paused bool) {
	if pc == nil {
		return
	}
	select {
	case pc.activityCh <- paused:
	default:
	}
}

func (w *WorkerClient) handleNotification(method string, raw json.RawMessage) {
	switch method {
	case "$/progress":
		pc := w.resolveTargetCall(raw)
		notifyActivity(pc, false)
		if pc == nil || pc.hooks == nil || pc.hooks.OnProgress == nil {
			return
		}
		var wrapped struct {
			Progress *contract.JobProgress `json:"progress"`
		}
		if err := json.Unmarshal(raw, &wrapped); err == nil && wrapped.Progress != nil {
			pc.hooks.OnProgress(*wrapped.Progress)
			return
		}
		var prog contract.JobProgress
		if err := json.Unmarshal(raw, &prog); err == nil {
			var wireProg struct {
				Current *int `json:"current"`
			}
			if err2 := json.Unmarshal(raw, &wireProg); err2 == nil && prog.Step == 0 && wireProg.Current != nil {
				prog.Step = *wireProg.Current
			}
			if prog.Kind == "" {
				prog.Kind = "generic"
			}
			pc.hooks.OnProgress(prog)
		}

	case "$/output":
		pc := w.resolveTargetCall(raw)
		notifyActivity(pc, false)
		if pc == nil || pc.hooks == nil || pc.hooks.OnOutput == nil {
			return
		}
		var payload struct {
			Stream string `json:"stream"`
			Line   string `json:"line"`
		}
		if err := json.Unmarshal(raw, &payload); err == nil {
			if payload.Stream == "" {
				payload.Stream = "stdout"
			}
			pc.hooks.OnOutput(payload.Stream, diag.RedactString(payload.Line))
		}

	case "$/log":
		pc := w.resolveTargetCall(raw)
		notifyActivity(pc, false)
		if w.stream == nil {
			return
		}
		var payload struct {
			TraceID string         `json:"traceId"`
			SpanID  string         `json:"spanId"`
			Level   string         `json:"level"`
			Name    string         `json:"name"`
			Message string         `json:"message"`
			Fields  map[string]any `json:"fields"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return
		}
		if payload.TraceID == "" && pc != nil {
			payload.TraceID = diag.TraceFrom(pc.ctx).ID
		}
		if payload.Level == "" {
			payload.Level = "info"
		}
		name := payload.Name
		if name == "" {
			name = payload.Message
		}
		if name == "" {
			name = "worker.log"
		}
		w.stream.RecordExternal(diag.Event{
			At:      time.Now().UTC(),
			TraceID: payload.TraceID,
			SpanID:  payload.SpanID,
			Source:  diag.WorkerSource(w.name),
			Level:   payload.Level,
			Name:    name,
			Fields:  payload.Fields,
		})

	case "$/prompt_request":
		pc := w.resolveTargetCall(raw)
		var wrapped struct {
			Prompt *contract.InteractivePrompt `json:"prompt"`
		}
		var prompt contract.InteractivePrompt
		if err := json.Unmarshal(raw, &wrapped); err == nil && wrapped.Prompt != nil {
			prompt = *wrapped.Prompt
		} else if err := json.Unmarshal(raw, &prompt); err != nil {
			return
		}
		w.promptWG.Add(1)
		go func() {
			defer w.promptWG.Done()
			if pc == nil || pc.hooks == nil || pc.hooks.OnPrompt == nil {
				_ = w.writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "$/prompt_reply",
					"params": map[string]any{
						"promptId":  prompt.PromptID,
						"value":     "",
						"cancelled": true,
					},
				})
				return
			}
			notifyActivity(pc, true)
			val, err := pc.hooks.OnPrompt(pc.ctx, prompt)
			notifyActivity(pc, false)
			if err != nil {
				_ = w.writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "$/prompt_reply",
					"params": map[string]any{
						"promptId":  prompt.PromptID,
						"value":     "",
						"cancelled": true,
					},
				})
				return
			}
			_ = w.writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"method":  "$/prompt_reply",
				"params": map[string]any{
					"promptId":  prompt.PromptID,
					"value":     val,
					"cancelled": false,
				},
			})
		}()
	}
}

func (w *WorkerClient) Close() error {
	if w.proc.Stdin() != nil {
		_ = w.proc.Stdin().Close()
	}
	w.procCancel()
	<-w.readerEnd
	w.promptWG.Wait()
	_ = w.proc.Wait()
	return nil
}

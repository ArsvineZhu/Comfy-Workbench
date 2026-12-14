package work

import (
	"cmp"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
)

type JobKind struct {
	Name   string
	Domain contract.ResourceDomain
	Run    func(ctx context.Context, j *Job) (any, error)
}
type EnqueueReq struct {
	Kind, Label, CallerID string
	Payload               any
	Resource              *contract.ResourceRef
	RequireApproval       bool
}
type activeJobHandle struct {
	cancel context.CancelFunc
	done   chan struct{}
}
type Engine struct {
	db                           *store.DB
	wp                           *store.WritePool
	stream                       *diag.Stream
	cfg                          *config.Handle
	bus                          *eventBus
	slots                        *slotTracker
	changeMu, activeMu           sync.Mutex
	prompts                      *promptRegistry
	kindsMu                      sync.RWMutex
	kinds                        map[string]JobKind
	active                       map[contract.JobID]*activeJobHandle
	stopping                     bool
	dispatchCh, stopCh, loopDone chan struct{}
	runWG                        sync.WaitGroup
}

func New(db *store.DB, wp *store.WritePool, stream *diag.Stream, cfg *config.Handle) *Engine {
	busCap, replayCap, lim := 256, 1024, SlotLimits{LocalGPU: 1, RemoteSession: 2, LocalCPU: 4, Network: 4}
	if cfg != nil {
		tun := cfg.Tuning()
		busCap, replayCap = tun.Work.Events.BusCapacity, tun.Work.Events.ReplayCapacity
		lim = SlotLimits{LocalGPU: tun.Work.Slots.LocalGpu, RemoteSession: tun.Work.Slots.RemoteSession, LocalCPU: tun.Work.Slots.LocalCpu, Network: tun.Work.Slots.Network}
	}
	e := &Engine{
		db: db, wp: wp, stream: stream, cfg: cfg, bus: newEventBus(busCap, replayCap), slots: newSlotTracker(lim),
		prompts: newPromptRegistry(), kinds: map[string]JobKind{}, active: map[contract.JobID]*activeJobHandle{},
		dispatchCh: make(chan struct{}, 1), stopCh: make(chan struct{}), loopDone: make(chan struct{}),
	}
	go e.schedulerLoop()
	return e
}
func (e *Engine) RegisterJob(kind JobKind) {
	e.kindsMu.Lock()
	e.kinds[kind.Name] = kind
	e.kindsMu.Unlock()
}
func (e *Engine) signalDispatch() {
	select {
	case e.dispatchCh <- struct{}{}:
	default:
	}
}
func newJobID() contract.JobID {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return contract.JobID(fmt.Sprintf("job_%d_%s", time.Now().UTC().UnixMilli(), hex.EncodeToString(b[:])))
}
func formatTS(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }
func parseTS(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}
func parseNullTS(ns sql.NullString) *time.Time {
	if !ns.Valid || ns.String == "" {
		return nil
	}
	ts := parseTS(ns.String)
	return &ts
}
func unmarshalNull[T any](ns sql.NullString) *T {
	var out T
	if !ns.Valid || ns.String == "" || json.Unmarshal([]byte(ns.String), &out) != nil {
		return nil
	}
	return &out
}
func emitJobUpdate(c *Change, v contract.JobView) {
	c.Emit(contract.EventJobUpdated{Job: v}, []string{"jobs", string(v.Domain)}, v.Resource, contract.SensMetadata)
}
func (e *Engine) Enqueue(ctx context.Context, c *Change, req EnqueueReq) (contract.JobID, error) {
	e.kindsMu.RLock()
	kind, ok := e.kinds[req.Kind]
	e.kindsMu.RUnlock()
	if !ok {
		return "", diag.NewFault(contract.ErrValidation, fmt.Sprintf("unregistered job kind %q", req.Kind), map[string]any{"kind": req.Kind})
	}
	payloadBytes := []byte(`{}`)
	if req.Payload != nil {
		var err error
		if payloadBytes, err = json.Marshal(req.Payload); err != nil {
			return "", diag.Wrap(err, contract.ErrValidation, "invalid job payload", nil)
		}
	}
	tr, id, now := diag.TraceFrom(ctx), newJobID(), time.Now().UTC()
	status, label, callerID := contract.JobQueued, cmp.Or(req.Label, req.Kind), cmp.Or(req.CallerID, "owner")
	if req.RequireApproval {
		status = contract.JobAwaitingApproval
	}
	var resKind, resID sql.NullString
	if req.Resource != nil {
		resKind, resID = sql.NullString{String: string(req.Resource.Kind), Valid: true}, sql.NullString{String: req.Resource.ID, Valid: true}
	}
	insert := func(ch *Change) error {
		if _, err := ch.Tx().ExecContext(ctx, `INSERT INTO jobs (id, kind, domain, label, status, caller_id, trace_id, resource_kind, resource_id, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			string(id), kind.Name, string(kind.Domain), label, string(status), callerID, tr.ID, resKind, resID, string(payloadBytes), formatTS(now), formatTS(now)); err != nil {
			return err
		}
		emitJobUpdate(ch, contract.JobView{ID: id, Kind: kind.Name, Domain: kind.Domain, Label: label, Status: status, CallerID: callerID, TraceID: tr.ID, Resource: req.Resource, CreatedAt: now, UpdatedAt: now})
		if status == contract.JobQueued {
			ch.onCommit(e.signalDispatch)
		}
		return nil
	}
	if c != nil {
		return id, insert(c)
	}
	return id, e.Change(ctx, insert)
}

const selectJobCols = `id, kind, domain, label, status, caller_id, trace_id, resource_kind, resource_id, payload_json, progress_json, result_json, error_json, pending_prompt_json, created_at, started_at, finished_at, updated_at`

func scanJobRow(scanner interface{ Scan(dest ...any) error }) (contract.JobView, string, error) {
	var (
		idStr, kind, domain, label, status, callerID, traceID, payloadJSON, createdStr, updatedStr string
		resKind, resID, progressJSON, resultJSON, errorJSON, promptJSON, startedStr, finishedStr   sql.NullString
	)
	if err := scanner.Scan(&idStr, &kind, &domain, &label, &status, &callerID, &traceID, &resKind, &resID, &payloadJSON, &progressJSON, &resultJSON, &errorJSON, &promptJSON, &createdStr, &startedStr, &finishedStr, &updatedStr); err != nil {
		return contract.JobView{}, "", err
	}
	v := contract.JobView{
		ID: contract.JobID(idStr), Kind: kind, Domain: contract.ResourceDomain(domain), Label: label,
		Status: contract.JobStatus(status), CallerID: callerID, TraceID: traceID,
		Progress: unmarshalNull[contract.JobProgress](progressJSON), Error: unmarshalNull[contract.APIError](errorJSON),
		PendingPrompt: unmarshalNull[contract.InteractivePrompt](promptJSON),
		CreatedAt:     parseTS(createdStr), StartedAt: parseNullTS(startedStr), FinishedAt: parseNullTS(finishedStr), UpdatedAt: parseTS(updatedStr),
	}
	if resKind.Valid && resID.Valid {
		v.Resource = &contract.ResourceRef{Kind: contract.ResourceKind(resKind.String), ID: resID.String}
	}
	if resultJSON.Valid && resultJSON.String != "" {
		v.Result = json.RawMessage(resultJSON.String)
	}
	return v, payloadJSON, nil
}
func readJobQ(ctx context.Context, q store.Querier, id contract.JobID) (contract.JobView, string, error) {
	v, payload, err := scanJobRow(q.QueryRowContext(ctx, `SELECT `+selectJobCols+` FROM jobs WHERE id = ?`, string(id)))
	if errors.Is(err, sql.ErrNoRows) {
		return contract.JobView{}, "", diag.NewFault(contract.ErrNotFound, fmt.Sprintf("job %s not found", id), map[string]any{"jobId": string(id)})
	}
	return v, payload, err
}
func queryRowsQ[T any](ctx context.Context, q store.Querier, query string, args []any, scan func(*sql.Rows) (T, error)) ([]T, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	out := make([]T, 0)
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			_ = rows.Close()
			return nil, err
		}
		out = append(out, item)
	}
	if err := cmp.Or(rows.Err(), rows.Close()); err != nil {
		_ = rows.Close()
		return nil, err
	}
	return out, nil
}
func readRows[T any](ctx context.Context, db *store.DB, query string, args []any, scan func(*sql.Rows) (T, error)) ([]T, error) {
	var out []T
	return out, db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var err error
		out, err = queryRowsQ(ctx, q, query, args, scan)
		return err
	})
}
func (e *Engine) View(ctx context.Context, jobID contract.JobID) (contract.JobView, error) {
	var out contract.JobView
	return out, e.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var err error
		out, _, err = readJobQ(ctx, q, jobID)
		return err
	})
}
func (e *Engine) List(ctx context.Context, statusFilter *contract.JobStatus, limit int) ([]contract.JobView, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	query, args := `SELECT `+selectJobCols+` FROM jobs ORDER BY created_at DESC LIMIT ?`, []any{limit}
	if statusFilter != nil && *statusFilter != "" {
		query, args = `SELECT `+selectJobCols+` FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?`, []any{string(*statusFilter), limit}
	}
	return readRows(ctx, e.db, query, args, func(rows *sql.Rows) (contract.JobView, error) {
		v, _, err := scanJobRow(rows)
		return v, err
	})
}
func (e *Engine) Outputs(ctx context.Context, jobID contract.JobID, afterSeq int64, limit int) ([]contract.JobOutputLine, error) {
	if limit <= 0 || limit > 5000 {
		limit = 1000
	}
	if _, err := e.View(ctx, jobID); err != nil {
		return nil, err
	}
	return readRows(ctx, e.db, `SELECT seq, at, stream, line FROM job_outputs WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, []any{string(jobID), afterSeq, limit}, func(rows *sql.Rows) (contract.JobOutputLine, error) {
		var line contract.JobOutputLine
		var atStr string
		err := rows.Scan(&line.Seq, &atStr, &line.Stream, &line.Line)
		line.JobID, line.At = jobID, parseTS(atStr)
		return line, err
	})
}
func (e *Engine) resolveApproval(ctx context.Context, jobID contract.JobID, approve bool, reason string) (contract.JobView, error) {
	var updated contract.JobView
	return updated, e.Change(ctx, func(c *Change) error {
		v, _, err := readJobQ(ctx, c.Tx(), jobID)
		if err != nil {
			return err
		}
		if v.Status != contract.JobAwaitingApproval {
			return diag.NewFault(contract.ErrConflict, fmt.Sprintf("job %s is %s, not awaitingApproval", jobID, v.Status), map[string]any{"status": string(v.Status)})
		}
		now := time.Now().UTC()
		if approve {
			if _, err := c.Tx().ExecContext(ctx, `UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?`, string(contract.JobQueued), formatTS(now), string(jobID)); err != nil {
				return err
			}
			v.Status, v.UpdatedAt = contract.JobQueued, now
			c.onCommit(e.signalDispatch)
		} else {
			apiErr := contract.APIError{Code: contract.ErrForbidden, Message: diag.RedactString(cmp.Or(reason, "job rejected by owner")), TraceID: v.TraceID}
			b, mErr := json.Marshal(apiErr)
			if mErr != nil {
				return mErr
			}
			if _, err := c.Tx().ExecContext(ctx, `UPDATE jobs SET status = ?, error_json = ?, finished_at = ?, updated_at = ? WHERE id = ?`, string(contract.JobCancelled), string(b), formatTS(now), formatTS(now), string(jobID)); err != nil {
				return err
			}
			v.Status, v.Error, v.FinishedAt, v.UpdatedAt = contract.JobCancelled, &apiErr, &now, now
		}
		updated = v
		emitJobUpdate(c, v)
		return nil
	})
}
func (e *Engine) Approve(ctx context.Context, jobID contract.JobID) (contract.JobView, error) {
	return e.resolveApproval(ctx, jobID, true, "")
}
func (e *Engine) Reject(ctx context.Context, jobID contract.JobID, reason string) (contract.JobView, error) {
	return e.resolveApproval(ctx, jobID, false, reason)
}
func (e *Engine) waitForActiveCancel(ctx context.Context, jobID contract.JobID, h *activeJobHandle) (contract.JobView, error) {
	h.cancel()
	select {
	case <-h.done:
	case <-ctx.Done():
		return contract.JobView{}, ctx.Err()
	case <-time.After(3 * time.Second):
	}
	return e.View(ctx, jobID)
}
func (e *Engine) Cancel(ctx context.Context, jobID contract.JobID) (contract.JobView, error) {
	e.activeMu.Lock()
	handle, isRunning := e.active[jobID]
	e.activeMu.Unlock()
	if isRunning {
		return e.waitForActiveCancel(ctx, jobID, handle)
	}
	var updated contract.JobView
	if err := e.Change(ctx, func(c *Change) error {
		v, _, err := readJobQ(ctx, c.Tx(), jobID)
		if err != nil || v.Status == contract.JobCancelled || v.Status == contract.JobRunning || v.Status == contract.JobWaitingInput {
			updated = v
			return err
		}
		if v.Status.IsTerminal() {
			return diag.NewFault(contract.ErrConflict, fmt.Sprintf("job %s already finished with status %s", jobID, v.Status), map[string]any{"status": string(v.Status)})
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(ctx, `UPDATE jobs SET status = ?, pending_prompt_json = NULL, finished_at = ?, updated_at = ? WHERE id = ?`, string(contract.JobCancelled), formatTS(now), formatTS(now), string(jobID)); err != nil {
			return err
		}
		v.Status, v.PendingPrompt, v.FinishedAt, v.UpdatedAt = contract.JobCancelled, nil, &now, now
		updated = v
		emitJobUpdate(c, v)
		return nil
	}); err != nil {
		return contract.JobView{}, err
	}
	if updated.Status == contract.JobRunning || updated.Status == contract.JobWaitingInput {
		e.activeMu.Lock()
		h, ok := e.active[jobID]
		e.activeMu.Unlock()
		if ok {
			return e.waitForActiveCancel(ctx, jobID, h)
		}
		return e.View(ctx, jobID)
	}
	return updated, nil
}
func (e *Engine) HasActiveJobs() bool {
	e.activeMu.Lock()
	n := len(e.active)
	e.activeMu.Unlock()
	if n > 0 || e.slots.totalActive() > 0 {
		return true
	}
	var count int
	_ = e.db.Read(context.Background(), func(ctx context.Context, q store.Querier) error {
		return q.QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE status IN ('queued', 'awaitingApproval', 'running', 'waitingInput')`).Scan(&count)
	})
	return count > 0
}
func (e *Engine) ReconcileOnBoot(ctx context.Context) error {
	err := e.Change(ctx, func(c *Change) error {
		stale, err := queryRowsQ(ctx, c.Tx(), `SELECT `+selectJobCols+` FROM jobs WHERE status IN ('running', 'waitingInput')`, nil, func(rows *sql.Rows) (contract.JobView, error) {
			v, _, err := scanJobRow(rows)
			return v, err
		})
		if err != nil {
			return err
		}
		now := time.Now().UTC()
		for _, v := range stale {
			apiErr := contract.APIError{Code: contract.ErrHostBoot, Message: "job interrupted by previous host shutdown", TraceID: v.TraceID}
			b, mErr := json.Marshal(apiErr)
			if mErr != nil {
				return mErr
			}
			if _, err := c.Tx().ExecContext(ctx, `UPDATE jobs SET status = ?, pending_prompt_json = NULL, error_json = ?, finished_at = ?, updated_at = ? WHERE id = ?`, string(contract.JobInterrupted), string(b), formatTS(now), formatTS(now), string(v.ID)); err != nil {
				return err
			}
			v.Status, v.PendingPrompt, v.Error, v.FinishedAt, v.UpdatedAt = contract.JobInterrupted, nil, &apiErr, &now, now
			emitJobUpdate(c, v)
		}
		return nil
	})
	if err == nil {
		e.signalDispatch()
	}
	return err
}
func (e *Engine) schedulerLoop() {
	defer close(e.loopDone)
	for {
		select {
		case <-e.stopCh:
			return
		case <-e.dispatchCh:
			e.dispatchReadyJobs()
		}
	}
}
func (e *Engine) isStopping() bool {
	e.activeMu.Lock()
	defer e.activeMu.Unlock()
	return e.stopping
}
func (e *Engine) dispatchReadyJobs() {
	if e.isStopping() {
		return
	}
	type candRow struct {
		id     contract.JobID
		kind   string
		domain contract.ResourceDomain
	}
	candidates, err := readRows(context.Background(), e.db, `SELECT id, kind, domain FROM jobs WHERE status = 'queued' ORDER BY created_at ASC`, nil, func(rows *sql.Rows) (candRow, error) {
		var idStr, kindStr, domStr string
		err := rows.Scan(&idStr, &kindStr, &domStr)
		return candRow{id: contract.JobID(idStr), kind: kindStr, domain: contract.ResourceDomain(domStr)}, err
	})
	if err != nil {
		return
	}
	for _, cand := range candidates {
		e.kindsMu.RLock()
		jk, hasKind := e.kinds[cand.kind]
		e.kindsMu.RUnlock()
		if !hasKind || !e.slots.tryAcquire(cand.domain) {
			continue
		}
		var (
			startedView contract.JobView
			payloadStr  string
			claimed     bool
			handle      *activeJobHandle
			jobCtx      context.Context
		)
		if txErr := e.Change(context.Background(), func(c *Change) error {
			if e.isStopping() {
				return nil
			}
			v, payload, readErr := readJobQ(context.Background(), c.Tx(), cand.id)
			if readErr != nil || v.Status != contract.JobQueued {
				return readErr
			}
			now := time.Now().UTC()
			if _, err := c.Tx().ExecContext(context.Background(), `UPDATE jobs SET status = ?, started_at = ?, updated_at = ? WHERE id = ?`, string(contract.JobRunning), formatTS(now), formatTS(now), string(cand.id)); err != nil {
				return err
			}
			v.Status, v.StartedAt, v.UpdatedAt = contract.JobRunning, &now, now
			startedView, payloadStr, claimed = v, payload, true
			var cancel context.CancelFunc
			jobCtx, cancel = context.WithCancel(diag.WithTrace(context.Background(), diag.Trace{ID: v.TraceID, SpanID: "job"}))
			handle = &activeJobHandle{cancel: cancel, done: make(chan struct{})}
			e.activeMu.Lock()
			e.active[v.ID] = handle
			e.activeMu.Unlock()
			emitJobUpdate(c, v)
			return nil
		}); txErr != nil || !claimed {
			e.slots.release(cand.domain)
			continue
		}
		e.runWG.Add(1)
		go e.executeJob(jobCtx, handle, jk, startedView, payloadStr)
	}
}
func (e *Engine) executeJob(ctx context.Context, handle *activeJobHandle, jk JobKind, view contract.JobView, payloadStr string) {
	defer e.runWG.Done()
	defer close(handle.done)
	defer func() {
		handle.cancel()
		e.activeMu.Lock()
		delete(e.active, view.ID)
		e.activeMu.Unlock()
		e.slots.release(view.Domain)
		e.signalDispatch()
	}()
	j := &Job{engine: e, ctx: ctx, id: view.ID, domain: view.Domain, resource: view.Resource, trace: diag.TraceFrom(ctx), rawPayload: []byte(payloadStr)}
	var maxSeq int64
	_ = e.db.Read(context.Background(), func(rctx context.Context, q store.Querier) error {
		return q.QueryRowContext(rctx, `SELECT COALESCE(MAX(seq), 0) FROM job_outputs WHERE job_id = ?`, string(view.ID)).Scan(&maxSeq)
	})
	j.outputSeq.Store(maxSeq)
	var res any
	var runErr error
	func() {
		defer func() {
			if p := recover(); p != nil {
				runErr = diag.NewFault(contract.ErrInternal, fmt.Sprintf("job handler panic: %v", p), nil)
			}
		}()
		res, runErr = jk.Run(ctx, j)
	}()
	shuttingDown := e.isStopping()
	_ = e.Change(context.Background(), func(c *Change) error {
		cur, _, err := readJobQ(context.Background(), c.Tx(), view.ID)
		if err != nil || cur.Status.IsTerminal() {
			return err
		}
		now, finalStatus := time.Now().UTC(), contract.JobSucceeded
		var resCol, errCol sql.NullString
		if runErr == nil && ctx.Err() == nil {
			if res != nil {
				if b, err := json.Marshal(res); err == nil {
					resCol, cur.Result = sql.NullString{String: string(b), Valid: true}, json.RawMessage(b)
				}
			}
		} else {
			finalStatus = contract.JobFailed
			cause := runErr
			if cause == nil {
				cause = ctx.Err()
			}
			if shuttingDown && errors.Is(cause, context.Canceled) {
				finalStatus = contract.JobInterrupted
			} else if errors.Is(cause, context.Canceled) || diag.CodeOf(cause) == contract.ErrCancelled {
				finalStatus = contract.JobCancelled
			}
			if finalStatus == contract.JobFailed && e.stream != nil {
				e.stream.LogFailure(ctx, "job."+jk.Name, cause)
			}
			if finalStatus != contract.JobCancelled || runErr != nil {
				proj := diag.Project(ctx, cause)
				if finalStatus == contract.JobInterrupted {
					proj.Code = contract.ErrHostBoot
					if proj.Message == "" || proj.Message == context.Canceled.Error() {
						proj.Message = "job interrupted by host shutdown"
					}
				}
				if b, err := json.Marshal(proj); err == nil {
					errCol = sql.NullString{String: string(b), Valid: true}
				}
				cur.Error = &proj
			}
		}
		if _, err := c.Tx().ExecContext(context.Background(), `UPDATE jobs SET status = ?, result_json = ?, error_json = ?, pending_prompt_json = NULL, finished_at = ?, updated_at = ? WHERE id = ?`,
			string(finalStatus), resCol, errCol, formatTS(now), formatTS(now), string(view.ID)); err != nil {
			return err
		}
		cur.Status, cur.PendingPrompt, cur.FinishedAt, cur.UpdatedAt = finalStatus, nil, &now, now
		emitJobUpdate(c, cur)
		return nil
	})
}
func (e *Engine) Shutdown(ctx context.Context) error {
	e.activeMu.Lock()
	if e.stopping {
		e.activeMu.Unlock()
		return nil
	}
	e.stopping = true
	handles := make([]*activeJobHandle, 0, len(e.active))
	for _, h := range e.active {
		handles = append(handles, h)
	}
	e.activeMu.Unlock()
	close(e.stopCh)
	<-e.loopDone
	for _, h := range handles {
		h.cancel()
	}
	grace := 5 * time.Second
	if e.cfg != nil && e.cfg.Tuning().Work.ShutdownGrace > 0 {
		grace = e.cfg.Tuning().Work.ShutdownGrace
	}
	waitDone := make(chan struct{})
	go func() { e.runWG.Wait(); close(waitDone) }()
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-waitDone:
	case <-timer.C:
	case <-ctx.Done():
	}
	e.bus.close()
	return nil
}

type Job struct {
	engine     *Engine
	ctx        context.Context
	id         contract.JobID
	domain     contract.ResourceDomain
	resource   *contract.ResourceRef
	trace      diag.Trace
	rawPayload []byte
	outputSeq  atomic.Int64
}

func (j *Job) ID() contract.JobID { return j.id }
func (j *Job) Trace() diag.Trace  { return j.trace }
func (j *Job) Payload(dst any) error {
	if len(j.rawPayload) == 0 {
		return nil
	}
	return json.Unmarshal(j.rawPayload, dst)
}
func (j *Job) mutateActive(fn func(tctx context.Context, c *Change, cur *contract.JobView, now time.Time) error) error {
	tctx := diag.WithTrace(context.Background(), j.trace)
	return j.engine.Change(tctx, func(c *Change) error {
		cur, _, err := readJobQ(tctx, c.Tx(), j.id)
		if err != nil {
			return err
		}
		return fn(tctx, c, &cur, time.Now().UTC())
	})
}
func (j *Job) Progress(p contract.JobProgress) {
	if b, err := json.Marshal(p); err == nil {
		_ = j.mutateActive(func(tctx context.Context, c *Change, cur *contract.JobView, now time.Time) error {
			if cur.Status.IsTerminal() {
				return nil
			}
			if _, err := c.Tx().ExecContext(tctx, `UPDATE jobs SET progress_json = ?, updated_at = ? WHERE id = ?`, string(b), formatTS(now), string(j.id)); err != nil {
				return err
			}
			cp := p
			cur.Progress, cur.UpdatedAt = &cp, now
			emitJobUpdate(c, *cur)
			return nil
		})
	}
}
func (j *Job) Output(stream, line string) {
	stream, clean, seq, now := cmp.Or(stream, "stdout"), diag.RedactString(line), j.outputSeq.Add(1), time.Now().UTC()
	ctx := diag.WithTrace(context.Background(), j.trace)
	_ = j.engine.Change(ctx, func(c *Change) error {
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO job_outputs (job_id, seq, at, stream, line) VALUES (?, ?, ?, ?, ?)`, string(j.id), seq, formatTS(now), stream, clean); err != nil {
			return err
		}
		c.Emit(contract.EventJobOutput{Output: contract.JobOutputLine{JobID: j.id, Seq: seq, At: now, Stream: stream, Line: clean}}, []string{"jobs", string(j.domain)}, j.resource, contract.SensMetadata)
		return nil
	})
}
func (j *Job) clearWaitingPrompt() {
	_ = j.mutateActive(func(tctx context.Context, c *Change, cur *contract.JobView, now time.Time) error {
		if cur.Status != contract.JobWaitingInput {
			return nil
		}
		if _, err := c.Tx().ExecContext(tctx, `UPDATE jobs SET status = ?, pending_prompt_json = NULL, updated_at = ? WHERE id = ?`, string(contract.JobRunning), formatTS(now), string(j.id)); err != nil {
			return err
		}
		cur.Status, cur.PendingPrompt, cur.UpdatedAt = contract.JobRunning, nil, now
		emitJobUpdate(c, *cur)
		return nil
	})
}
func (j *Job) AwaitInput(ctx context.Context, prompt contract.InteractivePrompt) (string, error) {
	if prompt.PromptID == "" {
		var b [6]byte
		_, _ = rand.Read(b[:])
		prompt.PromptID = "prm_" + hex.EncodeToString(b[:])
	}
	waiter, err := j.engine.prompts.register(j.id, prompt.PromptID)
	if err != nil {
		return "", err
	}
	defer j.engine.prompts.unregister(j.id, waiter)
	promptBytes, err := json.Marshal(prompt)
	if err != nil {
		return "", err
	}
	if err := j.mutateActive(func(tctx context.Context, c *Change, cur *contract.JobView, now time.Time) error {
		if cur.Status.IsTerminal() {
			return diag.NewFault(contract.ErrCancelled, "job already terminated", nil)
		}
		if _, err := c.Tx().ExecContext(tctx, `UPDATE jobs SET status = ?, pending_prompt_json = ?, updated_at = ? WHERE id = ?`, string(contract.JobWaitingInput), string(promptBytes), formatTS(now), string(j.id)); err != nil {
			return err
		}
		cp := prompt
		cur.Status, cur.PendingPrompt, cur.UpdatedAt = contract.JobWaitingInput, &cp, now
		emitJobUpdate(c, *cur)
		c.Emit(contract.EventJobPrompt{JobID: j.id, Prompt: prompt}, []string{"jobs", string(j.domain)}, j.resource, contract.SensMetadata)
		return nil
	}); err != nil {
		return "", err
	}
	select {
	case val := <-waiter.replyCh:
		j.clearWaitingPrompt()
		return val, nil
	case <-ctx.Done():
		if j.ctx != nil && j.ctx.Err() == nil {
			j.clearWaitingPrompt()
		}
		return "", ctx.Err()
	}
}

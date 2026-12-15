package work

import (
	"cmp"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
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
	busCap := 256
	replayCap := 1024
	lim := SlotLimits{LocalGPU: 1, RemoteSession: 2, LocalCPU: 4, Network: 4}
	if cfg != nil {
		tun := cfg.Tuning()
		busCap = tun.Work.Events.BusCapacity
		replayCap = tun.Work.Events.ReplayCapacity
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
	tr := diag.TraceFrom(ctx)
	id := newJobID()
	now := time.Now().UTC()
	status := contract.JobQueued
	label := cmp.Or(req.Label, req.Kind)
	callerID := cmp.Or(req.CallerID, "owner")
	if req.RequireApproval {
		status = contract.JobAwaitingApproval
	}
	var resKind, resID sql.NullString
	if req.Resource != nil {
		resKind = sql.NullString{String: string(req.Resource.Kind), Valid: true}
		resID = sql.NullString{String: req.Resource.ID, Valid: true}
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
	query := `SELECT ` + selectJobCols + ` FROM jobs ORDER BY created_at DESC LIMIT ?`
	args := []any{limit}
	if statusFilter != nil && *statusFilter != "" {
		query = `SELECT ` + selectJobCols + ` FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?`
		args = []any{string(*statusFilter), limit}
	}
	return readRows(ctx, e.db, query, args, func(rows *sql.Rows) (contract.JobView, error) {
		v, _, err := scanJobRow(rows)
		return v, err
	})
}

func (e *Engine) ActiveCounts(ctx context.Context) (int, int, error) {
	var running, awaiting int
	err := e.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `SELECT status, COUNT(*) FROM jobs WHERE status IN ('running', 'waitingInput', 'awaitingApproval') GROUP BY status`)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var st string
			var cnt int
			if err := rows.Scan(&st, &cnt); err != nil {
				return err
			}
			if contract.JobStatus(st) == contract.JobAwaitingApproval {
				awaiting += cnt
			} else {
				running += cnt
			}
		}
		return rows.Err()
	})
	return running, awaiting, err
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
		line.JobID = jobID
		line.At = parseTS(atStr)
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
			v.Status = contract.JobQueued
			v.UpdatedAt = now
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
			v.Status = contract.JobCancelled
			v.Error = &apiErr
			v.FinishedAt = &now
			v.UpdatedAt = now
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
		v.Status = contract.JobCancelled
		v.PendingPrompt = nil
		v.FinishedAt = &now
		v.UpdatedAt = now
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
			v.Status = contract.JobInterrupted
			v.PendingPrompt = nil
			v.Error = &apiErr
			v.FinishedAt = &now
			v.UpdatedAt = now
			emitJobUpdate(c, v)
		}
		return nil
	})
	if err == nil {
		e.signalDispatch()
	}
	return err
}

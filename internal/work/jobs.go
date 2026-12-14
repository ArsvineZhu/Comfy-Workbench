package work

import (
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
	Kind            string
	Label           string
	CallerID        string
	Payload         any
	Resource        *contract.ResourceRef
	RequireApproval bool
}

type activeJobHandle struct {
	cancel context.CancelFunc
	done   chan struct{}
}

type Engine struct {
	db     *store.DB
	wp     *store.WritePool
	stream *diag.Stream
	cfg    *config.Handle
	bus    *eventBus
	slots  *slotTracker

	prompts *promptRegistry

	kindsMu sync.RWMutex
	kinds   map[string]JobKind

	activeMu sync.Mutex
	active   map[contract.JobID]*activeJobHandle
	stopping bool

	dispatchCh chan struct{}
	stopCh     chan struct{}
	loopDone   chan struct{}
	runWG      sync.WaitGroup
}

func New(db *store.DB, wp *store.WritePool, stream *diag.Stream, cfg *config.Handle) *Engine {
	busCap := 256
	replayCap := 1024
	lim := SlotLimits{LocalGPU: 1, RemoteSession: 2, LocalCPU: 4, Network: 4}
	if cfg != nil {
		tun := cfg.Tuning()
		busCap = tun.Work.Events.BusCapacity
		replayCap = tun.Work.Events.ReplayCapacity
		lim = SlotLimits{
			LocalGPU:      tun.Work.Slots.LocalGpu,
			RemoteSession: tun.Work.Slots.RemoteSession,
			LocalCPU:      tun.Work.Slots.LocalCpu,
			Network:       tun.Work.Slots.Network,
		}
	}

	e := &Engine{
		db:         db,
		wp:         wp,
		stream:     stream,
		cfg:        cfg,
		bus:        newEventBus(busCap, replayCap),
		slots:      newSlotTracker(lim),
		prompts:    newPromptRegistry(),
		kinds:      map[string]JobKind{},
		active:     map[contract.JobID]*activeJobHandle{},
		dispatchCh: make(chan struct{}, 1),
		stopCh:     make(chan struct{}),
		loopDone:   make(chan struct{}),
	}
	go e.schedulerLoop()
	return e
}

func (e *Engine) RegisterJob(kind JobKind) {
	e.kindsMu.Lock()
	defer e.kindsMu.Unlock()
	e.kinds[kind.Name] = kind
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

func formatTS(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}

func parseTS(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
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
		payloadBytes, err = json.Marshal(req.Payload)
		if err != nil {
			return "", diag.Wrap(err, contract.ErrValidation, "invalid job payload", nil)
		}
	}

	tr := diag.TraceFrom(ctx)
	if tr.ID == "" {
		tr = diag.NewTrace()
	}

	id := newJobID()
	now := time.Now().UTC()
	status := contract.JobQueued
	if req.RequireApproval {
		status = contract.JobAwaitingApproval
	}
	label := req.Label
	if label == "" {
		label = req.Kind
	}
	callerID := req.CallerID
	if callerID == "" {
		callerID = "owner"
	}

	var resKind, resID sql.NullString
	if req.Resource != nil {
		resKind = sql.NullString{String: string(req.Resource.Kind), Valid: true}
		resID = sql.NullString{String: req.Resource.ID, Valid: true}
	}

	insertInChange := func(ch *Change) error {
		_, err := ch.Tx().ExecContext(ctx, `
			INSERT INTO jobs (
				id, kind, domain, label, status, caller_id, trace_id,
				resource_kind, resource_id, payload_json,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			string(id), kind.Name, string(kind.Domain), label, string(status), callerID, tr.ID,
			resKind, resID, string(payloadBytes),
			formatTS(now), formatTS(now),
		)
		if err != nil {
			return err
		}
		view := contract.JobView{
			ID:        id,
			Kind:      kind.Name,
			Domain:    kind.Domain,
			Label:     label,
			Status:    status,
			CallerID:  callerID,
			TraceID:   tr.ID,
			Resource:  req.Resource,
			CreatedAt: now,
			UpdatedAt: now,
		}
		ch.Emit(contract.EventJobUpdated{Job: view}, []string{"jobs", string(kind.Domain)}, req.Resource, contract.SensMetadata)
		if status == contract.JobQueued {
			ch.onCommit(e.signalDispatch)
		}
		return nil
	}

	if c != nil {
		if err := insertInChange(c); err != nil {
			return "", err
		}
		return id, nil
	}
	if err := e.Change(ctx, insertInChange); err != nil {
		return "", err
	}
	return id, nil
}

func scanJobRow(scanner interface{ Scan(dest ...any) error }) (contract.JobView, string, error) {
	var (
		idStr, kind, domain, label, status, callerID, traceID string
		resKind, resID                                        sql.NullString
		payloadJSON                                           string
		progressJSON, resultJSON, errorJSON, promptJSON       sql.NullString
		createdStr, updatedStr                                string
		startedStr, finishedStr                               sql.NullString
	)
	err := scanner.Scan(
		&idStr, &kind, &domain, &label, &status, &callerID, &traceID,
		&resKind, &resID, &payloadJSON,
		&progressJSON, &resultJSON, &errorJSON, &promptJSON,
		&createdStr, &startedStr, &finishedStr, &updatedStr,
	)
	if err != nil {
		return contract.JobView{}, "", err
	}

	v := contract.JobView{
		ID:        contract.JobID(idStr),
		Kind:      kind,
		Domain:    contract.ResourceDomain(domain),
		Label:     label,
		Status:    contract.JobStatus(status),
		CallerID:  callerID,
		TraceID:   traceID,
		CreatedAt: parseTS(createdStr),
		UpdatedAt: parseTS(updatedStr),
	}
	if resKind.Valid && resID.Valid {
		v.Resource = &contract.ResourceRef{
			Kind: contract.ResourceKind(resKind.String),
			ID:   resID.String,
		}
	}
	if progressJSON.Valid && progressJSON.String != "" {
		var p contract.JobProgress
		if json.Unmarshal([]byte(progressJSON.String), &p) == nil {
			v.Progress = &p
		}
	}
	if resultJSON.Valid && resultJSON.String != "" {
		v.Result = json.RawMessage(resultJSON.String)
	}
	if errorJSON.Valid && errorJSON.String != "" {
		var apiErr contract.APIError
		if json.Unmarshal([]byte(errorJSON.String), &apiErr) == nil {
			v.Error = &apiErr
		}
	}
	if promptJSON.Valid && promptJSON.String != "" {
		var pr contract.InteractivePrompt
		if json.Unmarshal([]byte(promptJSON.String), &pr) == nil {
			v.PendingPrompt = &pr
		}
	}
	if startedStr.Valid && startedStr.String != "" {
		ts := parseTS(startedStr.String)
		v.StartedAt = &ts
	}
	if finishedStr.Valid && finishedStr.String != "" {
		ts := parseTS(finishedStr.String)
		v.FinishedAt = &ts
	}
	return v, payloadJSON, nil
}

const selectJobCols = `
	id, kind, domain, label, status, caller_id, trace_id,
	resource_kind, resource_id, payload_json,
	progress_json, result_json, error_json, pending_prompt_json,
	created_at, started_at, finished_at, updated_at
`

func readJobTx(ctx context.Context, tx *sql.Tx, id contract.JobID) (contract.JobView, string, error) {
	row := tx.QueryRowContext(ctx, `SELECT `+selectJobCols+` FROM jobs WHERE id = ?`, string(id))
	v, payload, err := scanJobRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return contract.JobView{}, "", diag.NewFault(contract.ErrNotFound, fmt.Sprintf("job %s not found", id), map[string]any{"jobId": string(id)})
	}
	return v, payload, err
}

func (e *Engine) View(ctx context.Context, jobID contract.JobID) (contract.JobView, error) {
	var out contract.JobView
	err := e.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		row := q.QueryRowContext(ctx, `SELECT `+selectJobCols+` FROM jobs WHERE id = ?`, string(jobID))
		v, _, err := scanJobRow(row)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("job %s not found", jobID), map[string]any{"jobId": string(jobID)})
		}
		out = v
		return err
	})
	return out, err
}

func (e *Engine) List(ctx context.Context, statusFilter *contract.JobStatus, limit int) ([]contract.JobView, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	var out []contract.JobView
	err := e.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var (
			rows *sql.Rows
			err  error
		)
		if statusFilter != nil && *statusFilter != "" {
			rows, err = q.QueryContext(ctx, `SELECT `+selectJobCols+` FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?`, string(*statusFilter), limit)
		} else {
			rows, err = q.QueryContext(ctx, `SELECT `+selectJobCols+` FROM jobs ORDER BY created_at DESC LIMIT ?`, limit)
		}
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			v, _, err := scanJobRow(rows)
			if err != nil {
				return err
			}
			out = append(out, v)
		}
		return rows.Err()
	})
	if out == nil {
		out = []contract.JobView{}
	}
	return out, err
}

func (e *Engine) Outputs(ctx context.Context, jobID contract.JobID, afterSeq int64, limit int) ([]contract.JobOutputLine, error) {
	if limit <= 0 || limit > 5000 {
		limit = 1000
	}
	if _, err := e.View(ctx, jobID); err != nil {
		return nil, err
	}
	var out []contract.JobOutputLine
	err := e.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `
			SELECT seq, at, stream, line
			FROM job_outputs
			WHERE job_id = ? AND seq > ?
			ORDER BY seq ASC
			LIMIT ?`, string(jobID), afterSeq, limit)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var line contract.JobOutputLine
			var atStr string
			if err := rows.Scan(&line.Seq, &atStr, &line.Stream, &line.Line); err != nil {
				return err
			}
			line.JobID = jobID
			line.At = parseTS(atStr)
			out = append(out, line)
		}
		return rows.Err()
	})
	if out == nil {
		out = []contract.JobOutputLine{}
	}
	return out, err
}

func (e *Engine) Approve(ctx context.Context, jobID contract.JobID) (contract.JobView, error) {
	var updated contract.JobView
	err := e.Change(ctx, func(c *Change) error {
		v, _, err := readJobTx(ctx, c.Tx(), jobID)
		if err != nil {
			return err
		}
		if v.Status != contract.JobAwaitingApproval {
			return diag.NewFault(contract.ErrConflict, fmt.Sprintf("job %s is %s, not awaitingApproval", jobID, v.Status), map[string]any{"status": string(v.Status)})
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(ctx, `UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?`,
			string(contract.JobQueued), formatTS(now), string(jobID)); err != nil {
			return err
		}
		v.Status = contract.JobQueued
		v.UpdatedAt = now
		updated = v
		c.Emit(contract.EventJobUpdated{Job: v}, []string{"jobs", string(v.Domain)}, v.Resource, contract.SensMetadata)
		c.onCommit(e.signalDispatch)
		return nil
	})
	return updated, err
}

func (e *Engine) Reject(ctx context.Context, jobID contract.JobID, reason string) (contract.JobView, error) {
	if reason == "" {
		reason = "job rejected by owner"
	}
	var updated contract.JobView
	err := e.Change(ctx, func(c *Change) error {
		v, _, err := readJobTx(ctx, c.Tx(), jobID)
		if err != nil {
			return err
		}
		if v.Status != contract.JobAwaitingApproval {
			return diag.NewFault(contract.ErrConflict, fmt.Sprintf("job %s is %s, not awaitingApproval", jobID, v.Status), map[string]any{"status": string(v.Status)})
		}
		now := time.Now().UTC()
		apiErr := contract.APIError{
			Code:    contract.ErrForbidden,
			Message: diag.RedactString(reason),
			TraceID: v.TraceID,
		}
		errBytes, err := json.Marshal(apiErr)
		if err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `
			UPDATE jobs SET status = ?, error_json = ?, finished_at = ?, updated_at = ?
			WHERE id = ?`,
			string(contract.JobCancelled), string(errBytes), formatTS(now), formatTS(now), string(jobID)); err != nil {
			return err
		}
		v.Status = contract.JobCancelled
		v.Error = &apiErr
		v.FinishedAt = &now
		v.UpdatedAt = now
		updated = v
		c.Emit(contract.EventJobUpdated{Job: v}, []string{"jobs", string(v.Domain)}, v.Resource, contract.SensMetadata)
		return nil
	})
	return updated, err
}

func (e *Engine) Cancel(ctx context.Context, jobID contract.JobID) (contract.JobView, error) {
	e.activeMu.Lock()
	handle, isRunning := e.active[jobID]
	e.activeMu.Unlock()

	if isRunning {
		handle.cancel()
		select {
		case <-handle.done:
		case <-ctx.Done():
			return contract.JobView{}, ctx.Err()
		case <-time.After(3 * time.Second):
		}
		return e.View(ctx, jobID)
	}

	var updated contract.JobView
	err := e.Change(ctx, func(c *Change) error {
		v, _, err := readJobTx(ctx, c.Tx(), jobID)
		if err != nil {
			return err
		}
		if v.Status == contract.JobCancelled {
			updated = v
			return nil
		}
		if v.Status.IsTerminal() {
			return diag.NewFault(contract.ErrConflict, fmt.Sprintf("job %s already finished with status %s", jobID, v.Status), map[string]any{"status": string(v.Status)})
		}
		if v.Status == contract.JobRunning || v.Status == contract.JobWaitingInput {
			// Transitioned into active runner concurrently; fetch active handle below.
			updated = v
			return nil
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(ctx, `
			UPDATE jobs SET status = ?, pending_prompt_json = NULL, finished_at = ?, updated_at = ?
			WHERE id = ?`,
			string(contract.JobCancelled), formatTS(now), formatTS(now), string(jobID)); err != nil {
			return err
		}
		v.Status = contract.JobCancelled
		v.PendingPrompt = nil
		v.FinishedAt = &now
		v.UpdatedAt = now
		updated = v
		c.Emit(contract.EventJobUpdated{Job: v}, []string{"jobs", string(v.Domain)}, v.Resource, contract.SensMetadata)
		return nil
	})
	if err != nil {
		return contract.JobView{}, err
	}
	if updated.Status == contract.JobRunning || updated.Status == contract.JobWaitingInput {
		e.activeMu.Lock()
		h, ok := e.active[jobID]
		e.activeMu.Unlock()
		if ok {
			h.cancel()
			select {
			case <-h.done:
			case <-ctx.Done():
				return contract.JobView{}, ctx.Err()
			case <-time.After(3 * time.Second):
			}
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
		return q.QueryRowContext(ctx, `
			SELECT COUNT(*) FROM jobs
			WHERE status IN ('queued', 'awaitingApproval', 'running', 'waitingInput')`).Scan(&count)
	})
	return count > 0
}

func (e *Engine) ReconcileOnBoot(ctx context.Context) error {
	err := e.Change(ctx, func(c *Change) error {
		rows, err := c.Tx().QueryContext(ctx, `
			SELECT `+selectJobCols+` FROM jobs
			WHERE status IN ('running', 'waitingInput')`)
		if err != nil {
			return err
		}
		var stale []contract.JobView
		for rows.Next() {
			v, _, scanErr := scanJobRow(rows)
			if scanErr != nil {
				_ = rows.Close()
				return scanErr
			}
			stale = append(stale, v)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}

		now := time.Now().UTC()
		for _, v := range stale {
			apiErr := contract.APIError{
				Code:    contract.ErrHostBoot,
				Message: "job interrupted by previous host shutdown",
				TraceID: v.TraceID,
			}
			errBytes, mErr := json.Marshal(apiErr)
			if mErr != nil {
				return mErr
			}
			if _, err := c.Tx().ExecContext(ctx, `
				UPDATE jobs
				SET status = ?, pending_prompt_json = NULL, error_json = ?, finished_at = ?, updated_at = ?
				WHERE id = ?`,
				string(contract.JobInterrupted), string(errBytes), formatTS(now), formatTS(now), string(v.ID)); err != nil {
				return err
			}
			v.Status = contract.JobInterrupted
			v.PendingPrompt = nil
			v.Error = &apiErr
			v.FinishedAt = &now
			v.UpdatedAt = now
			c.Emit(contract.EventJobUpdated{Job: v}, []string{"jobs", string(v.Domain)}, v.Resource, contract.SensMetadata)
		}
		return nil
	})
	if err != nil {
		return err
	}
	e.signalDispatch()
	return nil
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

type queuedCandidate struct {
	id     contract.JobID
	kind   string
	domain contract.ResourceDomain
}

func (e *Engine) dispatchReadyJobs() {
	e.activeMu.Lock()
	if e.stopping {
		e.activeMu.Unlock()
		return
	}
	e.activeMu.Unlock()

	var candidates []queuedCandidate
	err := e.db.Read(context.Background(), func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `
			SELECT id, kind, domain
			FROM jobs
			WHERE status = 'queued'
			ORDER BY created_at ASC`)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var c queuedCandidate
			var idStr, domStr string
			if err := rows.Scan(&idStr, &c.kind, &domStr); err != nil {
				return err
			}
			c.id = contract.JobID(idStr)
			c.domain = contract.ResourceDomain(domStr)
			candidates = append(candidates, c)
		}
		return rows.Err()
	})
	if err != nil || len(candidates) == 0 {
		return
	}

	for _, cand := range candidates {
		e.kindsMu.RLock()
		jk, hasKind := e.kinds[cand.kind]
		e.kindsMu.RUnlock()
		if !hasKind {
			continue
		}

		if !e.slots.tryAcquire(cand.domain) {
			continue
		}

		var (
			startedView contract.JobView
			payloadStr  string
			claimed     bool
			handle      *activeJobHandle
			jobCtx      context.Context
		)

		txErr := e.Change(context.Background(), func(c *Change) error {
			e.activeMu.Lock()
			if e.stopping {
				e.activeMu.Unlock()
				return nil
			}
			e.activeMu.Unlock()

			v, payload, readErr := readJobTx(context.Background(), c.Tx(), cand.id)
			if readErr != nil || v.Status != contract.JobQueued {
				return readErr
			}
			now := time.Now().UTC()
			if _, err := c.Tx().ExecContext(context.Background(), `
				UPDATE jobs SET status = ?, started_at = ?, updated_at = ?
				WHERE id = ?`,
				string(contract.JobRunning), formatTS(now), formatTS(now), string(cand.id)); err != nil {
				return err
			}
			v.Status = contract.JobRunning
			v.StartedAt = &now
			v.UpdatedAt = now
			startedView = v
			payloadStr = payload
			claimed = true

			tr := diag.Trace{ID: v.TraceID, SpanID: "job"}
			var cancel context.CancelFunc
			jobCtx, cancel = context.WithCancel(diag.WithTrace(context.Background(), tr))
			handle = &activeJobHandle{
				cancel: cancel,
				done:   make(chan struct{}),
			}
			e.activeMu.Lock()
			e.active[v.ID] = handle
			e.activeMu.Unlock()

			c.Emit(contract.EventJobUpdated{Job: v}, []string{"jobs", string(v.Domain)}, v.Resource, contract.SensMetadata)
			return nil
		})

		if txErr != nil || !claimed {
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

	j := &Job{
		engine:     e,
		id:         view.ID,
		domain:     view.Domain,
		resource:   view.Resource,
		trace:      diag.TraceFrom(ctx),
		rawPayload: []byte(payloadStr),
	}

	var maxSeq int64
	_ = e.db.Read(context.Background(), func(rctx context.Context, q store.Querier) error {
		return q.QueryRowContext(rctx, `SELECT COALESCE(MAX(seq), 0) FROM job_outputs WHERE job_id = ?`, string(view.ID)).Scan(&maxSeq)
	})
	j.outputSeq.Store(maxSeq)

	res, runErr := jk.Run(ctx, j)

	e.activeMu.Lock()
	shuttingDown := e.stopping
	e.activeMu.Unlock()

	_ = e.Change(context.Background(), func(c *Change) error {
		cur, _, err := readJobTx(context.Background(), c.Tx(), view.ID)
		if err != nil {
			return err
		}
		if cur.Status.IsTerminal() {
			return nil
		}
		now := time.Now().UTC()

		if runErr == nil && ctx.Err() == nil {
			var resStr sql.NullString
			if res != nil {
				if b, err := json.Marshal(res); err == nil {
					resStr = sql.NullString{String: string(b), Valid: true}
					cur.Result = json.RawMessage(b)
				}
			}
			if _, err := c.Tx().ExecContext(context.Background(), `
				UPDATE jobs
				SET status = ?, result_json = ?, pending_prompt_json = NULL, finished_at = ?, updated_at = ?
				WHERE id = ?`,
				string(contract.JobSucceeded), resStr, formatTS(now), formatTS(now), string(view.ID)); err != nil {
				return err
			}
			cur.Status = contract.JobSucceeded
			cur.PendingPrompt = nil
			cur.FinishedAt = &now
			cur.UpdatedAt = now
			c.Emit(contract.EventJobUpdated{Job: cur}, []string{"jobs", string(cur.Domain)}, cur.Resource, contract.SensMetadata)
			return nil
		}

		finalStatus := contract.JobFailed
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

		var errCol sql.NullString
		if finalStatus != contract.JobCancelled || runErr != nil {
			proj := diag.Project(ctx, cause)
			if finalStatus == contract.JobInterrupted {
				proj.Code = contract.ErrHostBoot
				if proj.Message == "" || proj.Message == context.Canceled.Error() {
					proj.Message = "job interrupted by host shutdown"
				}
			}
			if b, mErr := json.Marshal(proj); mErr == nil {
				errCol = sql.NullString{String: string(b), Valid: true}
			}
			cur.Error = &proj
		}

		if _, err := c.Tx().ExecContext(context.Background(), `
			UPDATE jobs
			SET status = ?, error_json = ?, pending_prompt_json = NULL, finished_at = ?, updated_at = ?
			WHERE id = ?`,
			string(finalStatus), errCol, formatTS(now), formatTS(now), string(view.ID)); err != nil {
			return err
		}
		cur.Status = finalStatus
		cur.PendingPrompt = nil
		cur.FinishedAt = &now
		cur.UpdatedAt = now
		c.Emit(contract.EventJobUpdated{Job: cur}, []string{"jobs", string(cur.Domain)}, cur.Resource, contract.SensMetadata)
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
	go func() {
		e.runWG.Wait()
		close(waitDone)
	}()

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
	id         contract.JobID
	domain     contract.ResourceDomain
	resource   *contract.ResourceRef
	trace      diag.Trace
	rawPayload []byte
	outputSeq  atomic.Int64
}

func (j *Job) ID() contract.JobID {
	return j.id
}

func (j *Job) Trace() diag.Trace {
	return j.trace
}

func (j *Job) Payload(dst any) error {
	if len(j.rawPayload) == 0 {
		return nil
	}
	return json.Unmarshal(j.rawPayload, dst)
}

func (j *Job) Progress(p contract.JobProgress) {
	b, err := json.Marshal(p)
	if err != nil {
		return
	}
	ctx := diag.WithTrace(context.Background(), j.trace)
	_ = j.engine.Change(ctx, func(c *Change) error {
		cur, _, readErr := readJobTx(ctx, c.Tx(), j.id)
		if readErr != nil || cur.Status.IsTerminal() {
			return readErr
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(ctx, `
			UPDATE jobs SET progress_json = ?, updated_at = ?
			WHERE id = ?`, string(b), formatTS(now), string(j.id)); err != nil {
			return err
		}
		cp := p
		cur.Progress = &cp
		cur.UpdatedAt = now
		c.Emit(contract.EventJobUpdated{Job: cur}, []string{"jobs", string(j.domain)}, j.resource, contract.SensMetadata)
		return nil
	})
}

func (j *Job) Output(stream, line string) {
	if stream == "" {
		stream = "stdout"
	}
	clean := diag.RedactString(line)
	seq := j.outputSeq.Add(1)
	now := time.Now().UTC()
	ctx := diag.WithTrace(context.Background(), j.trace)

	_ = j.engine.Change(ctx, func(c *Change) error {
		if _, err := c.Tx().ExecContext(ctx, `
			INSERT INTO job_outputs (job_id, seq, at, stream, line)
			VALUES (?, ?, ?, ?, ?)`,
			string(j.id), seq, formatTS(now), stream, clean); err != nil {
			return err
		}
		outLine := contract.JobOutputLine{
			JobID:  j.id,
			Seq:    seq,
			At:     now,
			Stream: stream,
			Line:   clean,
		}
		c.Emit(contract.EventJobOutput{Output: outLine}, []string{"jobs", string(j.domain)}, j.resource, contract.SensMetadata)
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

	tctx := diag.WithTrace(context.Background(), j.trace)
	err = j.engine.Change(tctx, func(c *Change) error {
		cur, _, err := readJobTx(tctx, c.Tx(), j.id)
		if err != nil {
			return err
		}
		if cur.Status.IsTerminal() {
			return diag.NewFault(contract.ErrCancelled, "job already terminated", nil)
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(tctx, `
			UPDATE jobs SET status = ?, pending_prompt_json = ?, updated_at = ?
			WHERE id = ?`,
			string(contract.JobWaitingInput), string(promptBytes), formatTS(now), string(j.id)); err != nil {
			return err
		}
		cp := prompt
		cur.Status = contract.JobWaitingInput
		cur.PendingPrompt = &cp
		cur.UpdatedAt = now
		c.Emit(contract.EventJobUpdated{Job: cur}, []string{"jobs", string(j.domain)}, j.resource, contract.SensMetadata)
		c.Emit(contract.EventJobPrompt{JobID: j.id, Prompt: prompt}, []string{"jobs", string(j.domain)}, j.resource, contract.SensMetadata)
		return nil
	})
	if err != nil {
		return "", err
	}

	var val string
	select {
	case val = <-waiter.replyCh:
	case <-ctx.Done():
		return "", ctx.Err()
	}

	_ = j.engine.Change(tctx, func(c *Change) error {
		cur, _, readErr := readJobTx(tctx, c.Tx(), j.id)
		if readErr != nil || cur.Status.IsTerminal() {
			return readErr
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(tctx, `
			UPDATE jobs SET status = ?, pending_prompt_json = NULL, updated_at = ?
			WHERE id = ?`,
			string(contract.JobRunning), formatTS(now), string(j.id)); err != nil {
			return err
		}
		cur.Status = contract.JobRunning
		cur.PendingPrompt = nil
		cur.UpdatedAt = now
		c.Emit(contract.EventJobUpdated{Job: cur}, []string{"jobs", string(j.domain)}, j.resource, contract.SensMetadata)
		return nil
	})
	return val, nil
}

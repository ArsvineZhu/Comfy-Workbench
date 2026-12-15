package work

import (
	"cmp"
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
	"sync/atomic"
	"time"
)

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
			v.Status = contract.JobRunning
			v.StartedAt = &now
			v.UpdatedAt = now
			startedView = v
			payloadStr = payload
			claimed = true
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
		now := time.Now().UTC()
		finalStatus := contract.JobSucceeded
		var resCol, errCol sql.NullString
		if runErr == nil && ctx.Err() == nil {
			if res != nil {
				if b, err := json.Marshal(res); err == nil {
					resCol = sql.NullString{String: string(b), Valid: true}
					cur.Result = json.RawMessage(b)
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
		cur.Status = finalStatus
		cur.PendingPrompt = nil
		cur.FinishedAt = &now
		cur.UpdatedAt = now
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

func (j *Job) Trace() diag.Trace { return j.trace }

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
			cur.Progress = &cp
			cur.UpdatedAt = now
			emitJobUpdate(c, *cur)
			return nil
		})
	}
}

func (j *Job) Output(stream, line string) {
	stream = cmp.Or(stream, "stdout")
	clean := diag.RedactString(line)
	seq := j.outputSeq.Add(1)
	now := time.Now().UTC()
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
		cur.Status = contract.JobRunning
		cur.PendingPrompt = nil
		cur.UpdatedAt = now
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
		cur.Status = contract.JobWaitingInput
		cur.PendingPrompt = &cp
		cur.UpdatedAt = now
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

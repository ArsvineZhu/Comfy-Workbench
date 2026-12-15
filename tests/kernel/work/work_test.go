package work_test

import (
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"go.uber.org/goleak"
)

func TestMain(m *testing.M) {
	goleak.VerifyTestMain(m)
}

func setupWorkTest(t *testing.T, replayCap int) (*work.Engine, *store.DB, *store.WritePool, func()) {
	t.Helper()
	dir := t.TempDir()
	cfg, err := config.Load(dir)
	mustOKf(t, err, "config.Load: %v", err)
	if replayCap > 0 {
		if _, err := cfg.Set(context.Background(), true, "work.events.replayCapacity", replayCap); err != nil {
			t.Fatalf("cfg.Set replay_capacity: %v", err)
		}
		cfg, _ = config.Load(dir)
	}
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	mustOKf(t, err, "OpenStream: %v", err)
	schema, err := store.NewSchema(work.Schema(), store.Fragment{Owner: "test", DDL: `CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);`, Tables: map[string]store.DataClass{"items": store.ClassUser}})
	mustOKf(t, err, "NewSchema: %v", err)
	db, wp, err := store.Open(filepath.Join(dir, "test.db"), schema, store.Limits{ReadPoolSize: 2})
	mustOKf(t, err, "store.Open: %v", err)
	eng := work.New(db, wp, stream, cfg)
	cfg.BindCommitter(eng)
	cleanup := func() {
		_ = eng.Shutdown(context.Background())
		_ = db.Close()
		_ = wp.Close()
		_ = stream.Close()
	}
	return eng, db, wp, cleanup
}

func TestChangeCommitRollbackAndBusReplayLag(t *testing.T) {
	func() {
		eng, db, _, cleanup := setupWorkTest(t, 32)
		defer cleanup()
		ctx := context.Background()
		liveCh, err := eng.Subscribe(ctx, 0)
		mustOKf(t, err, "Subscribe: %v", err)
		_ = eng.Change(ctx, func(c *work.Change) error {
			_, err := c.Tx().ExecContext(ctx, `INSERT INTO items (id, val) VALUES ('k1', 'v1')`)
			if err != nil {
				return err
			}
			c.Emit(contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: "k1"}, Action: "created"}, []string{"assets"}, nil, contract.SensMetadata)
			return errors.New("intentional rollback")
		})
		var count int
		_ = db.Read(ctx, func(ctx context.Context, q store.Querier) error {
			return q.QueryRowContext(ctx, `SELECT COUNT(*) FROM items`).Scan(&count)
		})
		failIf(t, count != 0, "expected 0 rows after rollback, got %d", count)
		select {
		case ev := <-liveCh:
			t.Fatalf("unexpected event emitted on rollback: %+v", ev)
		default:
		}
		for i := 0; i < 36; i++ {
			id := fmt.Sprintf("k%02d", i)
			if err := eng.Change(ctx, func(c *work.Change) error {
				if _, err := c.Tx().ExecContext(ctx, `INSERT INTO items (id, val) VALUES (?, ?)`, id, "ok"); err != nil {
					return err
				}
				c.Emit(contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: id}, Action: "created"}, []string{"assets"}, nil, contract.SensMetadata)
				return nil
			}); err != nil {
				t.Fatalf("Change %d: %v", i, err)
			}
		}
		firstEv := <-liveCh
		failIf(t, firstEv.Seq != 1, "expected first event seq 1, got %d", firstEv.Seq)
		subCtx, subCancel := context.WithCancel(ctx)
		defer subCancel()
		replayCh, err := eng.Subscribe(subCtx, 1)
		mustOKf(t, err, "Subscribe replay: %v", err)
		lagEv := <-replayCh
		lag, ok := lagEv.Event.(contract.EventLagged)
		failIf(t, !ok || lag.OldestSeq != 5, "expected EventLagged{OldestSeq:5}, got %#v", lagEv.Event)
		nextEv := <-replayCh
		failIf(t, nextEv.Seq != 5, "expected replay resuming at seq 5, got %d", nextEv.Seq)
	}()
	func() {
		dir := t.TempDir()
		cfg, _ := config.Load(dir)
		stream, _ := diag.OpenStream(dir, diag.StreamLimits{})
		defer func() { _ = stream.Close() }()
		schema, _ := store.NewSchema(work.Schema())
		dbPath := filepath.Join(dir, "jobs.db")
		db, wp, err := store.Open(dbPath, schema, store.Limits{ReadPoolSize: 2})
		mustOK(t, err, err)
		nowStr := time.Now().UTC().Format(time.RFC3339Nano)
		eng := work.New(db, wp, stream, cfg)
		_ = eng.Change(context.Background(), func(c *work.Change) error {
			_, err := c.Tx().ExecContext(context.Background(), `
			INSERT INTO jobs (id, kind, domain, label, status, caller_id, trace_id, payload_json, created_at, updated_at)
			VALUES ('job_stale', 'demo', 'localCpu', 'Stale', 'running', 'owner', 'tr_1', '{}', ?, ?)`, nowStr, nowStr)
			return err
		})
		mustDoFmt(t, eng.ReconcileOnBoot(context.Background()), "ReconcileOnBoot: %v")
		staleView, err := eng.View(context.Background(), "job_stale")
		failIf(t, err != nil || staleView.Status != contract.JobInterrupted, "expected stale job reconciled to interrupted, got %+v (%v)", staleView, err)
		var activeGPU atomic.Int32
		var maxObservedGPU atomic.Int32
		eng.RegisterJob(work.JobKind{
			Name:   "test.interactive",
			Domain: contract.DomainLocalGPU,
			Run: func(ctx context.Context, j *work.Job) (any, error) {
				cur := activeGPU.Add(1)
				for {
					prev := maxObservedGPU.Load()
					if cur <= prev || maxObservedGPU.CompareAndSwap(prev, cur) {
						break
					}
				}
				defer activeGPU.Add(-1)
				var in struct {
					Prompt bool `json:"prompt"`
				}
				_ = j.Payload(&in)
				j.Progress(contract.JobProgress{Kind: "generic", Phase: "train", Step: 1, Total: 2})
				j.Output("stdout", "step 1 secret cw_ag_tok999")
				ans := "none"
				if in.Prompt {
					var perr error
					ans, perr = j.AwaitInput(ctx, contract.InteractivePrompt{PromptID: "ask1", Title: "Confirm", Message: "Provide value"})
					if perr != nil {
						return nil, perr
					}
				}
				j.Output("milestone", "done:"+ans)
				return map[string]any{"answer": ans}, nil
			},
		})
		ctx := context.Background()
		subCtx, subCancel := context.WithCancel(ctx)
		defer subCancel()
		evCh, _ := eng.Subscribe(subCtx, 0)
		protID, err := eng.Enqueue(ctx, nil, work.EnqueueReq{Kind: "test.interactive", Label: "Protected GPU", Payload: map[string]any{"prompt": true}, RequireApproval: true})
		mustOKf(t, err, "Enqueue protected: %v", err)
		pv, _ := eng.View(ctx, protID)
		failIf(t, pv.Status != contract.JobAwaitingApproval, "expected awaitingApproval, got %s", pv.Status)
		normalID, err := eng.Enqueue(ctx, nil, work.EnqueueReq{Kind: "test.interactive", Label: "Normal GPU", Payload: map[string]any{"prompt": false}})
		mustOKf(t, err, "Enqueue normal: %v", err)
		if _, err := eng.Approve(ctx, protID); err != nil {
			t.Fatalf("Approve: %v", err)
		}
		answered := false
		deadline := time.After(5 * time.Second)
		for {
			v1, _ := eng.View(ctx, normalID)
			v2, _ := eng.View(ctx, protID)
			if v1.Status == contract.JobSucceeded && v2.Status == contract.JobSucceeded {
				break
			}
			select {
			case ev := <-evCh:
				if jp, ok := ev.Event.(contract.EventJobPrompt); ok && jp.JobID == protID && !answered {
					answered = true
					mustDoFmt(t, eng.SubmitInput(ctx, protID, jp.Prompt.PromptID, "user-ok"), "SubmitInput: %v")
				}
			case <-time.After(20 * time.Millisecond):
				if v2.Status == contract.JobWaitingInput && !answered && v2.PendingPrompt != nil {
					answered = true
					mustDoFmt(t, eng.SubmitInput(ctx, protID, v2.PendingPrompt.PromptID, "user-ok"), "SubmitInput fallback: %v")
				}
			case <-deadline:
				t.Fatalf("timed out waiting for jobs (normal=%s, prot=%s)", v1.Status, v2.Status)
			}
		}
		failIf(t, maxObservedGPU.Load() > 1, "expected LocalGPU slot limit 1 enforced, observed %d concurrent jobs", maxObservedGPU.Load())
		lines, err := eng.Outputs(ctx, protID, 0, 10)
		failIf(t, err != nil || len(lines) != 2, "expected 2 output lines, got %+v (%v)", lines, err)
		failIf(t, lines[0].Line != "step 1 secret [REDACTED]", "expected output redaction, got %q", lines[0].Line)
		mustDoFmt(t, eng.Shutdown(ctx), "Shutdown: %v")
		_ = db.Close()
		_ = wp.Close()
	}()
	func() {
		eng, _, wp, cleanup := setupWorkTest(t, 32)
		failIfMsg(t, wp == nil, "nil write pool")
		defer cleanup()
		ctx := context.Background()
		eng.RegisterJob(work.JobKind{
			Name:   "test.panic",
			Domain: contract.DomainLocalGPU,
			Run:    func(_ context.Context, _ *work.Job) (any, error) { panic("boom-gpu-handler") },
		})
		eng.RegisterJob(work.JobKind{
			Name:   "test.prompt.childcancel",
			Domain: contract.DomainLocalGPU,
			Run: func(ctx context.Context, j *work.Job) (any, error) {
				childCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
				defer cancel()
				_, err := j.AwaitInput(childCtx, contract.InteractivePrompt{PromptID: "p-sub", Title: "T", Message: "M"})
				if !errors.Is(err, context.DeadlineExceeded) {
					return nil, fmt.Errorf("expected DeadlineExceeded, got %w", err)
				}
				v, vErr := eng.View(context.Background(), j.ID())
				if vErr != nil {
					return nil, vErr
				}
				if v.Status != contract.JobRunning || v.PendingPrompt != nil {
					return nil, fmt.Errorf("expected running with nil PendingPrompt, got %+v", v)
				}
				return map[string]any{"recovered": true}, nil
			},
		})
		subCtx, subCancel := context.WithCancel(ctx)
		defer subCancel()
		_, err := eng.Subscribe(subCtx, 0)
		mustOKf(t, err, "Subscribe: %v", err)
		for i := 0; i < 400; i++ {
			eng.Publish(ctx, contract.StagedEvent{Event: contract.EventConfigChanged{Key: "ui.theme", Effect: contract.EffectImmediate}, Domains: []string{"config"}, Sensitivity: contract.SensMetadata})
		}
		panicID, err := eng.Enqueue(ctx, nil, work.EnqueueReq{Kind: "test.panic", Label: "Panic GPU"})
		mustOKf(t, err, "Enqueue panic: %v", err)
		afterID, err := eng.Enqueue(ctx, nil, work.EnqueueReq{Kind: "test.prompt.childcancel", Label: "After Panic GPU"})
		mustOKf(t, err, "Enqueue after panic: %v", err)
		deadline := time.After(5 * time.Second)
		for {
			vp, _ := eng.View(ctx, panicID)
			va, _ := eng.View(ctx, afterID)
			if vp.Status.IsTerminal() && va.Status.IsTerminal() {
				failIf(t, vp.Status != contract.JobFailed, "expected panic job failed, got %+v", vp)
				failIf(t, va.Status != contract.JobSucceeded, "expected subsequent GPU job succeeded (slot released + prompt cleared), got %+v", va)
				break
			}
			select {
			case <-time.After(15 * time.Millisecond):
			case <-deadline:
				t.Fatalf("timed out waiting for panic & follow-up jobs")
			}
		}
	}()
}

func mustOK(t testing.TB, err error, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatal(append([]any{err}, args...)...)
	}
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func mustDoFmt(t testing.TB, err error, format string) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, err)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}

func failIfMsg(t testing.TB, cond bool, args ...any) {
	t.Helper()
	if cond {
		t.Fatal(args...)
	}
}

package work

import (
	"context"
	"fmt"
	"sync"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

type promptWaiter struct {
	promptID string
	replyCh  chan string
}

type promptRegistry struct {
	mu      sync.Mutex
	waiters map[contract.JobID]*promptWaiter
}

func newPromptRegistry() *promptRegistry {
	return &promptRegistry{
		waiters: map[contract.JobID]*promptWaiter{},
	}
}

func (r *promptRegistry) register(jobID contract.JobID, promptID string) (*promptWaiter, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, exists := r.waiters[jobID]; exists {
		return nil, diag.NewFault(contract.ErrConflict, "job already has an active prompt", map[string]any{"jobId": string(jobID)})
	}
	w := &promptWaiter{
		promptID: promptID,
		replyCh:  make(chan string, 1),
	}
	r.waiters[jobID] = w
	return w, nil
}

func (r *promptRegistry) unregister(jobID contract.JobID, w *promptWaiter) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if cur, ok := r.waiters[jobID]; ok && cur == w {
		delete(r.waiters, jobID)
	}
}

func (r *promptRegistry) submit(jobID contract.JobID, promptID string, value string) error {
	r.mu.Lock()
	w, ok := r.waiters[jobID]
	if !ok {
		r.mu.Unlock()
		return diag.NewFault(contract.ErrConflict, "job is not waiting for interactive input", map[string]any{"jobId": string(jobID)})
	}
	if promptID != "" && w.promptID != "" && promptID != w.promptID {
		r.mu.Unlock()
		return diag.NewFault(contract.ErrConflict, fmt.Sprintf("prompt id mismatch: expected %s", w.promptID), map[string]any{"jobId": string(jobID)})
	}
	delete(r.waiters, jobID)
	r.mu.Unlock()

	select {
	case w.replyCh <- value:
		return nil
	default:
		return diag.NewFault(contract.ErrConflict, "prompt already answered", map[string]any{"jobId": string(jobID)})
	}
}

func (e *Engine) SubmitInput(_ context.Context, jobID contract.JobID, promptID string, value string) error {
	return e.prompts.submit(jobID, promptID, value)
}

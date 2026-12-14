package work

import (
	"context"
	"database/sql"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/store"
)

type Change struct {
	tx          *sql.Tx
	staged      []contract.StagedEvent
	afterCommit []func()
}

func (c *Change) Tx() *sql.Tx {
	return c.tx
}

func (c *Change) Emit(ev contract.DomainEvent, domains []string, res *contract.ResourceRef, sens contract.Sensitivity) {
	var resCopy *contract.ResourceRef
	if res != nil {
		cp := *res
		resCopy = &cp
	}
	domCopy := make([]string, len(domains))
	copy(domCopy, domains)
	c.staged = append(c.staged, contract.StagedEvent{
		Event:       ev,
		Domains:     domCopy,
		Resource:    resCopy,
		Sensitivity: sens,
	})
}

func (c *Change) onCommit(fn func()) {
	c.afterCommit = append(c.afterCommit, fn)
}

func (e *Engine) Change(ctx context.Context, fn func(c *Change) error) error {
	var committedStaged []contract.StagedEvent
	var callbacks []func()

	err := e.wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
		ch := &Change{tx: tx}
		if err := fn(ch); err != nil {
			return err
		}
		committedStaged = ch.staged
		callbacks = ch.afterCommit
		return nil
	})
	if err != nil {
		return err
	}

	for _, ev := range committedStaged {
		e.bus.publish(ctx, ev)
	}
	for _, cb := range callbacks {
		cb()
	}
	return nil
}

func (e *Engine) CommitFile(ctx context.Context, path string, data []byte, events ...contract.StagedEvent) error {
	if err := store.CommitBytes(path, data); err != nil {
		return err
	}
	for _, ev := range events {
		e.bus.publish(ctx, ev)
	}
	return nil
}

func (e *Engine) Publish(ctx context.Context, ev contract.StagedEvent) contract.TaggedEvent {
	return e.bus.publish(ctx, ev)
}

package work

import (
	"context"
	"sync"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

type subscriber struct {
	id         uint64
	ctx        context.Context
	out        chan contract.TaggedEvent
	maxBacklog int

	mu     sync.Mutex
	queue  []contract.TaggedEvent
	wakeCh chan struct{}
	closed bool
}

func (s *subscriber) enqueue(ev contract.TaggedEvent) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	if len(s.queue) >= s.maxBacklog {
		// Drop oldest buffered items and inject a lagged marker so slow consumers never deadlock publishers.
		dropCount := len(s.queue)/2 + 1
		if dropCount > len(s.queue) {
			dropCount = len(s.queue)
		}
		s.queue = append([]contract.TaggedEvent(nil), s.queue[dropCount:]...)
		oldest := ev.Seq
		if len(s.queue) > 0 && s.queue[0].Seq > 0 {
			oldest = s.queue[0].Seq
		}
		lag := contract.TaggedEvent{
			Seq:         0,
			At:          time.Now().UTC(),
			Sensitivity: contract.SensPublic,
			Event:       contract.EventLagged{OldestSeq: oldest},
		}
		s.queue = append([]contract.TaggedEvent{lag}, s.queue...)
	}
	s.queue = append(s.queue, ev)
	s.mu.Unlock()

	select {
	case s.wakeCh <- struct{}{}:
	default:
	}
}

func (s *subscriber) close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	select {
	case s.wakeCh <- struct{}{}:
	default:
	}
}

type eventBus struct {
	mu        sync.Mutex
	nextSeq   uint64
	replayCap int
	busCap    int
	ring      []contract.TaggedEvent
	ringStart int
	ringCount int

	nextSubID uint64
	subs      map[uint64]*subscriber
	subWG     sync.WaitGroup
	closed    bool
}

func newEventBus(busCap, replayCap int) *eventBus {
	if busCap <= 0 {
		busCap = 256
	}
	if replayCap <= 0 {
		replayCap = 1024
	}
	return &eventBus{
		nextSeq:   1,
		replayCap: replayCap,
		busCap:    busCap,
		ring:      make([]contract.TaggedEvent, replayCap),
		subs:      map[uint64]*subscriber{},
	}
}

func (b *eventBus) publish(ctx context.Context, st contract.StagedEvent) contract.TaggedEvent {
	tr := diag.TraceFrom(ctx)
	b.mu.Lock()
	seq := b.nextSeq
	b.nextSeq++

	tagged := contract.TaggedEvent{
		Seq:         seq,
		At:          time.Now().UTC(),
		TraceID:     tr.ID,
		Domains:     st.Domains,
		Resource:    st.Resource,
		Sensitivity: st.Sensitivity,
		Event:       st.Event,
	}

	if b.ringCount < b.replayCap {
		idx := (b.ringStart + b.ringCount) % b.replayCap
		b.ring[idx] = tagged
		b.ringCount++
	} else {
		b.ring[b.ringStart] = tagged
		b.ringStart = (b.ringStart + 1) % b.replayCap
	}

	subs := make([]*subscriber, 0, len(b.subs))
	for _, s := range b.subs {
		subs = append(subs, s)
	}
	b.mu.Unlock()

	for _, s := range subs {
		s.enqueue(tagged)
	}
	return tagged
}

func (b *eventBus) subscribe(ctx context.Context, fromSeq uint64) (<-chan contract.TaggedEvent, error) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		ch := make(chan contract.TaggedEvent)
		close(ch)
		return ch, nil
	}

	maxBacklog := b.replayCap + b.busCap + 16
	subID := b.nextSubID + 1
	b.nextSubID = subID
	sub := &subscriber{
		id:         subID,
		ctx:        ctx,
		out:        make(chan contract.TaggedEvent, b.busCap),
		maxBacklog: maxBacklog,
		wakeCh:     make(chan struct{}, 1),
	}

	if fromSeq > 0 && b.ringCount > 0 {
		oldestSeq := b.ring[b.ringStart].Seq
		if fromSeq < oldestSeq {
			sub.queue = append(sub.queue, contract.TaggedEvent{
				Seq:         0,
				At:          time.Now().UTC(),
				Sensitivity: contract.SensPublic,
				Event:       contract.EventLagged{OldestSeq: oldestSeq},
			})
		}
		for i := 0; i < b.ringCount; i++ {
			ev := b.ring[(b.ringStart+i)%b.replayCap]
			if ev.Seq >= fromSeq {
				sub.queue = append(sub.queue, ev)
			}
		}
	} else if fromSeq > 0 && b.ringCount == 0 && b.nextSeq > 1 && fromSeq < b.nextSeq {
		sub.queue = append(sub.queue, contract.TaggedEvent{
			Seq:         0,
			At:          time.Now().UTC(),
			Sensitivity: contract.SensPublic,
			Event:       contract.EventLagged{OldestSeq: b.nextSeq},
		})
	}

	if len(sub.queue) > 0 {
		select {
		case sub.wakeCh <- struct{}{}:
		default:
		}
	}

	b.subs[subID] = sub
	b.subWG.Add(1)
	b.mu.Unlock()

	go b.runSubscriber(sub)
	return sub.out, nil
}

func (b *eventBus) runSubscriber(s *subscriber) {
	defer b.subWG.Done()
	defer close(s.out)
	defer func() {
		b.mu.Lock()
		delete(b.subs, s.id)
		b.mu.Unlock()
	}()

	for {
		for {
			s.mu.Lock()
			if len(s.queue) == 0 {
				closed := s.closed
				s.mu.Unlock()
				if closed {
					return
				}
				break
			}
			ev := s.queue[0]
			s.queue[0] = contract.TaggedEvent{}
			s.queue = s.queue[1:]
			s.mu.Unlock()

			select {
			case s.out <- ev:
			case <-s.ctx.Done():
				return
			}
		}

		select {
		case <-s.wakeCh:
		case <-s.ctx.Done():
			return
		}
	}
}

func (b *eventBus) close() {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	subs := make([]*subscriber, 0, len(b.subs))
	for _, s := range b.subs {
		subs = append(subs, s)
	}
	b.mu.Unlock()

	for _, s := range subs {
		s.close()
	}
	b.subWG.Wait()
}

func (e *Engine) Subscribe(ctx context.Context, fromSeq uint64) (<-chan contract.TaggedEvent, error) {
	return e.bus.subscribe(ctx, fromSeq)
}

// Watch runs fn sequentially for live events until ctx is cancelled or the Engine shuts down.
func (e *Engine) Watch(ctx context.Context, fn func(contract.TaggedEvent)) {
	ch, err := e.Subscribe(ctx, 0)
	if err != nil {
		return
	}
	e.bus.subWG.Add(1)
	go func() {
		defer e.bus.subWG.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case ev, ok := <-ch:
				if !ok {
					return
				}
				fn(ev)
			}
		}
	}()
}

// TransformEvents filters or transforms an event stream in a supervised goroutine bound to ctx.
func TransformEvents(
	ctx context.Context,
	in <-chan contract.TaggedEvent,
	buf int,
	fn func(contract.TaggedEvent) (contract.TaggedEvent, bool),
) <-chan contract.TaggedEvent {
	out := make(chan contract.TaggedEvent, buf)
	go func() {
		defer close(out)
		for {
			select {
			case <-ctx.Done():
				return
			case ev, ok := <-in:
				if !ok {
					return
				}
				mapped, keep := fn(ev)
				if !keep {
					continue
				}
				select {
				case out <- mapped:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return out
}

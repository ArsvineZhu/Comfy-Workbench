package work

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"sync"
	"time"
)

type subscriber struct {
	id             uint64
	ctx            context.Context
	out            chan contract.TaggedEvent
	maxBacklog     int
	mu             sync.Mutex
	queue          []contract.TaggedEvent
	wakeCh, stopCh chan struct{}
	closed         bool
}

func lagEvent(oldest uint64) contract.TaggedEvent {
	return contract.TaggedEvent{At: time.Now().UTC(), Sensitivity: contract.SensPublic, Event: contract.EventLagged{OldestSeq: oldest}}
}

func (s *subscriber) wake() {
	select {
	case s.wakeCh <- struct{}{}:
	default:
	}
}

func (s *subscriber) enqueue(ev contract.TaggedEvent) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	if len(s.queue) >= s.maxBacklog {
		dropCount := min(len(s.queue), len(s.queue)/2+1)
		s.queue = append([]contract.TaggedEvent(nil), s.queue[dropCount:]...)
		oldest := ev.Seq
		if len(s.queue) > 0 && s.queue[0].Seq > 0 {
			oldest = s.queue[0].Seq
		}
		s.queue = append([]contract.TaggedEvent{lagEvent(oldest)}, s.queue...)
	}
	s.queue = append(s.queue, ev)
	s.mu.Unlock()
	s.wake()
}

func (s *subscriber) close() {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		close(s.stopCh)
	}
	s.mu.Unlock()
	s.wake()
}

type eventBus struct {
	mu                   sync.Mutex
	nextSeq, nextSubID   uint64
	replayCap, busCap    int
	ringStart, ringCount int
	ring                 []contract.TaggedEvent
	subs                 map[uint64]*subscriber
	subWG                sync.WaitGroup
	closed               bool
}

func newEventBus(busCap, replayCap int) *eventBus {
	if busCap <= 0 {
		busCap = 256
	}
	if replayCap <= 0 {
		replayCap = 1024
	}
	return &eventBus{nextSeq: 1, replayCap: replayCap, busCap: busCap, ring: make([]contract.TaggedEvent, replayCap), subs: map[uint64]*subscriber{}}
}

func (b *eventBus) publish(ctx context.Context, st contract.StagedEvent) contract.TaggedEvent {
	tr := diag.TraceFrom(ctx)
	b.mu.Lock()
	seq := b.nextSeq
	b.nextSeq++
	tagged := contract.TaggedEvent{Seq: seq, At: time.Now().UTC(), TraceID: tr.ID, Domains: st.Domains, Resource: st.Resource, Sensitivity: st.Sensitivity, Event: st.Event}
	if b.ringCount < b.replayCap {
		b.ring[(b.ringStart+b.ringCount)%b.replayCap] = tagged
		b.ringCount++
	} else {
		b.ring[b.ringStart], b.ringStart = tagged, (b.ringStart+1)%b.replayCap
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
	b.nextSubID++
	sub := &subscriber{
		id: b.nextSubID, ctx: ctx, out: make(chan contract.TaggedEvent, b.busCap),
		maxBacklog: b.replayCap + b.busCap + 16, wakeCh: make(chan struct{}, 1), stopCh: make(chan struct{}),
	}
	if fromSeq > 0 && b.ringCount > 0 {
		if oldestSeq := b.ring[b.ringStart].Seq; fromSeq < oldestSeq {
			sub.queue = append(sub.queue, lagEvent(oldestSeq))
		}
		for i := range b.ringCount {
			if ev := b.ring[(b.ringStart+i)%b.replayCap]; ev.Seq >= fromSeq {
				sub.queue = append(sub.queue, ev)
			}
		}
	} else if fromSeq > 0 && b.ringCount == 0 && b.nextSeq > 1 && fromSeq < b.nextSeq {
		sub.queue = append(sub.queue, lagEvent(b.nextSeq))
	}
	if len(sub.queue) > 0 {
		sub.wakeCh <- struct{}{}
	}
	b.subs[sub.id] = sub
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
			s.queue[0], s.queue = contract.TaggedEvent{}, s.queue[1:]
			s.mu.Unlock()
			select {
			case s.out <- ev:
			case <-s.stopCh:
				return
			case <-s.ctx.Done():
				return
			}
		}
		select {
		case <-s.wakeCh:
		case <-s.stopCh:
			return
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

func (e *Engine) Watch(ctx context.Context, fn func(contract.TaggedEvent)) {
	ch, err := e.Subscribe(ctx, 0)
	if err != nil {
		return
	}
	e.bus.mu.Lock()
	if e.bus.closed {
		e.bus.mu.Unlock()
		return
	}
	e.bus.subWG.Add(1)
	e.bus.mu.Unlock()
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

func TransformEvents(ctx context.Context, in <-chan contract.TaggedEvent, buf int, fn func(contract.TaggedEvent) (contract.TaggedEvent, bool)) <-chan contract.TaggedEvent {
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
				if mapped, keep := fn(ev); keep {
					select {
					case out <- mapped:
					case <-ctx.Done():
						return
					}
				}
			}
		}
	}()
	return out
}

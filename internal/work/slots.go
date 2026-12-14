package work

import (
	"sync"

	"comfy-workbench/internal/contract"
)

type SlotLimits struct {
	LocalGPU      int
	RemoteSession int
	LocalCPU      int
	Network       int
}

type slotTracker struct {
	mu     sync.Mutex
	limits map[contract.ResourceDomain]int
	inUse  map[contract.ResourceDomain]int
}

func newSlotTracker(lim SlotLimits) *slotTracker {
	st := &slotTracker{
		limits: map[contract.ResourceDomain]int{},
		inUse:  map[contract.ResourceDomain]int{},
	}
	st.setLimits(lim)
	return st
}

func normalizeLimit(v, def int) int {
	if v <= 0 {
		return def
	}
	return v
}

func (s *slotTracker) setLimits(lim SlotLimits) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.limits[contract.DomainLocalGPU] = normalizeLimit(lim.LocalGPU, 1)
	s.limits[contract.DomainRemoteSession] = normalizeLimit(lim.RemoteSession, 2)
	s.limits[contract.DomainLocalCPU] = normalizeLimit(lim.LocalCPU, 4)
	s.limits[contract.DomainNetwork] = normalizeLimit(lim.Network, 4)
}

func (s *slotTracker) tryAcquire(domain contract.ResourceDomain) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	limit, ok := s.limits[domain]
	if !ok || limit <= 0 {
		limit = 1
	}
	if s.inUse[domain] >= limit {
		return false
	}
	s.inUse[domain]++
	return true
}

func (s *slotTracker) release(domain contract.ResourceDomain) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inUse[domain] > 0 {
		s.inUse[domain]--
	}
}

func (s *slotTracker) totalActive() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	total := 0
	for _, n := range s.inUse {
		total += n
	}
	return total
}

func (e *Engine) SetLimits(lim SlotLimits) {
	e.slots.setLimits(lim)
	e.signalDispatch()
}

package work

import (
	"comfy-workbench/internal/contract"
	"sync"
)

type SlotLimits struct {
	LocalGPU, RemoteSession, LocalCPU, Network int
}

type slotTracker struct {
	mu            sync.Mutex
	limits, inUse map[contract.ResourceDomain]int
}

func newSlotTracker(lim SlotLimits) *slotTracker {
	st := &slotTracker{limits: map[contract.ResourceDomain]int{}, inUse: map[contract.ResourceDomain]int{}}
	st.setLimits(lim)
	return st
}

func normLim(v, def int) int {
	if v <= 0 {
		return def
	}
	return v
}

func (s *slotTracker) setLimits(lim SlotLimits) {
	s.mu.Lock()
	s.limits[contract.DomainLocalGPU] = normLim(lim.LocalGPU, 1)
	s.limits[contract.DomainRemoteSession] = normLim(lim.RemoteSession, 2)
	s.limits[contract.DomainLocalCPU] = normLim(lim.LocalCPU, 4)
	s.limits[contract.DomainNetwork] = normLim(lim.Network, 4)
	s.mu.Unlock()
}

func (s *slotTracker) tryAcquire(domain contract.ResourceDomain) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inUse[domain] >= max(1, s.limits[domain]) {
		return false
	}
	s.inUse[domain]++
	return true
}

func (s *slotTracker) release(domain contract.ResourceDomain) {
	s.mu.Lock()
	if s.inUse[domain] > 0 {
		s.inUse[domain]--
	}
	s.mu.Unlock()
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

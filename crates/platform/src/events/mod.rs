use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use tokio::sync::broadcast;
use workbench_contracts::{DomainEvent, Principal, ResourceRef, Sensitivity, TaggedEvent};

const DEFAULT_BUS_CAPACITY: usize = 512;
const DEFAULT_REPLAY_CAPACITY: usize = 512;

/// Authorizes whether a `Principal` may receive a given `TaggedEvent` BEFORE serialization.
pub trait EventGrantChecker: Send + Sync {
    fn can_receive(&self, principal: &Principal, event: &TaggedEvent) -> bool;
}

impl<F> EventGrantChecker for F
where
    F: Fn(&Principal, &TaggedEvent) -> bool + Send + Sync,
{
    fn can_receive(&self, principal: &Principal, event: &TaggedEvent) -> bool {
        self(principal, event)
    }
}

/// Default policy when no domain-specific grant store is wired:
/// Owners receive everything; Agents receive only `Sensitivity::Public` events
/// without a private resource binding.
#[derive(Debug, Default, Clone, Copy)]
pub struct DefaultEventGrantChecker;

impl EventGrantChecker for DefaultEventGrantChecker {
    fn can_receive(&self, principal: &Principal, event: &TaggedEvent) -> bool {
        if principal.is_owner() {
            return true;
        }
        event.sensitivity == Sensitivity::Public && event.resource_ref.is_none()
    }
}

#[derive(Debug)]
struct ReplayState {
    next_id: u64,
    buffer: VecDeque<TaggedEvent>,
}

#[derive(Debug, Clone)]
pub struct EventBus {
    tx: broadcast::Sender<TaggedEvent>,
    replay: Arc<Mutex<ReplayState>>,
    replay_capacity: usize,
}

impl EventBus {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(16);
        let replay_capacity = cap.max(DEFAULT_REPLAY_CAPACITY);
        let (tx, _rx) = broadcast::channel(cap);
        Self {
            tx,
            replay: Arc::new(Mutex::new(ReplayState {
                next_id: 1,
                buffer: VecDeque::with_capacity(replay_capacity),
            })),
            replay_capacity,
        }
    }

    pub fn publish(
        &self,
        resource_ref: Option<ResourceRef>,
        sensitivity: Sensitivity,
        event: DomainEvent,
    ) -> TaggedEvent {
        let trace_id = crate::telemetry::current_trace_id();
        self.publish_with_trace(trace_id, resource_ref, sensitivity, event)
    }

    pub fn publish_with_trace(
        &self,
        trace_id: Option<String>,
        resource_ref: Option<ResourceRef>,
        sensitivity: Sensitivity,
        event: DomainEvent,
    ) -> TaggedEvent {
        let mut state = match self.replay.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let id = state.next_id;
        state.next_id = state.next_id.saturating_add(1);
        let tagged = TaggedEvent {
            id,
            timestamp_ms: Utc::now().timestamp_millis(),
            trace_id,
            resource_ref,
            sensitivity,
            event,
        };
        if state.buffer.len() >= self.replay_capacity {
            state.buffer.pop_front();
        }
        state.buffer.push_back(tagged.clone());
        let _ = self.tx.send(tagged.clone());
        drop(state);
        tagged
    }

    /// Return the latest published event ID, or `0` if no event has been published yet.
    pub fn latest_id(&self) -> u64 {
        let state = match self.replay.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.next_id.saturating_sub(1)
    }

    /// Return all retained events with `event.id > last_id` in publication order.
    /// Recorded synchronously inside `publish`, so replay is immune to broadcast lag.
    pub fn replay_since(&self, last_id: u64) -> Vec<TaggedEvent> {
        let state = match self.replay.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        state
            .buffer
            .iter()
            .filter(|ev| ev.id > last_id)
            .cloned()
            .collect()
    }

    pub fn subscribe_raw(&self) -> broadcast::Receiver<TaggedEvent> {
        self.tx.subscribe()
    }

    pub fn subscribe_for(
        &self,
        principal: Principal,
        grant_checker: Arc<dyn EventGrantChecker>,
    ) -> ScopedEventReceiver {
        ScopedEventReceiver {
            rx: self.tx.subscribe(),
            principal,
            grant_checker,
        }
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new(DEFAULT_BUS_CAPACITY)
    }
}

pub struct ScopedEventReceiver {
    rx: broadcast::Receiver<TaggedEvent>,
    principal: Principal,
    grant_checker: Arc<dyn EventGrantChecker>,
}

impl ScopedEventReceiver {
    /// Receive the next authorized `TaggedEvent`, dropping unauthorized or
    /// NSFW-sensitive events before callers ever see or serialize them.
    pub async fn recv(&mut self) -> Result<TaggedEvent, broadcast::error::RecvError> {
        loop {
            match self.rx.recv().await {
                Ok(event) => {
                    if self.grant_checker.can_receive(&self.principal, &event) {
                        return Ok(event);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    return Err(broadcast::error::RecvError::Lagged(skipped));
                }
                Err(broadcast::error::RecvError::Closed) => {
                    return Err(broadcast::error::RecvError::Closed);
                }
            }
        }
    }

    pub fn try_recv(&mut self) -> Result<TaggedEvent, broadcast::error::TryRecvError> {
        loop {
            let event = self.rx.try_recv()?;
            if self.grant_checker.can_receive(&self.principal, &event) {
                return Ok(event);
            }
        }
    }
}

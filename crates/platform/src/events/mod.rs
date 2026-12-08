use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::Utc;
use tokio::sync::broadcast;
use workbench_contracts::{DomainEvent, Principal, ResourceRef, Sensitivity, TaggedEvent};

const DEFAULT_BUS_CAPACITY: usize = 512;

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

#[derive(Debug, Clone)]
pub struct EventBus {
    tx: broadcast::Sender<TaggedEvent>,
    next_id: Arc<AtomicU64>,
}

impl EventBus {
    pub fn new(capacity: usize) -> Self {
        let (tx, _rx) = broadcast::channel(capacity.max(16));
        Self {
            tx,
            next_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn publish(
        &self,
        resource_ref: Option<ResourceRef>,
        sensitivity: Sensitivity,
        event: DomainEvent,
    ) -> TaggedEvent {
        let tagged = TaggedEvent {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            timestamp_ms: Utc::now().timestamp_millis(),
            resource_ref,
            sensitivity,
            event,
        };
        let _ = self.tx.send(tagged.clone());
        tagged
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

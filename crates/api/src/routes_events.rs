use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::get;
use futures_util::stream::{self, Stream};
use tokio::sync::broadcast::error::RecvError;
use tokio_util::sync::CancellationToken;
use workbench_auth::AuthGrantChecker;
use workbench_contracts::{DomainEvent, Principal, TaggedEvent};
use workbench_platform::events::{EventBus, EventGrantChecker, ScopedEventReceiver};

use crate::middleware::{ApiState, AuthPrincipal};

pub fn router() -> Router<ApiState> {
    Router::new().route("/api/events", get(events_stream))
}

struct StreamState {
    pending: VecDeque<TaggedEvent>,
    highest_sent_id: u64,
    receiver: ScopedEventReceiver,
    bus: EventBus,
    principal: Principal,
    checker: Arc<AuthGrantChecker>,
    shutdown: CancellationToken,
}

async fn events_stream(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    headers: HeaderMap,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let last_event_id = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());

    let checker = Arc::new(AuthGrantChecker::new(state.services.auth.clone()));
    // Snapshot baseline ID before subscribing so live events published after subscribe
    // are never skipped, while lag recovery never replays pre-connection history.
    let baseline_id = state.services.events.latest_id();
    // Subscribe BEFORE reading replay ring buffer so no events are missed between replay and live stream.
    let receiver = state
        .services
        .events
        .subscribe_for(principal.clone(), checker.clone());

    let mut pending = VecDeque::new();
    if let Some(since_id) = last_event_id {
        for ev in state.services.events.replay_since(since_id) {
            if checker.can_receive(&principal, &ev) {
                pending.push_back(ev);
            }
        }
    }

    let initial = StreamState {
        pending,
        highest_sent_id: last_event_id.unwrap_or(baseline_id),
        receiver,
        bus: state.services.events.clone(),
        principal,
        checker,
        shutdown: state.services.shutdown_token.clone(),
    };

    let event_stream = stream::unfold(initial, |mut st| async move {
        if st.shutdown.is_cancelled() {
            return None;
        }
        if let Some(ev) = st.pending.pop_front() {
            st.highest_sent_id = st.highest_sent_id.max(ev.id);
            let sse_event = encode_sse_event(&ev);
            return Some((Ok(sse_event), st));
        }

        loop {
            let recv_result = tokio::select! {
                biased;
                () = st.shutdown.cancelled() => return None,
                res = st.receiver.recv() => res,
            };
            match recv_result {
                Ok(ev) => {
                    if ev.id <= st.highest_sent_id {
                        continue;
                    }
                    st.highest_sent_id = ev.id;
                    let sse_event = encode_sse_event(&ev);
                    return Some((Ok(sse_event), st));
                }
                Err(RecvError::Lagged(_)) => {
                    // Recover missed events from the synchronous EventBus replay ring buffer.
                    for ev in st.bus.replay_since(st.highest_sent_id) {
                        if ev.id > st.highest_sent_id && st.checker.can_receive(&st.principal, &ev)
                        {
                            st.pending.push_back(ev);
                        }
                    }
                    if let Some(ev) = st.pending.pop_front() {
                        st.highest_sent_id = st.highest_sent_id.max(ev.id);
                        return Some((Ok(encode_sse_event(&ev)), st));
                    }
                }
                Err(RecvError::Closed) => return None,
            }
        }
    });

    Sse::new(event_stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    )
}

fn encode_sse_event(tagged: &TaggedEvent) -> Event {
    let base = Event::default()
        .id(tagged.id.to_string())
        .event(domain_event_name(&tagged.event));
    match base.json_data(tagged) {
        Ok(ev) => ev,
        Err(_) => Event::default()
            .id(tagged.id.to_string())
            .event("error")
            .data("{}"),
    }
}

fn domain_event_name(event: &DomainEvent) -> &'static str {
    match event {
        DomainEvent::JobStateChanged { .. } => "job_state_changed",
        DomainEvent::JobProgress { .. } => "job_progress",
        DomainEvent::JobLogAppended { .. } => "job_log_appended",
        DomainEvent::BatchStatusChanged { .. } => "batch_status_changed",
        DomainEvent::RunUpdated { .. } => "run_updated",
        DomainEvent::InstanceStatusChanged { .. } => "instance_status_changed",
        DomainEvent::ComfyProgress { .. } => "comfy_progress",
        DomainEvent::ComfyPreview { .. } => "comfy_preview",
        DomainEvent::NsfwVerdictResolved { .. } => "nsfw_verdict_resolved",
        DomainEvent::CollectionUpdated { .. } => "collection_updated",
        DomainEvent::AgentGrantChanged { .. } => "agent_grant_changed",
        DomainEvent::AgentProposalCreated { .. } => "agent_proposal_created",
        DomainEvent::SettingsChanged { .. } => "settings_changed",
    }
}

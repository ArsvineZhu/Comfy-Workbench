import type { QueryClient } from "@tanstack/react-query";
import type { DomainEventByType, WorkbenchEventStream } from "@comfy-workbench/client";
import type { AgentProposal, DomainEvent, JobLogEntry, TaggedEvent } from "@comfy-workbench/protocol";
import { agentKeys } from "./agentQueries";
import { workbenchClient } from "./http";
import { hubKeys, runtimeKeys } from "./hubQueries";
import { invalidateStudioMedia, studioKeys } from "./media";

export function invalidateRuntimeQueryKeysForEvent(
  queryClient: QueryClient,
  ev: DomainEvent,
  options?: { hasPendingSettingsWrite?: boolean },
): void {
  switch (ev.type) {
    case "instance_status_changed":
      void queryClient.invalidateQueries({ queryKey: runtimeKeys.instances });
      break;
    case "settings_changed":
      if (!options?.hasPendingSettingsWrite) {
        void queryClient.invalidateQueries({ queryKey: runtimeKeys.system });
      }
      break;
    case "job_state_changed":
      void queryClient.invalidateQueries({ queryKey: runtimeKeys.jobs });
      if (ev.status === "succeeded") {
        void queryClient.invalidateQueries({ queryKey: runtimeKeys.localModels });
      }
      if (ev.status === "succeeded" || ev.status === "failed" || ev.status === "cancelled") {
        void queryClient.invalidateQueries({ queryKey: runtimeKeys.instances });
        if (ev.kind === "loraTag" || ev.kind === "loraWatermarkScan") {
          void queryClient.invalidateQueries({ queryKey: hubKeys.loraProjectPrefix });
          if (ev.kind === "loraWatermarkScan") {
            void queryClient.invalidateQueries({ queryKey: hubKeys.watermarksPrefix });
          }
        }
      }
      break;
    case "batch_status_changed":
      void queryClient.invalidateQueries({ queryKey: studioKeys.batches }, { cancelRefetch: false });
      if (ev.outputChanged) {
        void queryClient.invalidateQueries({ queryKey: hubKeys.runs });
        void invalidateStudioMedia(queryClient, "output");
      }
      break;
    case "run_updated":
      void queryClient.invalidateQueries({ queryKey: hubKeys.runs });
      break;
    case "collection_updated":
      void queryClient.invalidateQueries({ queryKey: studioKeys.collections });
      void queryClient.invalidateQueries({ queryKey: studioKeys.collection(ev.collectionId) });
      break;
    case "agent_grant_changed":
      void queryClient.invalidateQueries({ queryKey: agentKeys.grants() });
      void queryClient.invalidateQueries({ queryKey: agentKeys.tokens });
      void queryClient.invalidateQueries({ queryKey: agentKeys.auditPrefix });
      break;
    case "agent_proposal_created":
      void queryClient.invalidateQueries({ queryKey: agentKeys.proposals() });
      break;
  }
}

export type StudioComfyEvent =
  | DomainEventByType<"comfy_progress">
  | DomainEventByType<"comfy_preview">;

interface EventSubscriber {
  onComfy?: (event: StudioComfyEvent) => void;
  onNsfwVerdict?: (event: DomainEventByType<"nsfw_verdict_resolved">) => void;
  onInstanceChanged?: (event: DomainEventByType<"instance_status_changed">) => void;
  onBatchStatus?: (event: DomainEventByType<"batch_status_changed">) => void;
  onRunUpdated?: (event: DomainEventByType<"run_updated">) => void;
  onJobState?: (event: DomainEventByType<"job_state_changed">) => void;
  onJobProgress?: (event: DomainEventByType<"job_progress">) => void;
  onJobLog?: (entry: JobLogEntry) => void;
  onSettingsChanged?: (event: DomainEventByType<"settings_changed">) => void;
  onCollectionUpdated?: (event: DomainEventByType<"collection_updated">) => void;
  onAgentGrantChanged?: (event: DomainEventByType<"agent_grant_changed">) => void;
  onAgentProposalCreated?: (proposal: AgentProposal) => void;
  onDomainEvent?: (event: TaggedEvent) => void;
  onStatusChange?: (connected: boolean) => void;
}

const subscribers = new Set<EventSubscriber>();
let activeStream: WorkbenchEventStream | null = null;
let isConnected = false;

function broadcastStatus(connected: boolean): void {
  if (isConnected === connected) {
    return;
  }
  isConnected = connected;
  for (const sub of subscribers) {
    sub.onStatusChange?.(connected);
  }
}

function dispatchDomainEvent(tagged: TaggedEvent): void {
  const ev: DomainEvent = tagged.event;
  for (const sub of subscribers) {
    sub.onDomainEvent?.(tagged);
  }

  switch (ev.type) {
    case "comfy_progress":
    case "comfy_preview":
      for (const sub of subscribers) sub.onComfy?.(ev);
      break;
    case "nsfw_verdict_resolved":
      for (const sub of subscribers) sub.onNsfwVerdict?.(ev);
      break;
    case "instance_status_changed":
      for (const sub of subscribers) sub.onInstanceChanged?.(ev);
      break;
    case "batch_status_changed":
      for (const sub of subscribers) sub.onBatchStatus?.(ev);
      break;
    case "run_updated":
      for (const sub of subscribers) sub.onRunUpdated?.(ev);
      break;
    case "job_state_changed":
      for (const sub of subscribers) sub.onJobState?.(ev);
      break;
    case "job_progress":
      for (const sub of subscribers) sub.onJobProgress?.(ev);
      break;
    case "job_log_appended":
      for (const sub of subscribers) sub.onJobLog?.(ev.entry);
      break;
    case "settings_changed":
      for (const sub of subscribers) sub.onSettingsChanged?.(ev);
      break;
    case "collection_updated":
      for (const sub of subscribers) sub.onCollectionUpdated?.(ev);
      break;
    case "agent_grant_changed":
      for (const sub of subscribers) sub.onAgentGrantChanged?.(ev);
      break;
    case "agent_proposal_created":
      for (const sub of subscribers) sub.onAgentProposalCreated?.(ev.proposal);
      break;
  }
}

function ensureConnected(): void {
  if (activeStream || subscribers.size === 0 || typeof window === "undefined") {
    return;
  }
  const stream = workbenchClient.events({
    path: "/api/events",
    onEvent: dispatchDomainEvent,
    onConnectionChange: broadcastStatus,
  });
  activeStream = stream;
  stream.start();
}

function teardownIfIdle(): void {
  if (subscribers.size > 0) {
    return;
  }
  if (activeStream) {
    activeStream.close();
    activeStream = null;
  }
  isConnected = false;
}

export function subscribeStudioEvents(sub: EventSubscriber): () => void {
  subscribers.add(sub);
  sub.onStatusChange?.(isConnected);
  ensureConnected();
  return () => {
    subscribers.delete(sub);
    sub.onStatusChange?.(false);
    teardownIfIdle();
  };
}

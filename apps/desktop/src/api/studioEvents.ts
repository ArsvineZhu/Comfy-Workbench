import type { WorkbenchEventStream } from "@comfy-workbench/client";
import type {
  AgentProposal,
  DomainEvent,
  JobInputPrompt,
  JobLogEntry,
  JobStatus,
  TaggedEvent,
} from "@comfy-workbench/protocol";
import { assetNsfwKey, type NsfwVerdict } from "@/lib/nsfw";
import type { StudioInstancesResponse } from "./compute";
import { workbenchClient } from "./http";

export type StudioComfyEvent =
  | { type: "instance"; data: StudioInstancesResponse }
  | { type: "preview"; promptId: string; nodeId: string | null; dataUrl: string }
  | { type: "progress"; data: { value?: number; max?: number; prompt_id?: string; node?: string } }
  | { type: "executing"; data: { node?: string | null; prompt_id?: string } };

interface NsfwVerdictSsePayload {
  key: string;
  verdict: NsfwVerdict;
}

interface BatchStatusSsePayload {
  id: string;
  updatedAt: string;
  outputChanged: boolean;
}

interface JobStateEventPayload {
  jobId: string;
  status: JobStatus;
  error?: string;
  pendingPrompt?: JobInputPrompt;
}

interface RunUpdatedEventPayload {
  submissionId: string;
  state: string;
  updatedAt: string;
}

interface CollectionUpdatedEventPayload {
  collectionId: string;
  revision: string;
  updatedAt: string;
}

interface AgentGrantEventPayload {
  tokenId: string;
  grantId?: string;
  action: string;
}

interface EventSubscriber {
  onComfy?: (event: StudioComfyEvent) => void;
  onNsfwVerdict?: (payload: NsfwVerdictSsePayload) => void;
  onInstanceChanged?: (payload: { activeUrl?: string; online: boolean }) => void;
  onBatchStatus?: (payload: BatchStatusSsePayload) => void;
  onRunUpdated?: (payload: RunUpdatedEventPayload) => void;
  onJobState?: (payload: JobStateEventPayload) => void;
  onJobLog?: (entry: JobLogEntry) => void;
  onSettingsChanged?: (keys: string[]) => void;
  onCollectionUpdated?: (payload: CollectionUpdatedEventPayload) => void;
  onAgentGrantChanged?: (payload: AgentGrantEventPayload) => void;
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
    case "comfy_progress": {
      const comfy: StudioComfyEvent = {
        type: "progress",
        data: { prompt_id: ev.promptId, node: ev.nodeId ?? undefined, value: ev.value, max: ev.max },
      };
      for (const sub of subscribers) sub.onComfy?.(comfy);
      break;
    }
    case "comfy_preview": {
      const comfy: StudioComfyEvent = {
        type: "preview",
        promptId: ev.promptId,
        nodeId: ev.nodeId ?? null,
        dataUrl: ev.dataUrl,
      };
      for (const sub of subscribers) sub.onComfy?.(comfy);
      break;
    }
    case "nsfw_verdict_resolved": {
      const verdict: NsfwVerdict = {
        isNsfw: ev.isNsfw,
        level: ev.level === "explicit" || ev.level === "questionable" ? ev.level : "safe",
        score: ev.score,
        source: ev.source || "server",
      };
      const keys = /^[0-9a-f]{64}$/i.test(ev.cacheKey)
        ? [ev.cacheKey, assetNsfwKey(ev.cacheKey), `asset-visual:${ev.cacheKey}`]
        : [ev.cacheKey];
      for (const key of keys) {
        const payload: NsfwVerdictSsePayload = { key, verdict };
        for (const sub of subscribers) sub.onNsfwVerdict?.(payload);
      }
      break;
    }
    case "instance_status_changed": {
      for (const sub of subscribers) {
        sub.onInstanceChanged?.({ activeUrl: ev.activeUrl, online: ev.online });
      }
      break;
    }
    case "batch_status_changed": {
      const payload: BatchStatusSsePayload = {
        id: ev.batchId,
        updatedAt: ev.updatedAt,
        outputChanged: ev.outputChanged,
      };
      for (const sub of subscribers) sub.onBatchStatus?.(payload);
      break;
    }
    case "run_updated": {
      for (const sub of subscribers) {
        sub.onRunUpdated?.({
          submissionId: ev.submissionId,
          state: ev.state,
          updatedAt: ev.updatedAt,
        });
      }
      break;
    }
    case "job_state_changed": {
      for (const sub of subscribers) {
        sub.onJobState?.({
          jobId: ev.jobId,
          status: ev.status,
          error: ev.error,
          pendingPrompt: ev.pendingPrompt,
        });
      }
      break;
    }
    case "job_log_appended": {
      for (const sub of subscribers) {
        sub.onJobLog?.(ev.entry);
      }
      break;
    }
    case "settings_changed": {
      for (const sub of subscribers) sub.onSettingsChanged?.(ev.keys);
      break;
    }
    case "collection_updated": {
      for (const sub of subscribers) {
        sub.onCollectionUpdated?.({
          collectionId: ev.collectionId,
          revision: ev.revision,
          updatedAt: ev.updatedAt,
        });
      }
      break;
    }
    case "agent_grant_changed": {
      for (const sub of subscribers) {
        sub.onAgentGrantChanged?.({
          tokenId: ev.tokenId,
          grantId: ev.grantId,
          action: ev.action,
        });
      }
      break;
    }
    case "agent_proposal_created": {
      for (const sub of subscribers) {
        sub.onAgentProposalCreated?.(ev.proposal);
      }
      break;
    }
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

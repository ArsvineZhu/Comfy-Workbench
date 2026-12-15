import { useEffect, useSyncExternalStore } from "react";
import {
  QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  EmptyInput,
  InteractivePrompt,
  JobOutputLine,
  JobView,
  OperationInput,
  OperationName,
  OperationOutput,
  TaggedEvent,
} from "@comfy-workbench/protocol";
import { callOp, subscribeEvents, WorkbenchError } from "./ipc";

const MAX_BUFFERED_LINES_PER_JOB = 1200;
const EMPTY_LINES: readonly JobOutputLine[] = [];

const DOMAIN_OP_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  auth: ["auth.", "token.", "audit.", "status"],
  tokens: ["token.", "auth.", "audit."],
  proposals: ["proposal.", "collections.", "lora.", "status"],
  assets: ["assets.", "vision."],
  vision: ["vision.", "assets."],
  compute: ["compute.", "models.", "status"],
  models: ["models.", "compute."],
  dictionary: ["dictionary."],
  studio: ["collections.", "presets.", "scene.", "studio.", "workflows.", "dictionary."],
  workflows: ["workflows.", "llm."],
  generation: ["runs.", "batches.", "scene."],
  runs: ["runs.", "batches."],
  lora: ["lora."],
  training: ["lora."],
  jobs: ["job.", "status"],
  config: ["config.", "llm.settings.", "status"],
};

class LiveJobStreamStore {
  private outputs = new Map<string, readonly JobOutputLine[]>();
  private prompts = new Map<string, InteractivePrompt>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  appendOutput(line: JobOutputLine): void {
    const cur = this.outputs.get(line.jobId) ?? [];
    if (cur.length > 0 && cur[cur.length - 1]!.seq >= line.seq) return;
    const next =
      cur.length >= MAX_BUFFERED_LINES_PER_JOB
        ? [...cur.slice(cur.length - MAX_BUFFERED_LINES_PER_JOB + 1), line]
        : [...cur, line];
    this.outputs.set(line.jobId, next);
    this.notify();
  }

  seedOutputs(jobId: string, lines: readonly JobOutputLine[]): void {
    if (!lines.length) return;
    const bySeq = new Map<number, JobOutputLine>();
    for (const l of this.outputs.get(jobId) ?? []) bySeq.set(l.seq, l);
    for (const l of lines) bySeq.set(l.seq, l);
    this.outputs.set(
      jobId,
      [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_BUFFERED_LINES_PER_JOB),
    );
    this.notify();
  }

  getOutputs(jobId: string): readonly JobOutputLine[] {
    return this.outputs.get(jobId) ?? EMPTY_LINES;
  }

  setPrompt(jobId: string, prompt: InteractivePrompt | undefined): void {
    if (prompt) this.prompts.set(jobId, prompt);
    else this.prompts.delete(jobId);
    this.notify();
  }

  getPrompt(jobId: string): InteractivePrompt | undefined {
    return this.prompts.get(jobId);
  }

  reset(): void {
    this.outputs.clear();
    this.prompts.clear();
    this.notify();
  }
}

export const liveJobStreamStore = new LiveJobStreamStore();

export function createWorkbenchQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { staleTime: 30_000, gcTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
}

export function opQueryKey<N extends OperationName>(name: N, input?: OperationInput<N>) {
  return ["op", name, (input ?? {}) as OperationInput<N>] as const;
}

function matchesDomainOrTopic(queryKey: readonly unknown[], topics: readonly string[]): boolean {
  if (!topics.length) return false;
  const root = queryKey[0];
  if (typeof root === "string" && topics.includes(root)) return true;
  if (root !== "op" || typeof queryKey[1] !== "string") return false;
  const opName = queryKey[1];
  return topics.some((raw) => {
    const t = raw.trim();
    return (
      Boolean(t) &&
      (opName === t ||
        opName.startsWith(`${t}.`) ||
        DOMAIN_OP_PREFIXES[t]?.some((p) => opName === p || opName.startsWith(p)))
    );
  });
}

function patchJobInCaches(
  queryClient: QueryClient,
  jobId: string,
  updater: (prev: JobView | undefined) => JobView | undefined,
): boolean {
  let touched = false;
  queryClient.setQueriesData<readonly JobView[]>(
    { predicate: (q) => q.queryKey[0] === "op" && q.queryKey[1] === "job.list" },
    (existing) => {
      if (!Array.isArray(existing)) return existing;
      const idx = existing.findIndex((j) => j.id === jobId);
      if (idx >= 0) {
        const nextJob = updater(existing[idx]);
        if (!nextJob) return existing;
        touched = true;
        const clone = [...existing];
        clone[idx] = nextJob;
        return clone;
      }
      const inserted = updater(undefined);
      if (!inserted) return existing;
      touched = true;
      return [inserted, ...existing];
    },
  );
  queryClient.setQueriesData<JobView>(
    {
      predicate: (q) =>
        q.queryKey[0] === "op" &&
        q.queryKey[1] === "job.view" &&
        typeof q.queryKey[2] === "object" &&
        q.queryKey[2] !== null &&
        (q.queryKey[2] as { id?: string }).id === jobId,
    },
    (existing) => {
      const next = updater(existing);
      if (next) touched = true;
      return next ?? existing;
    },
  );
  return touched;
}

export function applyWorkbenchEvent(queryClient: QueryClient, ev: TaggedEvent): void {
  const extraTopics = (ev as TaggedEvent & { readonly topics?: readonly string[] }).topics ?? [];
  const topics = [...new Set([...(ev.domains ?? []), ...extraTopics])];
  const de = ev.event;

  switch (de.kind) {
    case "jobUpdated": {
      if (de.job.status !== "waitingInput" || de.job.pendingPrompt) {
        liveJobStreamStore.setPrompt(de.job.id, de.job.pendingPrompt);
      }
      if (!patchJobInCaches(queryClient, de.job.id, () => de.job)) {
        void queryClient.invalidateQueries({
          predicate: (q) => q.queryKey[0] === "op" && q.queryKey[1] === "job.list",
        });
      }
      break;
    }
    case "jobPrompt": {
      liveJobStreamStore.setPrompt(de.jobId, de.prompt);
      if (
        !patchJobInCaches(queryClient, de.jobId, (prev) =>
          prev ? { ...prev, status: "waitingInput", pendingPrompt: de.prompt } : undefined,
        )
      ) {
        void queryClient.invalidateQueries({
          predicate: (q) => q.queryKey[0] === "op" && q.queryKey[1] === "job.list",
        });
      }
      break;
    }
    case "jobOutput":
      liveJobStreamStore.appendOutput(de.output);
      return;
    case "configChanged":
      topics.push("config");
      break;
    case "loginRequested":
      topics.push("auth");
      break;
    case "proposalUpdated":
      topics.push("proposals");
      break;
    case "computeUpdated":
      topics.push("compute");
      break;
    case "lagged":
      void queryClient.invalidateQueries();
      return;
    case "resourceChanged":
    case "resourceDeleted": {
      const k = de.resource?.kind ?? ev.resource?.kind;
      if (k === "collection") topics.push("studio");
      if (k === "run") topics.push("runs");
      if (k === "loraProject") topics.push("lora");
      if (k === "asset") topics.push("assets", "vision");
      break;
    }
  }
  if (topics.length > 0) {
    void queryClient.invalidateQueries({
      predicate: (query) => matchesDomainOrTopic(query.queryKey, topics),
    });
  }
}

export function WorkbenchEventSync(): null {
  const queryClient = useQueryClient();
  useEffect(() => subscribeEvents((ev) => applyWorkbenchEvent(queryClient, ev)), [queryClient]);
  return null;
}

type OpQueryOpts<N extends OperationName> = Omit<
  UseQueryOptions<
    OperationOutput<N>,
    WorkbenchError,
    OperationOutput<N>,
    ReturnType<typeof opQueryKey<N>>
  >,
  "queryKey" | "queryFn"
>;

export function useOpQuery<N extends OperationName>(
  name: N,
  ...rest: EmptyInput extends OperationInput<N>
    ? [input?: OperationInput<N>, options?: OpQueryOpts<N>]
    : [input: OperationInput<N>, options?: OpQueryOpts<N>]
): UseQueryResult<OperationOutput<N>, WorkbenchError> {
  const input = (rest[0] ?? {}) as OperationInput<N>;
  return useQuery({
    queryKey: opQueryKey(name, input),
    queryFn: () => callOp(name, input),
    ...rest[1],
  });
}

export function useOpMutation<N extends OperationName>(
  name: N,
  options?: Omit<
    UseMutationOptions<OperationOutput<N>, WorkbenchError, OperationInput<N>>,
    "mutationFn"
  > & {
    readonly invalidateDomains?: readonly string[];
    readonly invalidateTopics?: readonly string[];
  },
): UseMutationResult<OperationOutput<N>, WorkbenchError, OperationInput<N>> {
  const queryClient = useQueryClient();
  const { invalidateDomains, invalidateTopics, onSuccess, ...restOptions } = options ?? {};
  const mergedTopics = [...(invalidateDomains ?? []), ...(invalidateTopics ?? [])];
  return useMutation({
    mutationFn: (input: OperationInput<N>) => callOp(name, input),
    onSuccess: async (data, variables, onMutateResult, context) => {
      if (mergedTopics.length > 0) {
        await queryClient.invalidateQueries({
          predicate: (q) => matchesDomainOrTopic(q.queryKey, mergedTopics),
        });
      }
      await onSuccess?.(data, variables, onMutateResult, context);
    },
    ...restOptions,
  });
}

export function useLiveJobOutputs(jobId: string | null | undefined): readonly JobOutputLine[] {
  return useSyncExternalStore(
    liveJobStreamStore.subscribe,
    () => (jobId ? liveJobStreamStore.getOutputs(jobId) : EMPTY_LINES),
    () => EMPTY_LINES,
  );
}

export function useLiveJobPrompt(jobId: string | null | undefined): InteractivePrompt | undefined {
  return useSyncExternalStore(
    liveJobStreamStore.subscribe,
    () => (jobId ? liveJobStreamStore.getPrompt(jobId) : undefined),
    () => undefined,
  );
}

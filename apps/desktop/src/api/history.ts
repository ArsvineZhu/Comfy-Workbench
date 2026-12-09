import type {
  JsonValue,
  RunDetail,
  RunOutputDto,
  RunParamsSnapshot,
} from "@comfy-workbench/protocol";
import { workbenchApi } from "./http";

export type { RunDetail, RunOutputDto, RunParamsSnapshot };

export type ControlValue = string | number | boolean;

export type RunOutputStage = "final" | "base" | "saved" | "pose" | "wash" | "refined" | "preview";

export function extractControlOverrides(
  raw: Record<string, JsonValue> | undefined,
): Record<string, ControlValue> {
  if (!raw) return {};
  const out: Record<string, ControlValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    }
  }
  return out;
}

export const historyApi = {
  listRuns: async (limit = 100): Promise<{ runs: RunDetail[] }> => {
    const runs = await workbenchApi.generation.listRunsDetail(limit);
    return { runs };
  },

  getRun: (submissionId: string, signal: AbortSignal): Promise<RunDetail> =>
    workbenchApi.generation.getRun(submissionId, signal),

  deleteRun: (submissionId: string) => workbenchApi.generation.deleteRun(submissionId),
};

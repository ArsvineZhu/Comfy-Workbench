import type { JsonValue, RunDetail, RunOutputDto, RunParamsSnapshot } from "@comfy-workbench/protocol";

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

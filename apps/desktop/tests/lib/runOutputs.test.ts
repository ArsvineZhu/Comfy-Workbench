import { describe, expect, it } from "vitest";
import { extractControlOverrides } from "@/lib/runOutputs";
import { isBatchItemCancellable } from "@/studio/lib/workflowRun";

describe("history helpers and canonical batch statuses", () => {
  it("extracts scalar control overrides and drops nested/null JSON values", () => {
    expect(
      extractControlOverrides({
        steps: 28,
        cfg: 5.5,
        sampler: "euler_ancestral",
        hires: true,
        nested: { skip: 1 },
        empty: null,
      }),
    ).toEqual({
      steps: 28,
      cfg: 5.5,
      sampler: "euler_ancestral",
      hires: true,
    });
    expect(extractControlOverrides(undefined)).toEqual({});
  });

  it("treats terminal batch item statuses as non-cancellable", () => {
    expect(isBatchItemCancellable("running")).toBe(true);
    expect(isBatchItemCancellable("queued")).toBe(true);
    expect(isBatchItemCancellable("completed")).toBe(false);
    expect(isBatchItemCancellable("cancelled")).toBe(false);
    expect(isBatchItemCancellable("failed")).toBe(false);
  });
});

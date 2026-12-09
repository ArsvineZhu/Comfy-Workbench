import { describe, expect, it, vi } from "vitest";
import { workbenchApi } from "./http";
import { historyApi } from "./history";
import { studioApi } from "@/studio/api";
import { isBatchItemCancellable } from "@/studio/contracts/batch";

describe("run output hydration and canonical batch statuses", () => {
  it("preserves output dimensions, file size, and NSFW verdict in historyApi.getRun", async () => {
    const sha = "a".repeat(64);
    const spy = vi.spyOn(workbenchApi.generation, "getRun").mockResolvedValueOnce({
      summary: {
        submissionId: "run-1",
        instanceKind: "local",
        instanceName: "Local ComfyUI",
        workflowId: "CunnyLite-EX-V1",
        state: "succeeded",
        title: "Test Run",
        outputCount: 1,
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      },
      positive: "1girl",
      negative: "",
      params: undefined,
      redacted: false,
      outputs: [
        {
          position: 0,
          nodeExecutionId: "9",
          imageType: "output",
          filename: "final.png",
          subfolder: "",
          stage: "final",
          assetSha256: sha,
          width: 768,
          height: 1368,
          sizeBytes: 42000,
          nsfw: {
            isNsfw: true,
            level: "explicit",
            score: 0.95,
            source: "pixai",
            updatedAt: "2026-12-08T00:00:00Z",
          },
          redacted: false,
          mediaUrl: `/api/media/blob/${sha}`,
          thumbUrl: `/api/media/thumb/${sha}`,
        },
      ],
    });

    try {
      const run = await historyApi.getRun("run-1", new AbortController().signal);
      expect(run.outputs[0]).toMatchObject({
        stage: "final",
        width: 768,
        height: 1368,
        sizeBytes: 42000,
        mediaUrl: `/api/media/blob/${sha}`,
        thumbUrl: `/api/media/thumb/${sha}`,
        nsfw: { isNsfw: true, level: "explicit", score: 0.95, source: "pixai" },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("maps canonical batch item statuses in studioApi.activeRun", async () => {
    const spy = vi.spyOn(workbenchApi.generation, "getCurrentBatch").mockResolvedValueOnce({
      id: "batch-1",
      kind: "single",
      collectionId: "",
      title: "Latest",
      instanceKind: "local",
      instanceName: "Local",
      instanceUrl: "http://127.0.0.1:8188",
      cancelRequested: false,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
      items: [
        {
          id: "item-1",
          batchId: "batch-1",
          position: 0,
          sceneId: "",
          title: "Item 1",
          workflowName: "Demo",
          status: "completed",
          error: "",
          archived: true,
          attempts: 1,
          expectedOutputs: 1,
          archivedOutputs: 1,
        },
        {
          id: "item-2",
          batchId: "batch-1",
          position: 1,
          sceneId: "",
          title: "Item 2",
          workflowName: "Demo",
          status: "cancelled",
          error: "",
          archived: false,
          attempts: 1,
          expectedOutputs: 1,
          archivedOutputs: 0,
        },
      ],
    });

    try {
      const { batch } = await studioApi.activeRun(new AbortController().signal);
      expect(batch?.items[0]?.status).toBe("completed");
      expect(isBatchItemCancellable(batch?.items[0]?.status ?? "")).toBe(false);
      expect(batch?.items[1]?.status).toBe("cancelled");
      expect(isBatchItemCancellable(batch?.items[1]?.status ?? "")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

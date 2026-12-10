// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BatchSummary, SubmitBatchRequest } from "@comfy-workbench/protocol";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { I18nProvider } from "@/i18n";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import { createCollection, createScene, createToken } from "@/studio/document/model";
import { CollectionBatchDialog } from "./CollectionBatchDialog";

const { listBatches, submitBatch, updateBatchStatus } = vi.hoisted(() => ({
  listBatches: vi.fn(), submitBatch: vi.fn(), updateBatchStatus: vi.fn(),
}));
vi.mock("@/api/http", async () => {
  const actual = await vi.importActual<typeof import("@/api/http")>("@/api/http");
  return {
    ...actual,
    workbenchApi: {
      ...actual.workbenchApi,
      generation: { ...actual.workbenchApi.generation, listBatches, submitBatch },
    },
  };
});
vi.mock("@/studio/api", () => ({ updateBatchStatus }));

it("queues the selected draft scene and resumes missing outputs from a freshly opened workspace", async () => {
  const asset = "a".repeat(64);
  const instanceUrl = "http://127.0.0.1:8191";
  const collection = createCollection({ title: "Synthetic collection", workflowName: "default.json", sceneTitle: "First draft" });
  const second = createScene("Second draft");
  const secondGroup = second.sections[0];
  if (!secondGroup) throw new Error("Missing default group");
  secondGroup.tokens.push(createToken("soft lighting"));
  second.workflow = { workflowName: "alternate.json", overrides: { seed: 43 }, randomSeed: false, inputAssets: { "input:image": asset } };
  collection.scenes.push(second);

  const controls: WorkflowControlField[] = [{
    key: "sampler:seed", nodeId: "sampler", inputName: "seed", label: "Seed", labelEn: "Seed", group: "Sampler", scope: "scene",
    kind: "int", defaultValue: 5, value: 5, advanced: false, bindingKey: "seed",
  }];
  const getControls = vi.fn(async () => controls);
  let savedBatches: BatchSummary[] = [];
  listBatches.mockImplementation(async () => savedBatches);
  submitBatch.mockImplementation(async (data: SubmitBatchRequest) => {
    const batchId = data.requestId ?? "batch-fixture";
    const batch: BatchSummary = {
      id: batchId, kind: "batch", collectionId: data.collectionId, title: collection.title, instanceKind: "local",
      instanceUrl, instanceName: "Synthetic backend", cancelRequested: false,
      createdAt: "2026-12-05T06:01:00Z", updatedAt: "2026-12-05T06:02:00Z",
      items: data.scenes.map((scene, index) => ({
        id: `item-${index}`, batchId, position: index, sceneId: scene.sceneId, title: scene.title,
        workflowName: scene.workflowName, submissionId: "remote-run-id", promptId: "remote-run-id",
        status: "needs_review", expectedOutputs: 2, archivedOutputs: 1, error: "A download was interrupted",
        archived: false, attempts: 1,
      })),
    };
    savedBatches = [batch];
    return { batch };
  });
  updateBatchStatus.mockImplementation(async (id: string) => {
    const existing = savedBatches.find((batch) => batch.id === id);
    if (!existing) throw new Error("Missing batch");
    const completed: BatchSummary = {
      ...existing,
      items: existing.items.map((item) => ({ ...item, status: "completed", archived: true, archivedOutputs: 2, error: "" })),
    };
    savedBatches = [completed];
    return completed;
  });

  const host = document.createElement("div");
  document.body.append(host);
  const roots = new Set<ReturnType<typeof createRoot>>();
  const clients = new Set<ReturnType<typeof createWorkbenchQueryClient>>();
  const click = async (text: string, scope: ParentNode = document) => {
    const button = [...scope.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
    expect(button).toBeDefined();
    await act(async () => button?.click());
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  };
  const mount = async () => {
    const client = createWorkbenchQueryClient();
    const root = createRoot(host);
    clients.add(client);
    roots.add(root);
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <I18nProvider locale="en-US">
          <CollectionBatchDialog collection={collection} preset={null} instanceUrl={instanceUrl} ready
            workflows={[
              { name: "default.json", title: "Default", controlCount: 1, outputStages: [{ nodeId: "9", stage: "final" }] },
              { name: "alternate.json", title: "Alternate", controlCount: 1, outputStages: [{ nodeId: "9", stage: "final" }] },
            ]}
            getControls={getControls} onNotify={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    ));
    await click("Batch generation", host);
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) throw new Error("Missing generation queue dialog");
    return { root, dialog };
  };

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const first = await mount();
    const boxes = first.dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect([...boxes].map((box) => box.checked)).toEqual([true, true]);
    await act(async () => boxes[0]?.click());
    await click("Queue selected scenes (1)", first.dialog);

    const request = submitBatch.mock.calls[0]?.[0] as SubmitBatchRequest | undefined;
    expect(request).toMatchObject({ instanceUrl, collectionId: collection.id, scenes: [{
      sceneId: second.id,
      workflowName: "alternate.json",
      positive: "soft lighting",
      randomSeed: false,
      overrides: { "sampler:seed": 43 },
      inputAssets: { "input:image": asset },
    }] });
    expect(getControls).toHaveBeenCalledExactlyOnceWith("alternate.json");
    await act(async () => first.root.unmount());
    roots.delete(first.root);

    const reopened = await mount();
    expect(reopened.dialog.textContent).toContain("1/2 images received");
    expect([...reopened.dialog.querySelectorAll("button")].some((button) => button.textContent === "Cancel batch")).toBe(false);
    await click("Recover missing images", reopened.dialog);
    expect(updateBatchStatus).toHaveBeenCalledExactlyOnceWith(request?.requestId, "resume");
    expect(submitBatch).toHaveBeenCalledTimes(1);
    expect(reopened.dialog.textContent).toContain("2/2 images received");
    expect(reopened.dialog.textContent).toContain("1/1 scenes completed");
  } finally {
    for (const root of roots) await act(async () => root.unmount());
    for (const client of clients) client.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});

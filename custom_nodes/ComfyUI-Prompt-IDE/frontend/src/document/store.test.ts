import { expect, test } from "vitest";
import { configureHttp } from "../http";
import { freezeDocument, importRawPrompt } from "./compile";
import { newId, pair } from "./model";
import { createDocumentStore } from "./store";
import type { HostInputs, HostTarget, FrozenPromptDocument } from "./types";

function initial(): FrozenPromptDocument {
  const document = importRawPrompt({ positive: "old", negative: "no", origin: pair(() => ({ kind: "manual" })) },
    { documentId: newId(), title: "作品", newId });
  return freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() });
}
const binding = { workflowId: "workflow", nodeLocatorId: "42" };

test("combines host and document edits and refuses stale undo without moving the cursor", () => {
  let model = "old-model";
  let strength = 0.4;
  const host: HostInputs = {
    readHostInput: ({ inputName }) => inputName === "lora" ? model : strength,
    validateHostInput: (_, value) => { if (value === "") throw new Error("empty"); },
    applyHostInput: ({ inputName }, value) => { if (inputName === "lora") model = value as string; else strength = value as number; },
  };
  const target = (inputName: string): HostTarget => ({ workflowId: binding.workflowId, nodeLocatorId: "5", expectedNodeType: "test", inputName });
  const freeze = initial();
  const store = createDocumentStore(freeze, null, binding, host);
  expect(store.dispatchCombined({ type: "replace-entire-prompt", positive: "new", negative: "no" }, [
    { target: target("lora"), before: "old-model", after: "new-model" },
    { target: target("strength"), before: 0.4, after: 0.7 },
  ]).ok).toBe(true);
  const after = store.session.frozen;
  expect(after).toMatchObject({ positive: "new" });
  expect([model, strength]).toEqual(["new-model", 0.7]);
  expect(store.session.past).toHaveLength(1);
  strength = 0.8;
  expect(store.undo()).toMatchObject({ ok: false, reason: { code: "HOST_INPUT_CHANGED" } });
  expect(store.session.past).toHaveLength(1);
  expect([model, strength]).toEqual(["new-model", 0.8]);
  expect(store.session.frozen).toBe(after);
  strength = 0.7;
  expect(store.undo()).toEqual({ ok: true, changed: true });
  expect(store.session.frozen).toBe(freeze);
  expect([model, strength]).toEqual(["old-model", 0.4]);
  expect(store.redo()).toEqual({ ok: true, changed: true });
  expect(store.session.frozen).toBe(after);
  expect([model, strength]).toEqual(["new-model", 0.7]);
});

test("marks the submitted frame saved and leaves edits made during saving dirty", async () => {
  let finish!: () => void;
  let sent!: FrozenPromptDocument;
  configureHttp(async (_path, init) => {
    sent = JSON.parse(String(init?.body)).freeze;
    return new Promise<Response>((resolve) => {
      finish = () => resolve(Response.json({ ok: true, data: { freeze: sent, revision: newId(), updatedAt: new Date().toISOString() } }));
    });
  });
  const freeze = initial();
  const store = createDocumentStore(freeze, null, binding);
  const other = createDocumentStore(freeze, null, { ...binding, nodeLocatorId: "43" });
  const saving = store.save();
  store.dispatch({ type: "replace-entire-prompt", positive: "during save", negative: "no" });
  finish();
  expect((await saving).ok).toBe(true);
  expect(store.session.saved?.freeze).toBe(freeze);
  expect(sent.positive).toBe("old");
  expect(store.session.frozen.positive).toBe("during save");
  expect(store.session.dirty).toBe(true);
  expect(other.session.frozen).toBe(freeze);
});

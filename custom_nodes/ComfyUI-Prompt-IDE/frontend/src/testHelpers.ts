import { configureLibraryPersistence } from "./document/persistence";
import { freezeDocument, importRawPrompt } from "./document/compile";
import { newId, pair } from "./document/model";
import type { FrozenPromptDocument } from "./document/types";
import { configureHttp } from "./http";
import { libraryClient } from "./library/client";

export function makeTestFreeze(
  positive = "1girl, solo",
  negative = "bad anatomy",
  title = "测试作品",
): FrozenPromptDocument {
  const document = importRawPrompt(
    { positive, negative, origin: pair(() => ({ kind: "manual" as const })) },
    { documentId: newId(), title, newId },
  );
  return freezeDocument(document, { freezeId: newId(), createdAt: "2026-12-01T00:00:00Z" });
}

export function wireTestPersistence(fetchApi?: typeof fetch): void {
  configureLibraryPersistence(libraryClient);
  if (fetchApi) configureHttp(fetchApi);
}

import { compileDocument } from "../document/compile";
import { newBlock, pair } from "../document/model";
import type { Pair, PromptContent } from "../document/types";

export function contentPreview(content: PromptContent): Pair<string> {
  const id = "00000000-0000-4000-8000-000000000000";
  const { positive, negative } = compileDocument({
    kind: "prompt-ide.document", id, title: "", blockSeparator: pair(() => "\n"), references: [],
    blocks: [{ ...newBlock(id), kind: "local", content }],
  });
  return { positive, negative };
}

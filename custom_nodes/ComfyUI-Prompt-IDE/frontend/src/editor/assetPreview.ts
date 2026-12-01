import { compileContent } from "../document/compile";
import type { Pair, PromptContent } from "../document/types";

export function contentPreview(content: PromptContent): Pair<string> {
  return compileContent(content);
}

export type EditorKeyAction = "save" | "undo" | "redo" | "focus-search" | "queue";

export function isCompositionKey(event: KeyboardEvent): boolean {
  return event.isComposing || (event.key === "Enter" && event.keyCode === 229);
}

export function resolveEditorKey(event: KeyboardEvent): EditorKeyAction | null {
  if (isCompositionKey(event) || event.defaultPrevented || event.altKey) return null;
  const apple = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
  if (!(apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return null;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  if (event.shiftKey) return null;
  if (key === "y" && !apple) return "redo";
  if (key === "s") return "save";
  if (key === "k") return "focus-search";
  if (key === "enter") return "queue";
  return null;
}

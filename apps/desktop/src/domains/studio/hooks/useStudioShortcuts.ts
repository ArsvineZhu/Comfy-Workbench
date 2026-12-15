import { useEffect } from "react";

export function useStudioShortcuts(options: {
  readonly isRunning: boolean;
  readonly submitting: boolean;
  readonly onRun: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
}): void {
  const { isRunning, submitting, onRun, onUndo, onRedo } = options;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      if (event.key === "Enter" && !isRunning && !submitting) {
        event.preventDefault();
        onRun();
        return;
      }
      const target = event.target;
      const inTextInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (inTextInput) return;
      if (event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) onRedo();
        else onUndo();
      } else if (event.key.toLowerCase() === "y") {
        event.preventDefault();
        onRedo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isRunning, onRedo, onRun, onUndo, submitting]);
}

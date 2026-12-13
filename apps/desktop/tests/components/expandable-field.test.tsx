// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ExpandableField } from "@/components/ui/expandable-field";

it("focuses the revealed input, keeps it open for its own controls, and collapses when focus leaves", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <>
        <ExpandableField label="Add tag">
          <input aria-label="Tag" />
          <button data-submit type="button">Confirm</button>
        </ExpandableField>
        <button data-outside type="button">Outside</button>
      </>,
    ));
    const input = host.querySelector("input")!;
    expect(input.parentElement?.hidden).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Add tag"]')?.click());
    expect(document.activeElement).toBe(input);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-submit]")?.focus());
    expect(input.parentElement?.hidden).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-outside]")?.focus());
    expect(input.parentElement?.hidden).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ArchivedRunOutput } from "@/api/history";
import { RunOutputGallery } from "./RunOutputGallery";

vi.mock("@/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/SafeImage", () => ({ SafeImage: () => <img alt="" /> }));

it("sends the chosen output, including an intermediate image, to visual analysis", async () => {
  const output: ArchivedRunOutput = {
    filename: "pose.png", subfolder: "", type: "temp", nodeExecutionId: "1", cached: true,
    localSha256: "a".repeat(64), stage: "pose", width: 32, height: 24,
  };
  const send = vi.fn(async () => true);
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<RunOutputGallery outputs={[output]} prompt="" onSendToVision={send} />));
    const button = Array.from(container.querySelectorAll("button")).find((element) => element.textContent?.includes("studio.sendToVision"));
    expect(button).toBeDefined();
    await act(async () => button?.click());
    expect(send).toHaveBeenCalledWith({ sha256: output.localSha256 });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

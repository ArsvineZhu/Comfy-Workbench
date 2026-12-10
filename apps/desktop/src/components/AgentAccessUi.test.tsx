// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@/i18n";
import { AgentAccessPopover } from "./AgentAccessPopover";
import { ShareWithAgentDialog } from "./ShareWithAgentDialog";

const authMocks = vi.hoisted(() => ({
  listTokens: vi.fn(),
  mintToken: vi.fn(),
  revokeToken: vi.fn(),
  revokeAllTokens: vi.fn(),
  listGrants: vi.fn(),
  createGrant: vi.fn(),
  revokeGrant: vi.fn(),
  listProposals: vi.fn(),
  applyProposal: vi.fn(),
  discardProposal: vi.fn(),
  listAudit: vi.fn(),
}));

const jobMocks = vi.hoisted(() => ({
  listJobs: vi.fn(),
  approveJob: vi.fn(),
}));

vi.mock("@/api/http", () => ({
  formatErrorNotice: (err: unknown) => ({ message: String(err) }),
  workbenchApi: {
    auth: authMocks,
    jobs: jobMocks,
  },
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function mount(node: ReactElement) {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = (
    <QueryClientProvider client={client}>
      <I18nProvider locale="en-US">{node}</I18nProvider>
    </QueryClientProvider>
  );
  return {
    container,
    render: async () => {
      await act(async () => {
        root.render(rendered);
      });
      await flush();
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("AgentAccessPopover", () => {
  it("shows pending approval badge and calls approveJob when confirmed", async () => {
    authMocks.listGrants.mockResolvedValue([]);
    authMocks.listProposals.mockResolvedValue([]);
    authMocks.listAudit.mockResolvedValue([]);
    jobMocks.approveJob.mockResolvedValue({ jobId: "job-approve-1", approved: true });

    const mounted = mount(
      <AgentAccessPopover
        online={true}
        jobs={[
          {
            id: "job-approve-1",
            kind: "colabTrain",
            label: "Start LoRA Training",
            status: "awaitingApproval",
            originPrincipalId: "agent-1",
            createdAt: "2026-01-01T00:00:00Z",
            nextLogSeq: 0,
          },
        ]}
        onOpenSettings={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    try {
      await mounted.render();
      const pill = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Agent Access"]')!;
      expect(pill.textContent).toContain("1");

      await act(async () => {
        pill.click();
      });
      await flush();

      const approveBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Approve"]')!;
      expect(approveBtn).not.toBeNull();
      await act(async () => {
        approveBtn.click();
      });
      await flush();

      expect(jobMocks.approveJob).toHaveBeenCalledWith("job-approve-1", true);
    } finally {
      await mounted.unmount();
    }
  });
});

describe("ShareWithAgentDialog", () => {
  it("creates a scoped grant for the selected token", async () => {
    authMocks.listTokens.mockResolvedValue([
      {
        id: "tok-claude",
        name: "Claude Code",
        capabilities: ["metaRead", "sceneRead", "scenePropose"],
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    authMocks.listGrants.mockResolvedValue([]);
    authMocks.createGrant.mockResolvedValue({
      id: "grant-1",
      tokenId: "tok-claude",
      resourceKind: "collection",
      resourceId: "col-1",
      accessLevel: "read",
      mediaPolicy: "metadataOnly",
      createdAt: "2026-01-01T00:00:00Z",
    });

    const mounted = mount(
      <ShareWithAgentDialog
        open={true}
        onOpenChange={vi.fn()}
        resourceKind="collection"
        resourceId="col-1"
        resourceLabel="My Collection"
        onNotify={vi.fn()}
      />,
    );
    try {
      await mounted.render();
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
      const submit = buttons.find((b) => b.textContent?.includes("Grant Access"))!;
      expect(submit).toBeDefined();
      expect(submit.disabled).toBe(false);

      await act(async () => {
        submit.click();
      });
      await flush();

      expect(authMocks.createGrant).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenId: "tok-claude",
          resourceKind: "collection",
          resourceId: "col-1",
          accessLevel: "read",
          mediaPolicy: "metadataOnly",
        }),
      );
    } finally {
      await mounted.unmount();
    }
  });
});

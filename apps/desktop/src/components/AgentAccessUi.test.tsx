// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@/i18n";
import { AgentAccessPopover } from "./AgentAccessPopover";
import { AgentPreferencesPane } from "./AgentPreferencesPane";
import { LoraProposalsBanner } from "./LoraProposalsBanner";
import { ShareWithAgentDialog } from "./ShareWithAgentDialog";

const authMocks = vi.hoisted(() => ({
  listTokens: vi.fn(),
  mintToken: vi.fn(),
  revokeToken: vi.fn(),
  revokeAllTokens: vi.fn(),
  purgeRevokedTokens: vi.fn(),
  listGrants: vi.fn(),
  createGrant: vi.fn(),
  revokeGrant: vi.fn(),
  listProposals: vi.fn(),
  applyProposal: vi.fn(),
  applyProposalsBatch: vi.fn(),
  discardProposal: vi.fn(),
  discardProposalsBatch: vi.fn(),
  listAudit: vi.fn(),
  clearAudit: vi.fn(),
}));

const jobMocks = vi.hoisted(() => ({
  listJobs: vi.fn(),
  approveJob: vi.fn(),
}));

vi.mock("@/api/http", () => ({
  formatErrorNotice: (err: unknown) => ({ message: String(err) }),
  resolveBackendUrl: (path: string) => `http://127.0.0.1:50891${path}`,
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
    authMocks.listTokens.mockResolvedValue([]);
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

describe("LoraProposalsBanner", () => {
  it("lists matching setCaptionOverride proposals and batch-applies them", async () => {
    authMocks.listProposals.mockResolvedValue([
      {
        id: "prop-1",
        tokenId: "tok-1",
        resourceKind: "loraProject",
        resourceId: "FemmeSoule_LoCon",
        summary: "Update item 1",
        patch: {
          op: "setCaptionOverride",
          projectName: "FemmeSoule_LoCon",
          sha256: "a".repeat(64),
          captionOverride: "femmesoule, 1girl",
        },
        status: "pending",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "prop-2",
        tokenId: "tok-1",
        resourceKind: "loraProject",
        resourceId: "FemmeSoule_LoCon",
        summary: "Update item 2",
        patch: {
          op: "setCaptionOverride",
          projectName: "FemmeSoule_LoCon",
          sha256: "b".repeat(64),
          captionOverride: "femmesoule, 1girl, smile",
        },
        status: "pending",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    authMocks.applyProposalsBatch.mockResolvedValue({
      resolvedCount: 2,
      proposalIds: ["prop-1", "prop-2"],
    });

    const onNotify = vi.fn();
    const mounted = mount(
      <LoraProposalsBanner
        projectName="FemmeSoule_LoCon"
        items={[]}
        onNotify={onNotify}
      />,
    );
    try {
      await mounted.render();
      expect(document.body.textContent).toContain("2 pending caption proposals");
      const applyAll = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Apply All (2)"),
      )!;
      expect(applyAll).toBeDefined();
      await act(async () => {
        applyAll.click();
      });
      await flush();

      expect(authMocks.applyProposalsBatch).toHaveBeenCalledWith({
        proposalIds: ["prop-1", "prop-2"],
      });
    } finally {
      await mounted.unmount();
    }
  });
});

describe("ShareWithAgentDialog existing grant update", () => {
  it("switches to Update Access when token already holds a grant on the resource", async () => {
    authMocks.listTokens.mockResolvedValue([
      {
        id: "tok-1",
        name: "Gemini",
        capabilities: ["metaRead", "loraRead"],
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    authMocks.listGrants.mockResolvedValue([
      {
        id: "grant-existing",
        tokenId: "tok-1",
        resourceKind: "loraProject",
        resourceId: "FemmeSoule_LoCon",
        accessLevel: "propose",
        mediaPolicy: "includeNsfw",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);

    const mounted = mount(
      <ShareWithAgentDialog
        open={true}
        onOpenChange={vi.fn()}
        resourceKind="loraProject"
        resourceId="FemmeSoule_LoCon"
        resourceLabel="FemmeSoule_LoCon"
        onNotify={vi.fn()}
      />,
    );
    try {
      await mounted.render();
      expect(document.body.textContent).toContain("LoRA Project");
      expect(document.body.textContent).toContain("already has a grant on this resource");
      const updateBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Update Access"),
      );
      expect(updateBtn).toBeDefined();
    } finally {
      await mounted.unmount();
    }
  });
});

describe("AgentPreferencesPane", () => {
  it("separates active tokens, audit log, and revoked history with progressive disclosure", async () => {
    authMocks.listTokens.mockResolvedValue([
      {
        id: "tok-active",
        name: "Claude Code",
        capabilities: ["metaRead", "loraRead"],
        createdAt: "2026-01-02T00:00:00Z",
      },
      {
        id: "tok-revoked",
        name: "Old Token",
        capabilities: ["metaRead"],
        createdAt: "2026-01-01T00:00:00Z",
        revokedAt: "2026-01-01T01:00:00Z",
      },
    ]);
    authMocks.listAudit.mockResolvedValue([
      {
        id: 1,
        tokenId: "tok-active",
        transport: "cli",
        action: "GET /api/lora/projects",
        resourceKind: "loraProject",
        decision: "allow",
        createdAt: "2026-01-02T00:10:00Z",
      },
    ]);
    authMocks.purgeRevokedTokens.mockResolvedValue({ deleted: 1 });

    const mounted = mount(<AgentPreferencesPane onNotify={vi.fn()} />);
    try {
      await mounted.render();
      // Creation input is hidden behind "New Token" button (progressive disclosure)
      expect(mounted.container.querySelector("input")).toBeNull();
      expect(mounted.container.textContent).toContain("Read Metadata");
      expect(mounted.container.textContent).toContain("Read LoRA Projects");
      expect(mounted.container.textContent).not.toContain("Old Token");

      const auditTab = Array.from(mounted.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Access Audit"),
      )!;
      await act(async () => {
        auditTab.click();
      });
      await flush();
      expect(mounted.container.textContent).toContain("GET /api/lora/projects");
      expect(mounted.container.textContent).toContain("Allowed");

      const historyTab = Array.from(mounted.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("History"),
      )!;
      await act(async () => {
        historyTab.click();
      });
      await flush();
      expect(mounted.container.textContent).toContain("Old Token");

      const purgeBtn = Array.from(mounted.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Clear History"),
      )!;
      await act(async () => {
        purgeBtn.click();
      });
      await flush();

      const confirmPurge = Array.from(document.body.querySelectorAll("button")).find((b) =>
        b.textContent?.trim() === "Confirm",
      )!;
      await act(async () => {
        confirmPurge.click();
      });
      await flush();
      expect(authMocks.purgeRevokedTokens).toHaveBeenCalledTimes(1);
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

describe("LoraProposalsBanner", () => {
  it("lists matching setCaptionOverride proposals and batch-applies them", async () => {
    authMocks.listProposals.mockResolvedValue([
      {
        id: "prop-1",
        tokenId: "tok-1",
        resourceKind: "loraProject",
        resourceId: "FemmeSoule_LoCon",
        summary: "Update item 1",
        patch: {
          op: "setCaptionOverride",
          projectName: "FemmeSoule_LoCon",
          sha256: "a".repeat(64),
          captionOverride: "femmesoule, 1girl",
        },
        status: "pending",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "prop-2",
        tokenId: "tok-1",
        resourceKind: "loraProject",
        resourceId: "FemmeSoule_LoCon",
        summary: "Update item 2",
        patch: {
          op: "setCaptionOverride",
          projectName: "FemmeSoule_LoCon",
          sha256: "b".repeat(64),
          captionOverride: "femmesoule, 1girl, smile",
        },
        status: "pending",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    authMocks.applyProposalsBatch.mockResolvedValue({
      resolvedCount: 2,
      proposalIds: ["prop-1", "prop-2"],
    });

    const onNotify = vi.fn();
    const mounted = mount(
      <LoraProposalsBanner
        projectName="FemmeSoule_LoCon"
        items={[]}
        onNotify={onNotify}
      />,
    );
    try {
      await mounted.render();
      expect(document.body.textContent).toContain("2 pending caption proposals");
      const applyAll = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Apply All (2)"),
      )!;
      expect(applyAll).toBeDefined();
      await act(async () => {
        applyAll.click();
      });
      await flush();

      expect(authMocks.applyProposalsBatch).toHaveBeenCalledWith({
        proposalIds: ["prop-1", "prop-2"],
      });
    } finally {
      await mounted.unmount();
    }
  });
});

describe("ShareWithAgentDialog existing grant update", () => {
  it("switches to Update Access when token already holds a grant on the resource", async () => {
    authMocks.listTokens.mockResolvedValue([
      {
        id: "tok-1",
        name: "Gemini",
        capabilities: ["metaRead", "loraRead"],
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    authMocks.listGrants.mockResolvedValue([
      {
        id: "grant-existing",
        tokenId: "tok-1",
        resourceKind: "loraProject",
        resourceId: "FemmeSoule_LoCon",
        accessLevel: "propose",
        mediaPolicy: "includeNsfw",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);

    const mounted = mount(
      <ShareWithAgentDialog
        open={true}
        onOpenChange={vi.fn()}
        resourceKind="loraProject"
        resourceId="FemmeSoule_LoCon"
        resourceLabel="FemmeSoule_LoCon"
        onNotify={vi.fn()}
      />,
    );
    try {
      await mounted.render();
      expect(document.body.textContent).toContain("LoRA Project");
      expect(document.body.textContent).toContain("already has a grant on this resource");
      const updateBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Update Access"),
      );
      expect(updateBtn).toBeDefined();
    } finally {
      await mounted.unmount();
    }
  });
});

describe("AgentPreferencesPane", () => {
  it("separates active tokens, audit log, and revoked history with progressive disclosure", async () => {
    authMocks.listTokens.mockResolvedValue([
      {
        id: "tok-active",
        name: "Claude Code",
        capabilities: ["metaRead", "loraRead"],
        createdAt: "2026-01-02T00:00:00Z",
      },
      {
        id: "tok-revoked",
        name: "Old Token",
        capabilities: ["metaRead"],
        createdAt: "2026-01-01T00:00:00Z",
        revokedAt: "2026-01-01T01:00:00Z",
      },
    ]);
    authMocks.listAudit.mockResolvedValue([
      {
        id: 1,
        tokenId: "tok-active",
        transport: "cli",
        action: "GET /api/lora/projects",
        resourceKind: "loraProject",
        decision: "allow",
        createdAt: "2026-01-02T00:10:00Z",
      },
    ]);
    authMocks.purgeRevokedTokens.mockResolvedValue({ deleted: 1 });

    const mounted = mount(<AgentPreferencesPane onNotify={vi.fn()} />);
    try {
      await mounted.render();
      // Creation input is hidden behind "New Token" button (progressive disclosure)
      expect(mounted.container.querySelector("input")).toBeNull();
      expect(mounted.container.textContent).toContain("Read Metadata");
      expect(mounted.container.textContent).toContain("Read LoRA Projects");
      expect(mounted.container.textContent).not.toContain("Old Token");

      const auditTab = Array.from(mounted.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Access Audit"),
      )!;
      await act(async () => {
        auditTab.click();
      });
      await flush();
      expect(mounted.container.textContent).toContain("GET /api/lora/projects");
      expect(mounted.container.textContent).toContain("Allowed");

      const historyTab = Array.from(mounted.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("History"),
      )!;
      await act(async () => {
        historyTab.click();
      });
      await flush();
      expect(mounted.container.textContent).toContain("Old Token");

      const purgeBtn = Array.from(mounted.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Clear History"),
      )!;
      await act(async () => {
        purgeBtn.click();
      });
      await flush();

      const confirmPurge = Array.from(document.body.querySelectorAll("button")).find((b) =>
        b.textContent?.trim() === "Confirm",
      )!;
      await act(async () => {
        confirmPurge.click();
      });
      await flush();
      expect(authMocks.purgeRevokedTokens).toHaveBeenCalledTimes(1);
    } finally {
      await mounted.unmount();
    }
  });
});

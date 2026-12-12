import type {
  AccessLevel,
  AgentAuditDecision,
  AgentCapability,
  MediaPolicy,
  ResourceKind,
} from "@comfy-workbench/protocol";
import type { MessageKey, Translate } from "@/i18n";

const CAPABILITY_LABEL_KEYS: Record<AgentCapability, MessageKey> = {
  metaRead: "agent.cap.metaRead.label",
  sceneRead: "agent.cap.sceneRead.label",
  scenePropose: "agent.cap.scenePropose.label",
  sceneWrite: "agent.cap.sceneWrite.label",
  runRead: "agent.cap.runRead.label",
  runSubmit: "agent.cap.runSubmit.label",
  assetRead: "agent.cap.assetRead.label",
  loraRead: "agent.cap.loraRead.label",
  loraWrite: "agent.cap.loraWrite.label",
  computeRead: "agent.cap.computeRead.label",
  computeControl: "agent.cap.computeControl.label",
};

const CAPABILITY_DESC_KEYS: Record<AgentCapability, MessageKey> = {
  metaRead: "agent.cap.metaRead.desc",
  sceneRead: "agent.cap.sceneRead.desc",
  scenePropose: "agent.cap.scenePropose.desc",
  sceneWrite: "agent.cap.sceneWrite.desc",
  runRead: "agent.cap.runRead.desc",
  runSubmit: "agent.cap.runSubmit.desc",
  assetRead: "agent.cap.assetRead.desc",
  loraRead: "agent.cap.loraRead.desc",
  loraWrite: "agent.cap.loraWrite.desc",
  computeRead: "agent.cap.computeRead.desc",
  computeControl: "agent.cap.computeControl.desc",
};

const RESOURCE_KIND_KEYS: Record<ResourceKind, MessageKey> = {
  collection: "agent.resource.collection",
  scene: "agent.resource.scene",
  run: "agent.resource.run",
  asset: "agent.resource.asset",
  loraProject: "agent.resource.loraProject",
};

const ACCESS_LEVEL_KEYS: Record<AccessLevel, MessageKey> = {
  read: "agent.access.read",
  propose: "agent.access.propose",
  run: "agent.access.run",
};

const MEDIA_POLICY_KEYS: Record<MediaPolicy, MessageKey> = {
  metadataOnly: "agent.media.metadataOnly",
  safeImagesOnly: "agent.media.safeImagesOnly",
  includeNsfw: "agent.media.includeNsfw",
};

const AUDIT_DECISION_KEYS: Record<AgentAuditDecision, MessageKey> = {
  allow: "agent.decision.allow",
  redacted: "agent.decision.redacted",
  deny: "agent.decision.deny",
};

export interface CapabilityGroupSpec {
  id: string;
  labelKey: MessageKey;
  capabilities: readonly AgentCapability[];
}

export const AGENT_CAPABILITY_GROUPS: readonly CapabilityGroupSpec[] = [
  { id: "base", labelKey: "agent.capGroup.base", capabilities: ["metaRead"] },
  {
    id: "studio",
    labelKey: "agent.capGroup.studio",
    capabilities: ["sceneRead", "scenePropose", "sceneWrite"],
  },
  {
    id: "media",
    labelKey: "agent.capGroup.media",
    capabilities: ["assetRead", "runRead", "runSubmit"],
  },
  {
    id: "loraCompute",
    labelKey: "agent.capGroup.loraCompute",
    capabilities: ["loraRead", "loraWrite", "computeRead", "computeControl"],
  },
];

export type AgentRolePresetId = "reviewer" | "collaborator" | "operator";

export interface AgentRolePreset {
  id: AgentRolePresetId;
  labelKey: MessageKey;
  descKey: MessageKey;
  capabilities: readonly AgentCapability[];
}

export const AGENT_ROLE_PRESETS: readonly AgentRolePreset[] = [
  {
    id: "reviewer",
    labelKey: "agent.preset.reviewer.label",
    descKey: "agent.preset.reviewer.desc",
    capabilities: ["metaRead", "sceneRead", "runRead", "loraRead", "computeRead"],
  },
  {
    id: "collaborator",
    labelKey: "agent.preset.collaborator.label",
    descKey: "agent.preset.collaborator.desc",
    capabilities: [
      "metaRead",
      "sceneRead",
      "scenePropose",
      "assetRead",
      "runRead",
      "loraRead",
      "loraWrite",
    ],
  },
  {
    id: "operator",
    labelKey: "agent.preset.operator.label",
    descKey: "agent.preset.operator.desc",
    capabilities: [
      "metaRead",
      "sceneRead",
      "scenePropose",
      "assetRead",
      "runRead",
      "runSubmit",
      "loraRead",
      "loraWrite",
      "computeRead",
      "computeControl",
    ],
  },
];

export function capabilityLabel(t: Translate, cap: AgentCapability): string {
  return t(CAPABILITY_LABEL_KEYS[cap]);
}

export function capabilityDesc(t: Translate, cap: AgentCapability): string {
  return t(CAPABILITY_DESC_KEYS[cap]);
}

export function resourceKindLabel(t: Translate, kind: ResourceKind): string {
  return t(RESOURCE_KIND_KEYS[kind]);
}

export function accessLevelLabel(t: Translate, level: AccessLevel): string {
  return t(ACCESS_LEVEL_KEYS[level]);
}

export function mediaPolicyLabel(t: Translate, policy: MediaPolicy): string {
  return t(MEDIA_POLICY_KEYS[policy]);
}

export function auditDecisionLabel(t: Translate, decision: AgentAuditDecision): string {
  return t(AUDIT_DECISION_KEYS[decision]);
}

export function transportLabel(t: Translate, raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "mcp") return t("agent.transport.mcp");
  if (lower === "cli") return t("agent.transport.cli");
  if (lower === "http") return t("agent.transport.http");
  return raw;
}

export function formatShortTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

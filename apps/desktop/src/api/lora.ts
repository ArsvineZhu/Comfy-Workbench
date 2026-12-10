export type { CreateLoraProjectInput } from "@comfy-workbench/client";
export type {
  ColabReadinessReport,
  ColorCalibrationItem,
  ColorCalibrationProfile,
  ColorCalibrationRegime,
  ColorCalibrationWorkspace,
  DatasetAuditReport,
  LoraBaseModelEntry,
  LoraConfigPatch,
  LoraPreset,
  LoraProjectConfig,
  LoraProjectDetail,
  LoraProjectItemDto,
  LoraProjectSummary,
  PredictionType,
  QuickTagGroup,
  TrainingPlanConfig,
} from "@comfy-workbench/protocol";
import type { LoraProjectItemDto } from "@comfy-workbench/protocol";

export function loraItemLabel(item: Pick<LoraProjectItemDto, "groupFolder" | "sha256">): string {
  const shortSha = item.sha256.slice(0, 12);
  return item.groupFolder && item.groupFolder !== "_root" ? `${item.groupFolder}/${shortSha}` : shortSha;
}

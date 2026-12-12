export type {
  ComputeStatusSummary,
  InstanceDescriptor,
  InstanceHardware,
  LocalConfigSummary,
  StageCatalog,
  StageModelOption,
  StageProfileOption,
} from "@comfy-workbench/protocol";
import type { InstanceDescriptor } from "@comfy-workbench/protocol";

export interface StudioInstancesResponse {
  active?: InstanceDescriptor;
  instances: InstanceDescriptor[];
}

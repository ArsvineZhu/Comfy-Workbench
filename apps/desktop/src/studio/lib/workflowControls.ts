import type { ControlValue } from "@/api/history";
import type { WorkflowControlField } from "@/studio/contracts/workflow";

export const BATCH_SIZES = [1, 2, 4] as const;

export function isValidBatchSize(value: unknown): value is (typeof BATCH_SIZES)[number] {
  return typeof value === "number" && (BATCH_SIZES as readonly number[]).includes(value);
}

export function findWorkflowControl(
  controls: readonly WorkflowControlField[],
  bindingOrInput: string,
): WorkflowControlField | undefined {
  return (
    controls.find((c) => c.bindingKey === bindingOrInput) ??
    controls.find((c) => c.group === "sampling" && c.inputName === bindingOrInput) ??
    controls.find((c) => c.inputName === bindingOrInput)
  );
}

export function findCheckpointControl(controls: readonly WorkflowControlField[]): WorkflowControlField | undefined {
  return (
    controls.find((c) => c.bindingKey === "checkpoint") ??
    controls.find((c) => c.inputName === "ckpt_name")
  );
}

export function findCharacterLoraControl(controls: readonly WorkflowControlField[]): WorkflowControlField | undefined {
  return (
    controls.find((c) => c.bindingKey === "characterLora" || c.inputName === "character_lora") ??
    controls.find((c) => !c.bindingKey && c.group !== "postprocess" && c.inputName === "lora_name")
  );
}

export function findStyleLoraControl(controls: readonly WorkflowControlField[]): WorkflowControlField | undefined {
  return controls.find((c) => c.bindingKey === "styleLora" || c.inputName === "style_lora");
}

export function findCharacterStrengthControl(
  controls: readonly WorkflowControlField[],
): WorkflowControlField | undefined {
  return controls.find((c) => c.bindingKey === "characterStrength");
}

export function findStyleStrengthControl(controls: readonly WorkflowControlField[]): WorkflowControlField | undefined {
  return controls.find((c) => c.bindingKey === "styleStrength");
}

export function isControlDisabled(
  control: WorkflowControlField,
  controls: readonly WorkflowControlField[],
  values: Record<string, ControlValue>,
): boolean {
  if (!control.enabledBy) {
    return false;
  }
  const raw = values[control.enabledBy];
  if (raw !== undefined) {
    return raw === false;
  }
  const parent = controls.find((c) => c.key === control.enabledBy);
  return parent ? parent.value === false : false;
}

import { describe, expect, it } from "vitest";
import type { DetailedControlField as WorkflowControlField } from "@comfy-workbench/protocol";
import {
  findCharacterLoraControl,
  findCharacterStrengthControl,
  findCheckpointControl,
  findStyleLoraControl,
  findStyleStrengthControl,
  findWorkflowControl,
  isControlDisabled,
} from "@/studio/lib/workflowControls";

const SAMPLE_CONTROLS: WorkflowControlField[] = [
  {
    key: "116:lora_name",
    nodeId: "116",
    inputName: "lora_name",
    label: "Postprocess Detail LoRA",
    labelEn: "Postprocess Detail LoRA",
    group: "postprocess",
    scope: "scene",
    kind: "combo",
    defaultValue: "flat.safetensors",
    value: "flat.safetensors",
    advanced: true,
    options: ["flat.safetensors"],
  },
  {
    key: "116:seed",
    nodeId: "116",
    inputName: "seed",
    label: "Face Detailer Seed",
    labelEn: "Face Detailer Seed",
    group: "postprocess",
    scope: "scene",
    kind: "int",
    defaultValue: 42,
    value: 42,
    advanced: true,
  },
  {
    key: "n1.ckpt_name",
    nodeId: "n1",
    inputName: "ckpt_name",
    label: "Checkpoint",
    labelEn: "Checkpoint",
    group: "models",
    scope: "collection",
    kind: "combo",
    defaultValue: "base.safetensors",
    value: "base.safetensors",
    advanced: false,
    bindingKey: "checkpoint",
    options: ["base.safetensors"],
  },
  {
    key: "n2.lora_name",
    nodeId: "n2",
    inputName: "lora_name",
    label: "Character LoRA",
    labelEn: "Character LoRA",
    group: "models",
    scope: "collection",
    kind: "combo",
    defaultValue: "alice.safetensors",
    value: "alice.safetensors",
    advanced: false,
    options: ["alice.safetensors"],
  },
  {
    key: "n2.style_lora",
    nodeId: "n2",
    inputName: "style_lora",
    label: "Style LoRA",
    labelEn: "Style LoRA",
    group: "models",
    scope: "collection",
    kind: "combo",
    defaultValue: "None",
    value: "None",
    advanced: false,
    bindingKey: "styleLora",
    options: ["None", "painterly.safetensors"],
  },
  {
    key: "n2.char_str",
    nodeId: "n2",
    inputName: "strength_model",
    label: "Character LoRA Strength",
    labelEn: "Character LoRA Strength",
    group: "models",
    scope: "collection",
    kind: "float",
    defaultValue: 1,
    value: 1,
    advanced: false,
    bindingKey: "characterStrength",
  },
  {
    key: "n2.style_str",
    nodeId: "n2",
    inputName: "strength_model",
    label: "Style LoRA Strength",
    labelEn: "Style LoRA Strength",
    group: "models",
    scope: "collection",
    kind: "float",
    defaultValue: 0.75,
    value: 0.75,
    advanced: false,
    bindingKey: "styleStrength",
  },
  {
    key: "n5.seed",
    nodeId: "n5",
    inputName: "seed",
    label: "Main Seed",
    labelEn: "Main Seed",
    group: "sampling",
    scope: "scene",
    kind: "int",
    defaultValue: 12345,
    value: 12345,
    advanced: false,
  },
  {
    key: "n3.enabled",
    nodeId: "n3",
    inputName: "enabled",
    label: "Enable Ref",
    labelEn: "Enable Ref",
    group: "references",
    scope: "scene",
    kind: "boolean",
    defaultValue: false,
    value: false,
    advanced: false,
  },
  {
    key: "n4.image",
    nodeId: "n4",
    inputName: "image",
    label: "Ref Image",
    labelEn: "Ref Image",
    group: "references",
    scope: "scene",
    kind: "image",
    defaultValue: "",
    value: "",
    advanced: false,
    enabledBy: "n3.enabled",
  },
];

describe("workflowControls helpers", () => {
  it("resolves checkpoint, character/style lora and ignores postprocess lora_name", () => {
    expect(findCheckpointControl(SAMPLE_CONTROLS)?.key).toBe("n1.ckpt_name");
    expect(findCharacterLoraControl(SAMPLE_CONTROLS)?.key).toBe("n2.lora_name");
    expect(findStyleLoraControl(SAMPLE_CONTROLS)?.key).toBe("n2.style_lora");
    expect(findCharacterStrengthControl(SAMPLE_CONTROLS)?.key).toBe("n2.char_str");
    expect(findStyleStrengthControl(SAMPLE_CONTROLS)?.key).toBe("n2.style_str");
    expect(findWorkflowControl(SAMPLE_CONTROLS, "checkpoint")?.key).toBe("n1.ckpt_name");
  });

  it("prefers sampling group seed over postprocess seed in findWorkflowControl", () => {
    expect(findWorkflowControl(SAMPLE_CONTROLS, "seed")?.key).toBe("n5.seed");
  });

  it("does not treat a wash LoRA as the character LoRA", () => {
    const washControl = { ...SAMPLE_CONTROLS[0]!, group: "models", bindingKey: "washLora" };
    expect(findCharacterLoraControl([washControl])).toBeUndefined();
    expect(findCharacterLoraControl([washControl, ...SAMPLE_CONTROLS.slice(1)])?.key).toBe("n2.lora_name");
  });

  it("evaluates isControlDisabled via explicit enabledBy linkage", () => {
    const imgCtrl = SAMPLE_CONTROLS.find((c) => c.key === "n4.image")!;
    const ckptCtrl = SAMPLE_CONTROLS.find((c) => c.key === "n1.ckpt_name")!;

    expect(isControlDisabled(ckptCtrl, SAMPLE_CONTROLS, {})).toBe(false);
    expect(isControlDisabled(imgCtrl, SAMPLE_CONTROLS, {})).toBe(true);
    expect(isControlDisabled(imgCtrl, SAMPLE_CONTROLS, { "n3.enabled": true })).toBe(false);
    expect(isControlDisabled(imgCtrl, SAMPLE_CONTROLS, { "n3.enabled": false })).toBe(true);
  });
});

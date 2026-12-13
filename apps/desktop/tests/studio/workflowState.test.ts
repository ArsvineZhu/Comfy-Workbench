import { describe, expect, it } from "vitest";
import type { DetailedControlField as WorkflowControlField } from "@comfy-workbench/protocol";
import type { PromptBasePreset, PromptCollection } from "@/studio/contracts/document";
import { compileCollectionScene } from "@/studio/document/compile";
import { createCollection, createPreset, createScene, createToken } from "@/studio/document/model";
import {
  applyWorkflowPatchToCollection,
  buildRestoredRunScene,
  buildSwappedCharacterCollection,
  promoteControlToCollection,
  resetControlOverride,
  resolveEffectiveWorkflowValues,
} from "@/studio/lib/workflowState";

const CONTROLS: WorkflowControlField[] = [
  {
    key: "1:ckpt_name",
    nodeId: "1",
    inputName: "ckpt_name",
    label: "底模",
    labelEn: "Checkpoint",
    group: "models",
    scope: "collection",
    kind: "combo",
    defaultValue: "base_v1.safetensors",
    value: "base_v1.safetensors",
    advanced: false,
    bindingKey: "checkpoint",
    options: ["base_v1.safetensors", "base_v2.safetensors"],
  },
  {
    key: "2:character_lora",
    nodeId: "2",
    inputName: "character_lora",
    label: "角色 LoRA",
    labelEn: "Character LoRA",
    group: "models",
    scope: "collection",
    kind: "combo",
    defaultValue: "None",
    value: "None",
    advanced: false,
    bindingKey: "characterLora",
    options: ["None", "alice.safetensors", "bob.safetensors"],
  },
  {
    key: "2:character_strength",
    nodeId: "2",
    inputName: "strength_model",
    label: "角色权重",
    labelEn: "Character Strength",
    group: "models",
    scope: "collection",
    kind: "float",
    defaultValue: 1,
    value: 1,
    advanced: false,
    bindingKey: "characterStrength",
  },
  {
    key: "116:seed",
    nodeId: "116",
    inputName: "seed",
    label: "精修 Seed",
    labelEn: "Detailer Seed",
    group: "postprocess",
    scope: "scene",
    kind: "int",
    defaultValue: 99,
    value: 99,
    advanced: true,
  },
  {
    key: "5:seed",
    nodeId: "5",
    inputName: "seed",
    label: "主采样 Seed",
    labelEn: "Main Seed",
    group: "sampling",
    scope: "scene",
    kind: "int",
    defaultValue: 1000,
    value: 1000,
    advanced: false,
  },
  {
    key: "5:steps",
    nodeId: "5",
    inputName: "steps",
    label: "步数",
    labelEn: "Steps",
    group: "sampling",
    scope: "scene",
    kind: "int",
    defaultValue: 24,
    value: 24,
    advanced: false,
  },
  {
    key: "8:enable_pose",
    nodeId: "8",
    inputName: "enabled",
    label: "启用姿态图",
    labelEn: "Enable Pose",
    group: "references",
    scope: "scene",
    kind: "boolean",
    defaultValue: true,
    value: true,
    advanced: false,
  },
  {
    key: "10:pose_image",
    nodeId: "10",
    inputName: "image",
    label: "姿态参考图",
    labelEn: "Pose Image",
    group: "references",
    scope: "scene",
    kind: "image",
    defaultValue: "default_pose.png",
    value: "default_pose.png",
    advanced: false,
    enabledBy: "8:enable_pose",
  },
];

function makeTwoSceneCollection(): PromptCollection {
  const col = createCollection({ title: "Alice 系列", workflowName: "main.json", sceneTitle: "海边" });
  const scene2 = createScene("咖啡厅");
  col.scenes = [col.scenes[0]!, scene2];
  return col;
}

describe("workflowState 3-layer resolution and mutations", () => {
  it("resolves default <- collection <- scene, preserves '', 0, false, and isolates scenes", () => {
    let col = makeTwoSceneCollection();
    const [s1, s2] = col.scenes;

    col = applyWorkflowPatchToCollection(col, s1!.id, CONTROLS, { "5:steps": 30 }, { targetScope: "collection" });
    col = applyWorkflowPatchToCollection(
      col,
      s1!.id,
      CONTROLS,
      { "10:pose_image": "beach_pose.png", "5:steps": 0, "8:enable_pose": false },
      { targetScope: "scene", inputAssetPatch: { "10:pose_image": "sha_beach" } },
    );
    col = applyWorkflowPatchToCollection(
      col,
      s2!.id,
      CONTROLS,
      { "10:pose_image": "" },
      { targetScope: "scene", inputAssetPatch: { "10:pose_image": null } },
    );

    const eff1 = resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[0]);
    const eff2 = resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[1]);

    expect(eff1.values["10:pose_image"]).toBe("beach_pose.png");
    expect(eff1.inputAssets["10:pose_image"]).toBe("sha_beach");
    expect(eff1.values["5:steps"]).toBe(0);
    expect(eff1.values["8:enable_pose"]).toBe(false);
    expect(eff1.provenanceByKey["5:steps"]).toBe("scene");

    expect(eff2.values["10:pose_image"]).toBe("");
    expect(eff2.inputAssets["10:pose_image"]).toBeUndefined();
    expect(eff2.values["5:steps"]).toBe(30);
    expect(eff2.provenanceByKey["5:steps"]).toBe("collection");
    expect(eff2.values["8:enable_pose"]).toBe(true);
    expect(eff2.provenanceByKey["8:enable_pose"]).toBe("default");
  });

  it("propagates collection characterLora updates to all un-overridden scenes and syncs modelBinding", () => {
    let col = makeTwoSceneCollection();
    const s1 = col.scenes[0]!;
    const s2 = col.scenes[1]!;

    col = applyWorkflowPatchToCollection(col, s1.id, CONTROLS, { "2:character_lora": "alice.safetensors" });
    expect(col.modelBinding.characterLora).toEqual({ name: "alice.safetensors", strength: 1 });
    expect(resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[0]).values["2:character_lora"]).toBe(
      "alice.safetensors",
    );
    expect(resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[1]).values["2:character_lora"]).toBe(
      "alice.safetensors",
    );

    col = applyWorkflowPatchToCollection(col, s2.id, CONTROLS, { "2:character_lora": "bob.safetensors" });
    expect(col.modelBinding.characterLora?.name).toBe("bob.safetensors");
    expect(resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[0]).values["2:character_lora"]).toBe(
      "bob.safetensors",
    );
    expect(resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[1]).values["2:character_lora"]).toBe(
      "bob.safetensors",
    );
  });

  it("updates collection defaults from settings without clearing the active scene override", () => {
    let collection = makeTwoSceneCollection();
    const selectedScene = collection.scenes[0]!;
    collection = applyWorkflowPatchToCollection(collection, selectedScene.id, CONTROLS, { "5:steps": 12 });
    collection = applyWorkflowPatchToCollection(collection, null, CONTROLS, { "5:steps": 30 }, {
      targetScope: "collection",
      preserveSceneOverrides: true,
    });
    expect(resolveEffectiveWorkflowValues(CONTROLS, collection, collection.scenes[0]).values["5:steps"]).toBe(12);
    expect(resolveEffectiveWorkflowValues(CONTROLS, collection, collection.scenes[1]).values["5:steps"]).toBe(30);
  });

  it("supports resetControlOverride and promoteControlToCollection while refusing to promote images", () => {
    let col = makeTwoSceneCollection();
    const s1 = col.scenes[0]!;

    col = applyWorkflowPatchToCollection(
      col,
      s1.id,
      CONTROLS,
      { "5:steps": 36, "10:pose_image": "custom.png" },
      { targetScope: "scene", inputAssetPatch: { "10:pose_image": "sha_custom" } },
    );

    col = promoteControlToCollection(col, s1.id, CONTROLS, "5:steps");
    expect(col.workflowParams?.["5:steps"]).toBe(36);
    expect(col.scenes[0]!.workflow?.overrides["5:steps"]).toBeUndefined();
    expect(resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[1]).values["5:steps"]).toBe(36);

    col = promoteControlToCollection(col, s1.id, CONTROLS, "10:pose_image");
    expect(col.workflowParams?.["10:pose_image"]).toBeUndefined();

    col = resetControlOverride(col, s1.id, CONTROLS, "10:pose_image", "scene");
    expect(col.scenes[0]!.workflow?.overrides["10:pose_image"]).toBeUndefined();
    expect(col.scenes[0]!.workflow?.inputAssets?.["10:pose_image"]).toBeUndefined();
    expect(resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[0]).values["10:pose_image"]).toBe(
      "default_pose.png",
    );

    col = resetControlOverride(col, s1.id, CONTROLS, "5:steps", "collection");
    expect(col.workflowParams?.["5:steps"]).toBeUndefined();
    expect(resolveEffectiveWorkflowValues(CONTROLS, col, col.scenes[1]).values["5:steps"]).toBe(24);
  });

  it("swaps character cleanly while preserving all scene workflows and pruning only stale suppressions", () => {
    let col = makeTwoSceneCollection();
    const oldTrigger = createToken("alice_trig");
    const oldChar = createToken("blonde hair");
    const keptStyle = createToken("anime style");
    const keptWardrobe = createToken("white dress");
    const presetTokenId = "preset-token-keep";

    col.shared.triggers = [oldTrigger];
    col.shared.character = [oldChar];
    col.shared.style = [keptStyle];
    col.shared.wardrobe = [keptWardrobe];
    col.scenes[0]!.override.suppressedTokenIds = [oldTrigger.id, oldChar.id, keptStyle.id, presetTokenId];

    col = applyWorkflowPatchToCollection(
      col,
      col.scenes[0]!.id,
      CONTROLS,
      { "2:character_lora": "alice.safetensors" },
      { targetScope: "collection" },
    );
    col = applyWorkflowPatchToCollection(
      col,
      col.scenes[0]!.id,
      CONTROLS,
      { "10:pose_image": "pose1.png", "5:steps": 32, "2:character_lora": "stale_scene_override.safetensors" },
      { targetScope: "scene", inputAssetPatch: { "10:pose_image": "sha_pose1" } },
    );

    const swapped = buildSwappedCharacterCollection(col, CONTROLS, {
      title: "Bob 系列",
      characterLora: "bob.safetensors",
      characterStrength: 0.85,
      triggersRaw: "bob_trig",
      characterRaw: "black hair, blue eyes",
      wardrobeMode: "keep",
    });

    expect(swapped.id).not.toBe(col.id);
    expect(swapped.title).toBe("Bob 系列");
    expect(swapped.modelBinding.characterLora).toEqual({ name: "bob.safetensors", strength: 0.85 });
    expect(swapped.workflowParams?.["2:character_lora"]).toBe("bob.safetensors");
    expect(swapped.workflowParams?.["2:character_strength"]).toBe(0.85);
    expect(swapped.shared.triggers.map((t) => t.raw)).toEqual(["bob_trig"]);
    expect(swapped.shared.character.map((t) => t.raw)).toEqual(["black hair", "blue eyes"]);
    expect(swapped.shared.wardrobe.map((t) => t.raw)).toEqual(["white dress"]);

    const swappedS1 = swapped.scenes[0]!;
    expect(swappedS1.id).not.toBe(col.scenes[0]!.id);
    expect(swapped.activeSceneId).toBe(swappedS1.id);
    expect(swappedS1.workflow?.overrides["10:pose_image"]).toBe("pose1.png");
    expect(swappedS1.workflow?.overrides["5:steps"]).toBe(32);
    expect(swappedS1.workflow?.overrides["2:character_lora"]).toBeUndefined();
    expect(swappedS1.workflow?.inputAssets).toEqual({ "10:pose_image": "sha_pose1" });
    expect(swappedS1.override.suppressedTokenIds).toEqual([keptStyle.id, presetTokenId]);
  });

  it("builds a 100% reproducible run scene suppressing all preset and shared tokens", () => {
    const preset: PromptBasePreset = createPreset({
      title: "基底画风",
      styleTokens: [createToken("masterpiece"), createToken("best quality")],
      negativeTokens: [createToken("worst quality")],
    });
    const col = makeTwoSceneCollection();
    col.basePresetId = preset.id;
    col.shared.triggers = [createToken("alice_trig")];
    col.shared.style = [createToken("watercolor")];
    col.shared.character = [createToken("long hair")];
    col.shared.wardrobe = [createToken("school uniform")];
    col.shared.negative = [createToken("bad hands")];

    const restored = buildRestoredRunScene(col, preset, CONTROLS, {
      title: "历史海边图",
      positive: "1girl, (sunset:1.2), BREAK, beach",
      negative: "lowres, blurry",
      workflowName: "alt.json",
      overrides: { "5:steps": 28, "10:pose_image": "ref_pose.png" },
      inputAssets: { "10:pose_image": "sha_ref_pose" },
      seedUsed: 777888,
      batchSize: 8,
    });

    const compiled = compileCollectionScene(col, preset, restored);
    expect(compiled.positive).toBe("1girl, (sunset:1.2) BREAK beach");
    expect(compiled.negative).toBe("lowres, blurry");

    expect(restored.workflow?.workflowName).toBe("alt.json");
    expect(restored.workflow?.randomSeed).toBe(false);
    expect(restored.workflow?.batchSize).toBe(8);
    expect(restored.workflow?.overrides["5:seed"]).toBe(777888);
    expect(restored.workflow?.overrides["116:seed"]).toBeUndefined();
    expect(restored.workflow?.overrides["5:steps"]).toBe(28);
    expect(restored.workflow?.inputAssets).toEqual({ "10:pose_image": "sha_ref_pose" });
  });
});

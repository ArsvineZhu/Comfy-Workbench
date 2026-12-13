import { describe, expect, it } from "vitest";
import type { LintRulesDocument } from "@comfy-workbench/protocol";
import type { PromptCollection } from "@/studio/contracts/document";
import { compileCollectionScene } from "@/studio/document/compile";
import { createHistory, pushHistory, redoHistory, undoHistory } from "@/studio/document/history";
import { lintCompiledPrompt } from "@/studio/document/lint";
import { createCollection, createPreset, createSection, createToken, moveSceneToken } from "@/studio/document/model";
import { applyWeightToRaw, normalizeTokenKey, parseWeightFromRaw, splitRawPrompt } from "@/studio/document/raw";

describe("prompt raw syntax and weights", () => {
  it("splits comma prompts while respecting brackets and weights", () => {
    const parts = splitRawPrompt("1girl, (long hair:1.2), <lora:style_v1:0.8>, BREAK, indoors");
    expect(parts).toEqual(["1girl", "(long hair:1.2)", "<lora:style_v1:0.8>", "BREAK", "indoors"]);
  });

  it("applies, updates, and strips CLIP weights accurately", () => {
    expect(applyWeightToRaw("1girl", 1.2)).toBe("(1girl:1.2)");
    expect(parseWeightFromRaw("(1girl:1.2)")).toEqual({ text: "1girl", weight: 1.2 });
    expect(applyWeightToRaw("(1girl:1.2)", 1.0)).toBe("1girl");
    expect(normalizeTokenKey("(Long Hair:1.15)")).toBe("long_hair");
  });
});

describe("3-layer prompt inheritance, compilation, and strict keys", () => {
  it("creates strict v2 collections and resolves preset -> shared -> scene inheritance", () => {
    const preset = createPreset({
      title: "Anime Base",
      styleTokens: [createToken("masterpiece"), createToken("best quality")],
      negativeTokens: [createToken("lowres")],
    });
    const collection: PromptCollection = createCollection({ title: "Heroine", basePresetId: preset.id });
    expect(collection.schemaVersion).toBe(2);
    expect(collection.basePresetId).toBe(preset.id);
    expect(collection.scenes).toHaveLength(1);

    const tSharedHair = createToken("silver hair");
    const tSharedDress = createToken("blue dress");
    collection.shared.character.push(tSharedHair);
    collection.shared.wardrobe.push(tSharedDress);

    const scene = collection.scenes[0];
    if (!scene) {
      throw new Error("Expected initial scene");
    }
    scene.sections = [createSection("Pose", [createToken("standing"), createToken("smile")])];
    scene.negative.push(createToken("bad hands"));

    const compiledInherit = compileCollectionScene(collection, preset, scene);
    expect(compiledInherit.positive).toBe("masterpiece, best quality, silver hair, blue dress, standing, smile");
    expect(compiledInherit.negative).toBe("lowres, bad hands");

    scene.override.wardrobeMode = "replace";
    scene.override.wardrobeTokens = [createToken("red kimono")];
    scene.override.suppressedTokenIds = [tSharedHair.id];
    const compiledReplace = compileCollectionScene(collection, preset, scene);
    expect(compiledReplace.positive).toBe("masterpiece, best quality, red kimono, standing, smile");
  });

  it("masks redacted tokens in displayPositive while sending real tokens to compile", () => {
    const col = createCollection({ title: "Private" });
    const scene = col.scenes[0];
    if (!scene) {
      throw new Error("Expected scene");
    }
    const secretToken = { ...createToken("secret_artist_tag"), redacted: true };
    scene.sections = [createSection("Style", [createToken("1girl"), secretToken])];
    const compiled = compileCollectionScene(col, null, scene);
    expect(compiled.positive).toBe("1girl, secret_artist_tag");
    expect(compiled.displayPositive).toBe("1girl, •••");
  });
});

describe("lint rules, diagnostics, and undo history", () => {
  it("flags mutually exclusive and contradictory tags unless exempted", () => {
    const rulesDoc: LintRulesDocument = {
      version: 1,
      exemptPatterns: ["BREAK", "<lora:*>"],
      rules: [
        {
          id: "girl-count",
          label: "人数",
          kind: "mutually-exclusive",
          severity: "error",
          tags: ["1girl", "2girls"],
          enabled: true,
        },
        {
          id: "framing",
          label: "景别",
          kind: "mutually-exclusive",
          severity: "warning",
          tags: ["full body", "close-up"],
          enabled: true,
        },
      ],
    };

    const col = createCollection({ title: "Lint Test" });
    const scene = col.scenes[0];
    if (!scene) {
      throw new Error("Expected scene");
    }
    scene.sections = [
      createSection("Main", [createToken("1girl"), createToken("2girls"), createToken("close-up"), createToken("full body")]),
    ];
    scene.negative = [createToken("1girl")];
    const compiled = compileCollectionScene(col, null, scene);
    const diags = lintCompiledPrompt(compiled, { lintEnabled: true, rulesDoc });

    expect(diags.some((d) => d.ruleId === "girl-count" && d.severity === "error")).toBe(true);
    expect(diags.some((d) => d.ruleId === "framing" && d.severity === "warning")).toBe(true);
    expect(diags.some((d) => d.kind === "cross-polarity")).toBe(true);
  });

  it("supports undo and redo state transitions cleanly", () => {
    let h = createHistory(1);
    h = pushHistory(h, 2);
    h = pushHistory(h, 3);
    expect(h.present).toBe(3);
    h = undoHistory(h);
    expect(h.present).toBe(2);
    h = redoHistory(h);
    expect(h.present).toBe(3);
  });

  it("moves tokens across sections, into empty sections, and reorders within a section", () => {
    const a1 = createToken("1girl");
    const a2 = createToken("solo");
    const b1 = createToken("classroom");
    const s1 = createSection("主体", [a1, a2]);
    const s2 = createSection("场景", [b1]);
    const s3 = createSection("空分组", []);
    const scene = { ...createCollection().scenes[0]!, sections: [s1, s2, s3] };

    const movedToEmpty = moveSceneToken(scene, a1.id, `section:${s1.id}`, `section:${s3.id}`);
    expect(movedToEmpty.sections[0]?.tokens).toEqual([a2]);
    expect(movedToEmpty.sections[2]?.tokens).toEqual([a1]);

    const insertedBefore = moveSceneToken(movedToEmpty, a2.id, `section:${s1.id}`, `section:${s2.id}`, b1.id);
    expect(insertedBefore.sections[1]?.tokens).toEqual([a2, b1]);

    const reordered = moveSceneToken(insertedBefore, b1.id, `section:${s2.id}`, `section:${s2.id}`, a2.id);
    expect(reordered.sections[1]?.tokens).toEqual([b1, a2]);

    expect(moveSceneToken(reordered, b1.id, `section:${s2.id}`, "section:missing")).toBe(reordered);
  });

  it("moves the existing weighted token into the active scene wardrobe and keeps shared clothes in append mode", () => {
    const collection = createCollection();
    const token = createToken("(blue scarf:1.2)");
    const section = createSection("服饰", [token]);
    const scene = { ...collection.scenes[0]!, sections: [section] };
    collection.shared.wardrobe = [createToken("green coat")];

    const moved = moveSceneToken(scene, token.id, `section:${section.id}`, "wardrobe");
    expect(moved.sections[0]?.tokens).toEqual([]);
    expect(moved.override.wardrobeTokens[0]).toBe(token);
    expect(moved.override.wardrobeMode).toBe("patch");
    expect(compileCollectionScene(collection, null, moved).positive).toBe("green coat, (blue scarf:1.2)");
    const negative = moveSceneToken(moved, token.id, "wardrobe", "negative");
    expect(negative.override.wardrobeTokens).toEqual([]);
    expect(compileCollectionScene(collection, null, negative).negative).toBe("(blue scarf:1.2)");
    const restored = moveSceneToken(negative, token.id, "negative", `section:${section.id}`);
    expect(restored.sections[0]?.tokens[0]).toBe(token);
    expect(restored.negative).toEqual([]);

    const replacing = { ...scene, override: { ...scene.override, wardrobeMode: "replace" as const } };
    expect(moveSceneToken(replacing, token.id, `section:${section.id}`, "wardrobe").override.wardrobeMode).toBe("replace");
  });
});

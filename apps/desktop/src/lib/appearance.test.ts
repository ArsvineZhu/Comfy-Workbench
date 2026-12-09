// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyAppearance } from "./appearance";
import { selectAppearance } from "./settings";

describe("applyAppearance font stacks", () => {
  it("keeps vector CJK fallbacks ahead of generic monospace and syncs display font", () => {
    const root = document.documentElement;

    applyAppearance(selectAppearance({ uiFont: "system", monoFont: "system" }));
    const sysMono = root.style.getPropertyValue("--font-mono");
    expect(sysMono.indexOf('"Microsoft YaHei UI"')).toBeGreaterThan(-1);
    expect(sysMono.indexOf('"Microsoft YaHei UI"')).toBeLessThan(sysMono.indexOf("ui-monospace"));
    expect(root.style.getPropertyValue("--font-display")).toBe(root.style.getPropertyValue("--font-ui"));

    applyAppearance(selectAppearance({ uiFont: "serif", monoFont: "jetbrains", tagFont: "jetbrains" }));
    const serifMono = root.style.getPropertyValue("--font-mono");
    expect(serifMono).toContain('"Noto Serif SC"');
    expect(serifMono.indexOf('"Noto Serif SC"')).toBeLessThan(serifMono.indexOf("monospace"));
    expect(root.style.getPropertyValue("--font-tag")).not.toContain("ui-monospace");

    applyAppearance(selectAppearance({ uiFont: "custom", uiFontCustom: "LXGW WenKai", monoFont: "custom", monoFontCustom: "Fira Mono" }));
    const customMono = root.style.getPropertyValue("--font-mono");
    expect(customMono).toContain('"Fira Mono"');
    expect(customMono).toContain('"LXGW WenKai"');
    expect(customMono.indexOf('"LXGW WenKai"')).toBeLessThan(customMono.indexOf("ui-monospace"));
  });
});

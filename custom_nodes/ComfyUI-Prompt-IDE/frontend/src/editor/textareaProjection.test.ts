import { expect, test } from "vitest";
import cases from "../../../fixtures/prompt-edit-cases.json";
import { inputChange, projectTextarea, spliceProjectedText } from "./textareaProjection";

for (const [index, fixture] of cases.textareaProjectionChecks.entries()) {
  test(`raw textarea fixture ${index + 1}`, () => {
    expect(projectTextarea(fixture.raw)).toEqual({ value: fixture.expectedDisplay, rawBoundaries: fixture.expectedRawBoundaries });
    expect(spliceProjectedText(fixture.raw, fixture.displayRange, fixture.replacementRaw)).toBe(fixture.expectedRaw);
  });
}

test("projects the changed selection and preserves neighboring original line endings", () => {
  const raw = "a\r\nb\rc\n";
  const change = inputChange(raw, "a\nB\nc\n", { start: 2, end: 3 })!;
  expect(spliceProjectedText(raw, change.range, change.text)).toBe("a\r\nB\rc\n");
  expect(() => spliceProjectedText("猫🐈", { start: 1, end: 2 }, "猫")).toThrow();
});

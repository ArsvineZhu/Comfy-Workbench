// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { readStorage, readStorageJson, writeStorage, writeStorageJson } from "./storage";

describe("storage helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("reads and writes strings in local and session storage", () => {
    writeStorage("k1", "v1", "local");
    writeStorage("k2", "v2", "session");
    expect(readStorage("k1", "local")).toBe("v1");
    expect(readStorage("k1", "session")).toBeNull();
    expect(readStorage("k2", "session")).toBe("v2");
  });

  it("roundtrips JSON objects and falls back on malformed or non-object payloads", () => {
    writeStorageJson("obj", { a: 1, b: "two" });
    expect(readStorageJson("obj", { a: 0, b: "" })).toEqual({ a: 1, b: "two" });

    writeStorage("broken", "{not-json");
    expect(readStorageJson("broken", { ok: true })).toEqual({ ok: true });

    writeStorage("primitive", '"hello"');
    expect(readStorageJson("primitive", { ok: true })).toEqual({ ok: true });
  });
});

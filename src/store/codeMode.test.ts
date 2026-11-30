import { describe, expect, it } from "vitest";
import { codeModeOf } from "./codeMode";

const base = { live: undefined, kind: "claude" as const, hasSession: false, onServer: false, newInCodeMode: true };

describe("codeModeOf", () => {
  it("trusts the live session state whatever the switch says", () => {
    expect(codeModeOf({ ...base, live: false })).toBe(false);
    expect(codeModeOf({ ...base, live: true, newInCodeMode: false, hasSession: true })).toBe(true);
  });

  it("predicts a NEW local Claude conversation from the switch", () => {
    expect(codeModeOf(base)).toBe(true);
    expect(codeModeOf({ ...base, newInCodeMode: false })).toBe(false);
  });

  it("never predicts it for a conversation that already ran, a server folder, or Codex", () => {
    expect(codeModeOf({ ...base, hasSession: true })).toBe(false);
    expect(codeModeOf({ ...base, onServer: true })).toBe(false);
    expect(codeModeOf({ ...base, kind: "codex" })).toBe(false);
    expect(codeModeOf({ ...base, kind: undefined })).toBe(false);
  });
});

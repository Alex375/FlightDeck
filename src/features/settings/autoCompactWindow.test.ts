import { describe, expect, it } from "vitest";
import type { AutoCompactWindowSettings } from "../../ipc/bindings";
import {
  AUTO_CHOICE,
  autoCompactOptions,
  choiceToWindow,
  envOverrideNote,
  ignoredValueNote,
  perModelNote,
  selectedChoice,
} from "./autoCompactWindow";

const base: AutoCompactWindowSettings = { window: null, ignored_value: null, per_model: [], env_override: null };

describe("auto-compact window choices", () => {
  it("reads an absent size as auto, a set one as its own card", () => {
    expect(selectedChoice(base)).toBe(AUTO_CHOICE);
    expect(selectedChoice(undefined)).toBe(AUTO_CHOICE);
    expect(selectedChoice({ ...base, window: 1_000_000 })).toBe("1000000");
  });

  it("maps a card back to the size to write", () => {
    expect(choiceToWindow(AUTO_CHOICE)).toBeNull();
    expect(choiceToWindow("600000")).toBe(600_000);
  });

  it("offers auto and the presets, and warns on the full window", () => {
    const opts = autoCompactOptions(base);
    expect(opts.map((o) => o.label)).toEqual(["Auto", "200k", "400k", "600k", "1M"]);
    expect(opts.find((o) => o.id === "1000000")?.warning).toMatch(/plan limits/);
    expect(opts.every((o) => !o.disabled)).toBe(true);
  });

  it("adds a card for a hand-written size so the selection never lies", () => {
    const opts = autoCompactOptions({ ...base, window: 300_000 });
    expect(opts[opts.length - 1]).toMatchObject({ id: "300000", label: "300k" });
    expect(opts.some((o) => o.id === selectedChoice({ ...base, window: 300_000 }))).toBe(true);
  });

  it("disables every card and says why when the environment variable outranks the file", () => {
    const s = { ...base, env_override: { value: "400000", source: "settings" } };
    expect(autoCompactOptions(s).every((o) => o.disabled)).toBe(true);
    expect(envOverrideNote(s)).toMatch(/CLAUDE_CODE_AUTO_COMPACT_WINDOW is set to 400000 in the env block/);
    expect(envOverrideNote({ ...base, env_override: { value: "1", source: "app" } })).toMatch(/this app's environment/);
    expect(envOverrideNote(base)).toBeNull();
  });

  it("names a value Claude Code ignores and the per-model sizes it keeps", () => {
    expect(ignoredValueNote({ ...base, ignored_value: '"500k"' })).toMatch(/"500k", which Claude Code ignores/);
    expect(ignoredValueNote(base)).toBeNull();
    const note = perModelNote(
      [
        { model: "claude-haiku-5-5", window: 300_000 },
        { model: "claude-opus-5-5", window: null },
      ],
      (m) => m.toUpperCase(),
    );
    expect(note).toBe(
      "Set per model with /autocompact: CLAUDE-HAIKU-5-5 → 300k, CLAUDE-OPUS-5-5 → auto. Each wins over the choice above for its model; choosing here clears them.",
    );
    expect(perModelNote([], (m) => m)).toBeNull();
  });
});

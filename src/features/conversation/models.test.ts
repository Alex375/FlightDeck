import { describe, expect, it } from "vitest";
import {
  ALL_MODELS,
  CLAUDE_MODELS,
  CODEX_MODELS,
  DEFAULT_CODEX_MODEL,
  RETIRED_CODEX_MODELS,
  backendOfModel,
  latestClaudeModel,
  modelFamily,
  modelIdentity,
  modelLabel,
  modelsForPicker,
  cliAtLeast,
  modelDriftReason,
  modelFloorReason,
  modelOption,
} from "./models";

describe("a model the CLI can't hold is said, never fallen back to in silence", () => {
  it("compares CLI versions numerically, off their first X.Y.Z", () => {
    expect(cliAtLeast("2.1.278 (Claude Code)", "2.1.280")).toBe(false);
    expect(cliAtLeast("2.1.312", "2.1.280")).toBe(true);
    expect(cliAtLeast("2.1.280", "2.1.280")).toBe(true);
    expect(cliAtLeast("2.10.0", "2.9.99")).toBe(true);
    expect(cliAtLeast("garbage", "2.1.280")).toBeNull();
  });

  it("disables a row below its floor, on a known server version only", () => {
    const opus = modelOption("opus")!;
    expect(modelFloorReason(opus, "2.1.278 (Claude Code)", "josty-CC")).toMatch(
      /Opus 5\.6 needs Claude Code 2\.1\.354 or later on josty-CC, which runs 2\.1\.278/,
    );
    expect(modelFloorReason(opus, "2.1.353", "josty-CC")).not.toBeNull();
    expect(modelFloorReason(opus, "2.1.354", "josty-CC")).toBeNull();
    expect(modelFloorReason(opus, null, "josty-CC")).toBeNull();
    expect(modelFloorReason(modelOption("claude-opus-5")!, "2.1.200", "josty-CC")).toBeNull();
  });

  it("names a pick the running CLI resolved to an older model of the same family", () => {
    expect(modelDriftReason("opus", "claude-opus-5-5", "josty-CC")).toMatch(/Opus 5\.6 was picked, but Claude Code on josty-CC runs Opus 5\.5/);
    expect(modelDriftReason("opus", "claude-opus-5-6[1m]", "josty-CC")).toBeNull();
    // A switch to another family still in flight is no drift.
    expect(modelDriftReason("sonnet", "claude-opus-5-5", "josty-CC")).toBeNull();
    expect(modelDriftReason(null, "claude-opus-5", "josty-CC")).toBeNull();
    expect(modelDriftReason("opus", null, "josty-CC")).toBeNull();
  });
});

describe("backendOfModel", () => {
  it("classifies the Claude aliases + resolved ids as claude", () => {
    expect(backendOfModel("opus")).toBe("claude");
    expect(backendOfModel("sonnet")).toBe("claude");
    expect(backendOfModel("haiku")).toBe("claude");
    expect(backendOfModel("fable")).toBe("claude");
    expect(backendOfModel("claude-opus-4-8")).toBe("claude");
    expect(backendOfModel("claude-opus-5[1m]")).toBe("claude");
  });

  it("classifies the Codex model ids as codex (exact + resolved)", () => {
    expect(backendOfModel("gpt-6-astra")).toBe("codex");
    expect(backendOfModel("gpt-5.5")).toBe("codex");
    expect(backendOfModel("gpt-5.4")).toBe("codex");
    expect(backendOfModel("gpt-5.4-mini")).toBe("codex");
    expect(backendOfModel("gpt-6-codex")).toBe("codex");
    expect(backendOfModel("o3")).toBe("codex");
  });

  it("defaults an unknown/empty id to claude (the app default backend)", () => {
    expect(backendOfModel(null)).toBe("claude");
    expect(backendOfModel(undefined)).toBe("claude");
    expect(backendOfModel("mystery-model")).toBe("claude");
  });

  it("the default Codex model classifies as codex", () => {
    expect(backendOfModel(DEFAULT_CODEX_MODEL)).toBe("codex");
  });
});

describe("modelLabel", () => {
  it("labels exact catalogue ids", () => {
    // The `opus` / `sonnet` aliases resolve to 5.6 as of CLI 2.1.354 (live `list_models`).
    expect(modelLabel("opus")).toBe("Opus 5.6");
    expect(modelLabel("sonnet")).toBe("Sonnet 5.6");
    // The "fable" alias resolves to the latest of the family (Fable 5.2 as of 2.1.321).
    expect(modelLabel("fable")).toBe("Fable 5.2");
    expect(modelLabel("gpt-6-astra")).toBe("GPT-6 Astra");
    expect(modelLabel("gpt-5.5")).toBe("GPT-5.5");
    expect(modelLabel("gpt-5.4-mini")).toBe("GPT-5.4 Mini");
  });

  it("labels resolved Claude ids by family", () => {
    expect(modelLabel("claude-sonnet-5")).toBe("Sonnet 5");
    expect(modelLabel("claude-fable-5-1")).toBe("Fable 5.1");
  });

  it("labels Opus 4.8 by its full name, never as Opus 5", () => {
    expect(modelLabel("claude-opus-4-8")).toBe("Opus 4.8");
    // The resolved 1M-context id contains BOTH "claude-opus-4-8" and "opus" — the
    // longest catalogue value has to win.
    expect(modelLabel("claude-opus-4-8[1m]")).toBe("Opus 4.8");
    expect(modelLabel("claude-opus-5[1m]")).toBe("Opus 5");
  });

  it("labels a point release by its own name, never by the id it extends", () => {
    // `claude-opus-5-5` CONTAINS `claude-opus-5`: a plain substring match read every
    // Opus 5.5 turn as "Opus 5". Same shape for Fable and Mythos.
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-opus-5-5[1m]")).toBe("Opus 5.5");
    expect(modelLabel("claude-opus-5-6")).toBe("Opus 5.6");
    expect(modelLabel("claude-sonnet-5-6[1m]")).toBe("Sonnet 5.6");
    expect(modelLabel("claude-fable-5-2[1m]")).toBe("Fable 5.2");
    expect(modelLabel("claude-fable-5-1[1m]")).toBe("Fable 5.1");
    expect(modelLabel("claude-fable-5")).toBe("Fable 5");
    expect(modelLabel("claude-mythos-5-1")).toBe("Mythos 5.1");
  });

  it("reads provider-suffixed and dated ids", () => {
    expect(modelLabel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelLabel("us.anthropic.claude-opus-4-6-v1")).toBe("Opus 4.6");
  });

  it("never names a model the catalogue does not carry after its predecessor", () => {
    // A release the catalogue has not caught up with yet reads as its raw id — honest —
    // rather than as the nearest older model.
    expect(modelLabel("claude-opus-5-7")).toBe("claude-opus-5-7");
  });

  it("falls back to the raw id / placeholder", () => {
    expect(modelLabel(null)).toBe("Model");
    expect(modelLabel("weird-id")).toBe("weird-id");
  });
});

describe("modelFamily (menu highlight)", () => {
  it("maps a resolved Claude id back to its picker value", () => {
    // The alias row's identity is the model it resolves to…
    expect(modelFamily("claude-opus-5-6[1m]")).toBe("opus");
    expect(modelFamily("claude-sonnet-5-6")).toBe("sonnet");
    expect(modelFamily("claude-fable-5-2")).toBe("fable");
    // …and the model it used to name has a pinned row of its own.
    expect(modelFamily("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(modelFamily("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(modelFamily("claude-opus-5[1m]")).toBe("claude-opus-5");
    expect(modelFamily("claude-fable-5-1")).toBe("claude-fable-5-1");
    expect(modelFamily("claude-haiku-5-5")).toBe("haiku");
    expect(modelFamily("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  });
  it("highlights Opus 4.8 (full name) rather than the Opus family row", () => {
    expect(modelFamily("claude-opus-4-8")).toBe("claude-opus-4-8");
    expect(modelFamily("claude-opus-4-8[1m]")).toBe("claude-opus-4-8");
  });
  it("maps a Codex id (exact + longest-first) to its value", () => {
    expect(modelFamily("gpt-6-astra")).toBe("gpt-6-astra");
    expect(modelFamily("gpt-5.5")).toBe("gpt-5.5");
    expect(modelFamily("gpt-5.4-mini")).toBe("gpt-5.4-mini");
  });
  it("returns null for an unknown id", () => {
    expect(modelFamily("mystery")).toBeNull();
  });
});

describe("CODEX_MODELS mirrors what the binary actually serves", () => {
  it("offers gpt-6-astra first (model/list's own order, and its isDefault model)", () => {
    expect(CODEX_MODELS[0].value).toBe("gpt-6-astra");
    expect(CODEX_MODELS[0].label).toBe("GPT-6 Astra");
  });

  it("does not offer gpt-5.4, which model/list no longer returns", () => {
    // The static list is the picker's content while the dynamic one loads: a row the
    // binary would reject turns a pick in that window into a failed turn.
    expect(CODEX_MODELS.map((m) => m.value)).not.toContain("gpt-5.4");
  });
});

describe("retired Codex models", () => {
  it("still resolve to a real label and family", () => {
    // gpt-5.4 was pulled from the offered catalogue when the binary stopped serving it.
    // Conversations pinned to it must keep reading as "GPT-5.4", not as the raw wire id.
    expect(modelLabel("gpt-5.4")).toBe("GPT-5.4");
    expect(modelFamily("gpt-5.4")).toBe("gpt-5.4");
    expect(backendOfModel("gpt-5.4")).toBe("codex");
  });

  it("do not shadow a longer live id", () => {
    expect(modelLabel("gpt-5.4-mini")).toBe("GPT-5.4 Mini");
    expect(modelFamily("gpt-5.4-mini")).toBe("gpt-5.4-mini");
  });

  it("are never OFFERED — not in the catalogue, not in the picker", () => {
    const retired = RETIRED_CODEX_MODELS.map((m) => m.value);
    expect(retired).toContain("gpt-5.4");
    for (const v of retired) {
      expect(CODEX_MODELS.map((m) => m.value)).not.toContain(v);
      expect(ALL_MODELS.map((m) => m.value)).not.toContain(v);
    }
    // Even for the conversation RUNNING one: the picker must not offer an id the binary
    // would reject, however the "never hide the running model" guard resolves.
    const groups = modelsForPicker("codex", {
      locked: true,
      codexAvailable: true,
      current: "gpt-5.4",
    });
    const offered = groups.flatMap((g) => g.models.map((m) => m.value));
    expect(offered).not.toContain("gpt-5.4");
  });
});

describe("modelsForPicker (backend lock)", () => {
  it("fresh + Codex installed → both backends offered", () => {
    const g = modelsForPicker("claude", { locked: false, codexAvailable: true });
    expect(g.map((x) => x.backend)).toEqual(["claude", "codex"]);
  });

  it("fresh + no Codex → Claude only", () => {
    const g = modelsForPicker("claude", { locked: false, codexAvailable: false });
    expect(g.map((x) => x.backend)).toEqual(["claude"]);
  });

  it("locked Claude conv → only Claude models (backend frozen)", () => {
    const g = modelsForPicker("claude", { locked: true, codexAvailable: true });
    expect(g.map((x) => x.backend)).toEqual(["claude"]);
  });

  it("locked Codex conv → only Codex models (backend frozen)", () => {
    const g = modelsForPicker("codex", { locked: true, codexAvailable: true });
    expect(g.map((x) => x.backend)).toEqual(["codex"]);
    expect(g[0].models).toEqual(CODEX_MODELS);
  });

  it("offers our own catalogue, not the binary's own menu", () => {
    // Deliberate: `list_models` reports a CLI-shaped menu (a "Default (recommended)" row,
    // and the same model twice under its alias and its 1M variant). The picker shows our
    // catalogue rows instead — all of them when the user has hidden nothing.
    const g = modelsForPicker("claude", { locked: true, codexAvailable: false });
    expect(g[0].models).toEqual(CLAUDE_MODELS);
    expect(g[0].models.length).toBeGreaterThan(0);
  });

  it("offers only what the user kept, in the order they set", () => {
    const g = modelsForPicker("claude", {
      locked: true,
      codexAvailable: false,
      hidden: ["opus", "haiku"],
      order: ["sonnet", "claude-opus-4-8"],
    });
    const values = g[0].models.map((m) => m.value);
    expect(values).not.toContain("opus");
    expect(values).not.toContain("haiku");
    // Ordered ones first, in the user's order; everything else keeps its catalogue rank.
    expect(values.slice(0, 2)).toEqual(["sonnet", "claude-opus-4-8"]);
    expect(values[2]).toBe("fable");
  });

  it("still offers the model the conversation is RUNNING, even if it was hidden", () => {
    // Opus 5 ships hidden, so a conversation started on it before that must not end up
    // with a picker that can't show what it is on. Works from the resolved live id too.
    const g = modelsForPicker("claude", {
      locked: true,
      codexAvailable: false,
      hidden: ["claude-opus-5", "haiku"],
      current: "claude-opus-5[1m]",
    });
    const values = g[0].models.map((m) => m.value);
    expect(values).toContain("claude-opus-5");
    expect(values).not.toContain("haiku"); // the other hidden one stays hidden
  });

  it("drops a section the user emptied instead of rendering a bare heading", () => {
    const g = modelsForPicker("claude", {
      locked: true,
      codexAvailable: false,
      hidden: CLAUDE_MODELS.map((m) => m.value),
    });
    expect(g).toEqual([]);
  });

  it("locked Codex conv still shows its section even if Codex became unavailable (never empty)", () => {
    const g = modelsForPicker("codex", { locked: true, codexAvailable: false });
    expect(g.map((x) => x.backend)).toEqual(["codex"]);
  });
});

describe("catalogue integrity", () => {
  it("every model's value classifies to its own backend", () => {
    for (const m of ALL_MODELS) expect(backendOfModel(m.value)).toBe(m.backend);
  });

  it("every Claude row resolves back to itself, by value and by the id it runs", () => {
    for (const m of CLAUDE_MODELS) {
      expect(modelFamily(m.value)).toBe(m.value);
      expect(modelFamily(modelIdentity(m))).toBe(m.value);
      expect(modelFamily(`${modelIdentity(m)}[1m]`)).toBe(m.value);
    }
  });

  it("identities are unique — two rows never claim the same model", () => {
    const ids = CLAUDE_MODELS.map(modelIdentity);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every Claude row names its family, and the family's first row is its newest", () => {
    for (const m of CLAUDE_MODELS) expect(m.family).toBeTruthy();
    expect(latestClaudeModel("opus")?.label).toBe("Opus 5.6");
    expect(latestClaudeModel("fable")?.label).toBe("Fable 5.2");
    expect(latestClaudeModel("sonnet")?.label).toBe("Sonnet 5.6");
    expect(latestClaudeModel("haiku")?.label).toBe("Haiku 5.5");
    expect(latestClaudeModel("mythos")?.label).toBe("Mythos 5.2");
  });
});

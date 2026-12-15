import { afterEach, describe, it, expect, vi } from "vitest";
import { migratePrefs, resolveCleanOutput } from "./display";

/** The store reads localStorage ONCE, at module load — so each case has to boot a fresh
 *  copy of the module against the storage it wants to describe. */
async function bootWith(stored: object | null) {
  localStorage.clear();
  if (stored) localStorage.setItem("tosse:display", JSON.stringify(stored));
  vi.resetModules();
  const { useDisplay } = await import("./display");
  return useDisplay.getState();
}

describe("client favicons default", () => {
  afterEach(() => localStorage.clear());

  // Flipped ON on 2026-08-07. Shipped OFF, the client marks read as broken rather than as
  // a decision anyone had made — the CRM's own page resolves the same favicons for the
  // same person, so the app was withholding marks the browser already shows. The switch
  // (Settings → TOSSE) is what carries the privacy choice; the default no longer does.
  it("is ON on a fresh install", async () => {
    expect((await bootWith(null)).tosseClientFavicons).toBe(true);
  });

  // The case that made the flip WORK for existing installs: a blob written before this
  // pref existed omits the key entirely, so `load()`'s merge over DEFAULTS is what decides
  // — and that is every install that has not touched a preference since the TOSSE release.
  it("takes the new default when a stored blob predates the pref", async () => {
    const old = { cleanOutput: true, markdownMode: "warm", clickableFileMentions: false };
    const state = await bootWith(old);
    expect(state.tosseClientFavicons).toBe(true);
    // …without trampling what that blob DID say.
    expect(state.clickableFileMentions).toBe(false);
  });

  // And the case the flip must NOT override: someone who switched it off on purpose stays
  // off. `false` is a value, not an absence — a merge that treated it as one would turn
  // the setting back on under them at every launch.
  it("respects an explicit opt-out", async () => {
    expect((await bootWith({ tosseClientFavicons: false })).tosseClientFavicons).toBe(false);
  });
});

describe("resolveCleanOutput — per-conversation tristate", () => {
  it("inherits the global default when there is no override (null)", () => {
    expect(resolveCleanOutput(null, true)).toBe(true);
    expect(resolveCleanOutput(null, false)).toBe(false);
  });

  it("an explicit override wins over the global default", () => {
    // Opt IN even though the default is off…
    expect(resolveCleanOutput(true, false)).toBe(true);
    // …and, crucially, opt OUT even though the default is on.
    expect(resolveCleanOutput(false, true)).toBe(false);
  });
});

describe("thread layout", () => {
  afterEach(() => localStorage.clear());

  it("is Soft on a fresh install", async () => {
    expect((await bootWith(null)).threadLayout).toBe("soft");
  });

  // The regression this pins: the layout's validator ran while the module was initialising and
  // read a constant declared further down → it threw, and load()'s catch dropped EVERY stored
  // pref (clean output included) back to its default.
  it("loads a stored layout without losing the other stored prefs", async () => {
    const s = await bootWith({ cleanOutput: true, markdownMode: "minimal", threadLayout: "instrument" });
    expect(s.threadLayout).toBe("instrument");
    expect(s.cleanOutput).toBe(true);
    expect(s.markdownMode).toBe("minimal");
  });

  it("falls back to Soft for a layout this build does not know", async () => {
    const s = await bootWith({ cleanOutput: true, threadLayout: "timeline-3d", v: 2 });
    expect(s.threadLayout).toBe("soft");
    expect(s.cleanOutput).toBe(true);
  });
});

/** The stored blob, as the next launch will read it. */
function storedBlob(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem("tosse:display") ?? "null");
}

describe("revision 2 — every existing install moves onto Soft once", () => {
  afterEach(() => localStorage.clear());

  // v2.24.0 wrote the whole blob on any pref change, so most installs that updated through it
  // carry an explicit "classic" — the very users the switch is for.
  it("moves a stored Classic (blob without a revision) onto Soft", async () => {
    const s = await bootWith({ cleanOutput: true, markdownMode: "minimal", threadLayout: "classic" });
    expect(s.threadLayout).toBe("soft");
    // …without trampling the rest of what the blob said.
    expect(s.cleanOutput).toBe(true);
    expect(s.markdownMode).toBe("minimal");
  });

  it("moves a blob from before the layout setting existed onto Soft", async () => {
    expect((await bootWith({ cleanOutput: true })).threadLayout).toBe("soft");
  });

  it("keeps a user who picked Instrument on Instrument", async () => {
    expect((await bootWith({ threadLayout: "instrument" })).threadLayout).toBe("instrument");
  });

  // What makes it one-shot: the migrated blob is written back at once, with its revision…
  it("writes the migrated blob back with the current revision", async () => {
    await bootWith({ cleanOutput: true, threadLayout: "classic" });
    expect(storedBlob()).toMatchObject({ v: 2, threadLayout: "soft", cleanOutput: true });
  });

  // …so a user who goes back to Classic after the switch stays on Classic at every launch.
  it("respects a Classic picked after the migration", async () => {
    expect((await bootWith({ threadLayout: "classic", v: 2 })).threadLayout).toBe("classic");
  });

  it("stamps the revision on every save, and never leaks it into the state", async () => {
    const s = await bootWith({ threadLayout: "classic", v: 2 });
    expect("v" in s).toBe(false);
    s.set({ cleanOutput: true });
    expect(storedBlob()).toMatchObject({ v: 2, threadLayout: "classic", cleanOutput: true });
  });

  it("migratePrefs is a no-op on a blob already at revision 2", () => {
    const prefs = { threadLayout: "classic" } as Parameters<typeof migratePrefs>[0];
    expect(migratePrefs(prefs, 2)).toBe(prefs);
  });
});

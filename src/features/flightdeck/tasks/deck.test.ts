import { beforeEach, describe, expect, it } from "vitest";
import type { TosseTask } from "../../../ipc/client";
import {
  comingUpTasks,
  formatStart,
  fromLocalInputValue,
  inProgressTasks,
  isDateOnly,
  isInProgress,
  isMine,
  postponePresets,
  relativeStart,
  searchBlockers,
  toIsoWithOffset,
  toLocalInputValue,
  type DeckTask,
} from "./deckModel";
import { DEFAULT_OPENING_PROMPT, renderOpeningPrompt } from "./openingPrompt";
import {
  capAutoOpen,
  MAX_AUTO_OPEN,
  departedConversations,
  loadSeenInProgress,
  saveSeenInProgress,
  tasksToOpen,
  type LinkSnapshot,
} from "./deckAutomation";
import { FLIGHT_DECK_DEFAULTS, sanitizeFlightDeckPrefs } from "../../../store/flightDeckPrefs";

function task(id: string, status: string, extra: Partial<TosseTask> = {}): TosseTask {
  return {
    id,
    title: id,
    status,
    priority: "Moyenne",
    kind: "Code",
    assignedTo: null,
    assignees: [],
    dueDate: null,
    notes: null,
    subtaskCount: 0,
    subtaskDone: 0,
    ...extra,
  };
}

function deck(t: TosseTask, projectName: string | null = "Flight Deck"): DeckTask {
  return { task: t, projectId: projectName ? "p1" : null, projectName, client: null };
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A fixed local instant: Wednesday 16 Dec 2026, 10:30 local time.
const NOW = new Date(2026, 11, 16, 10, 30).getTime();

describe("isInProgress", () => {
  it("reads the retired « Review » as in progress", () => {
    expect(isInProgress("En cours")).toBe(true);
    expect(isInProgress("Review")).toBe(true);
    expect(isInProgress("À faire")).toBe(false);
    expect(isInProgress(null)).toBe(false);
  });
});

describe("isMine", () => {
  it("keeps my tasks, unassigned tasks and « Les deux », hides someone else's", () => {
    expect(isMine(task("a", "En cours", { assignees: ["Armand"] }), "Armand", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignees: ["Alexandre", "Armand"] }), "armand", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignees: ["Alexandre"] }), "Armand", "mine")).toBe(false);
    expect(isMine(task("a", "En cours"), "Armand", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignedTo: "Les deux" }), "Armand", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignedTo: "MCP de Armand" }), "Armand", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignedTo: "Alexandre" }), "Armand", "mine")).toBe(false);
  });

  it("matches a full-name identity against first-name labels, and reads « Non assigné » as nobody", () => {
    expect(isMine(task("a", "En cours", { assignees: ["Armand Mounsi"] }), "Armand Mounsi", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignedTo: "Armand" }), "Armand Mounsi", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignedTo: "MCP de Armand" }), "Armand Mounsi", "mine")).toBe(true);
    expect(isMine(task("a", "En cours", { assignedTo: "Alexandre" }), "Armand Mounsi", "mine")).toBe(false);
    expect(isMine(task("a", "En cours", { assignedTo: "Non assigné" }), "Armand", "mine")).toBe(true);
  });

  it("hides nothing when the scope is everyone's or the identity is unknown", () => {
    const other = task("a", "En cours", { assignees: ["Alexandre"] });
    expect(isMine(other, "Armand", "all")).toBe(true);
    expect(isMine(other, null, "mine")).toBe(true);
  });
});

describe("inProgressTasks", () => {
  it("lists in-progress tasks only, most urgent first, then the oldest start", () => {
    const all = [
      deck(task("todo", "À faire")),
      deck(task("late", "En cours", { dueDate: "2026-12-10T09:00:00.000Z" })),
      deck(task("early", "En cours", { dueDate: "2026-12-01T09:00:00.000Z" })),
      deck(task("urgent", "En cours", { priority: "Urgente" })),
      deck(task("review", "Review")),
    ];
    const ids = inProgressTasks(all, null, "all").map((d) => d.task.id);
    expect(ids[0]).toBe("urgent");
    expect(ids.indexOf("early")).toBeLessThan(ids.indexOf("late"));
    expect(ids).toContain("review");
    expect(ids).not.toContain("todo");
  });
});

describe("comingUpTasks", () => {
  it("lists « À faire » tasks starting within the horizon, soonest first, flagging past starts", () => {
    const at = (ms: number) => new Date(ms).toISOString();
    const all = [
      deck(task("in2d", "À faire", { dueDate: at(NOW + 2 * DAY) })),
      deck(task("in3h", "À faire", { dueDate: at(NOW + 3 * HOUR) })),
      deck(task("past", "À faire", { dueDate: at(NOW - HOUR) })),
      deck(task("far", "À faire", { dueDate: at(NOW + 30 * DAY) })),
      deck(task("nodate", "À faire")),
      deck(task("running", "En cours", { dueDate: at(NOW + HOUR) })),
      deck(task("parked", "Backlog", { dueDate: at(NOW + HOUR) })),
    ];
    const out = comingUpTasks(all, null, "all", NOW, 7);
    expect(out.map((d) => d.task.id)).toEqual(["past", "in3h", "in2d"]);
    expect(out.map((d) => d.due)).toEqual([true, false, false]);
  });
});

describe("dates", () => {
  it("tells a legacy date-only value from a date-time", () => {
    expect(isDateOnly("2026-12-20")).toBe(true);
    expect(isDateOnly("2026-12-20T00:00:00.000Z")).toBe(true);
    expect(isDateOnly("2026-12-20T08:00:00.000Z")).toBe(false);
    expect(isDateOnly("2026-12-20T09:00:00+01:00")).toBe(false);
  });

  it("formats a start relative to today, without an hour for a date-only value", () => {
    const local = (d: number, h: number, m = 0) => toIsoWithOffset(new Date(2026, 11, d, h, m));
    expect(formatStart(local(16, 14), NOW)).toBe("Today 14:00");
    expect(formatStart(local(17, 9), NOW)).toBe("Tomorrow 09:00");
    expect(formatStart(local(15, 18, 30), NOW)).toBe("Yesterday 18:30");
    expect(formatStart(local(22, 9), NOW)).toBe("Tue 22 Dec 09:00");
    expect(formatStart(toIsoWithOffset(new Date(2027, 0, 4, 9)), NOW)).toBe("Mon 4 Jan 2027 09:00");
    // Date-only: the calendar day, whatever the local time zone.
    expect(formatStart("2026-12-22T00:00:00.000Z", NOW)).toBe("Tue 22 Dec");
    expect(formatStart("2026-12-17", NOW)).toBe("Tomorrow");
  });

  it("says how far a start is", () => {
    expect(relativeStart(NOW + 25 * 60_000, NOW)).toBe("in 25 min");
    expect(relativeStart(NOW + 3 * HOUR, NOW)).toBe("in 3 h");
    expect(relativeStart(NOW - 2 * DAY, NOW)).toBe("2 d ago");
  });

  it("sends a local time with its offset, and reads a datetime-local input back as local", () => {
    const d = new Date(2026, 11, 20, 9, 0);
    const iso = toIsoWithOffset(d);
    expect(iso).toMatch(/^2026-12-20T09:00:00[+-]\d{2}:\d{2}$/);
    expect(Date.parse(iso)).toBe(d.getTime());
    expect(toLocalInputValue(d)).toBe("2026-12-20T09:00");
    expect(fromLocalInputValue("2026-12-20T09:00")?.getTime()).toBe(d.getTime());
    expect(fromLocalInputValue("2026-12-20")).toBeNull();
  });

  it("offers postpone presets in the future, mornings at 9:00, Monday never today", () => {
    const presets = postponePresets(NOW);
    for (const p of presets) expect(p.at.getTime()).toBeGreaterThan(NOW);
    const byId = Object.fromEntries(presets.map((p) => [p.id, p.at]));
    expect(byId.hour.getMinutes() % 15).toBe(0);
    expect(byId.tomorrow.getDate()).toBe(17);
    expect(byId.tomorrow.getHours()).toBe(9);
    expect(byId.monday.getDay()).toBe(1);
    expect(byId.monday.getDate()).toBe(21);
    // From a Monday, "Monday" is next week's.
    const monday = new Date(2026, 11, 21, 8, 0).getTime();
    expect(postponePresets(monday).find((p) => p.id === "monday")?.at.getDate()).toBe(28);
  });
});

describe("searchBlockers", () => {
  const candidates = [
    { id: "self", title: "Write the docs", status: "En cours", projectName: "Flight Deck" },
    { id: "a", title: "Déployer le CRM", status: "À faire", projectName: "TOSSE" },
    { id: "b", title: "Deploy the relay", status: "Backlog", projectName: "Flight Deck" },
    { id: "c", title: "Re-deploy later", status: "En attente", projectName: "TOSSE" },
    { id: "done", title: "Deploy v1", status: "Fait", projectName: "TOSSE" },
  ];

  it("matches accent- and case-insensitively, never the task itself nor finished ones", () => {
    expect(searchBlockers(candidates, "deployer", "self", null).map((c) => c.id)).toEqual(["a"]);
    const ids = searchBlockers(candidates, "deploy", "self", "Flight Deck").map((c) => c.id);
    expect(ids).not.toContain("self");
    expect(ids).not.toContain("done");
    // A title starting with the query first, then the same project.
    expect(ids[0]).toBe("b");
  });

  it("needs every word, in the title or the project", () => {
    expect(searchBlockers(candidates, "deploy tosse", "self", null).map((c) => c.id)).toEqual(["a", "c"]);
    expect(searchBlockers(candidates, "relay tosse", "self", null)).toEqual([]);
  });
});

describe("renderOpeningPrompt", () => {
  const d = deck(task("t-1", "En cours", { title: "Fix the login", notes: "See the logs" }));

  it("fills the placeholders once, and falls back to the default for an empty template", () => {
    const out = renderOpeningPrompt("Task {{task_title}} ({{task_id}}) in {{project}}", d, NOW);
    expect(out.startsWith("Task Fix the login (t-1) in Flight Deck")).toBe(true);
    expect(renderOpeningPrompt("", d, NOW)).toContain("TOSSE id: t-1");
    expect(renderOpeningPrompt(null, d, NOW).length).toBeGreaterThan(DEFAULT_OPENING_PROMPT.length - 20);
  });

  it("appends the task's facts when the template names no task", () => {
    const out = renderOpeningPrompt("Brief me.", d, NOW);
    expect(out).toContain("Brief me.");
    expect(out).toContain("TOSSE id: t-1");
    expect(out).toContain("Notes: See the logs");
  });

  it("never expands a placeholder found inside a value", () => {
    const tricky = deck(task("t-2", "En cours", { title: "{{task_id}} literally" }));
    expect(renderOpeningPrompt("{{task_title}} / {{task_id}}", tricky, NOW).startsWith("{{task_id}} literally / t-2")).toBe(true);
  });
});

describe("tasksToOpen", () => {
  it("seeds on the first look instead of opening everything", () => {
    expect(tasksToOpen(["a", "b"], null, () => false)).toEqual({ open: [], seen: ["a", "b"] });
  });

  it("opens a task that arrives, unless it already has a conversation", () => {
    const r = tasksToOpen(["a", "b", "c"], ["a"], (id) => id === "c");
    expect(r.open).toEqual(["b"]);
    expect(r.seen).toEqual(["a", "b", "c"]);
  });

  it("forgets a task that left, so its return counts as an arrival", () => {
    const left = tasksToOpen([], ["a"], () => false);
    expect(left.seen).toEqual([]);
    expect(tasksToOpen(["a"], left.seen, () => false).open).toEqual(["a"]);
  });

  it("persists the seen set, and reads a missing one as never seeded", () => {
    localStorage.removeItem("tosse:flightdeck:inprogress");
    expect(loadSeenInProgress()).toBeNull();
    saveSeenInProgress(["b", "a", "a"]);
    expect(loadSeenInProgress()).toEqual(["a", "b"]);
  });
});

describe("capAutoOpen", () => {
  it("opens the first few of a burst and holds the rest", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const { open, held } = capAutoOpen(ids);
    expect(open).toEqual(ids.slice(0, MAX_AUTO_OPEN));
    expect(held).toEqual(ids.slice(MAX_AUTO_OPEN));
    expect(capAutoOpen(["a"]).held).toEqual([]);
  });
});

describe("departedConversations", () => {
  const snap = (taskId: string, status: string | null): LinkSnapshot => ({ taskId, status });

  it("reports a conversation whose task left « En cours »", () => {
    const before = new Map([
      ["c1", snap("t1", "En cours")],
      ["c2", snap("t2", "En cours")],
      ["c3", snap("t3", "À faire")],
      ["c4", snap("t4", "Review")],
    ]);
    const now = new Map([
      ["c1", snap("t1", "Fait")],
      ["c2", snap("t2", "En cours")],
      ["c3", snap("t3", "Fait")],
      ["c4", snap("t4", "À faire")],
    ]);
    expect(departedConversations(before, now)).toEqual(["c1", "c4"]);
  });

  it("ignores a link moved to another task, and an unknown status", () => {
    const before = new Map([
      ["c1", snap("t1", "En cours")],
      ["c2", snap("t2", "En cours")],
    ]);
    const now = new Map([
      ["c1", snap("t9", "Fait")],
      ["c2", snap("t2", null)],
    ]);
    expect(departedConversations(before, now)).toEqual([]);
  });
});

describe("sanitizeFlightDeckPrefs", () => {
  beforeEach(() => localStorage.clear());

  it("falls back to the defaults for anything malformed", () => {
    expect(sanitizeFlightDeckPrefs(null)).toEqual(FLIGHT_DECK_DEFAULTS);
    expect(
      sanitizeFlightDeckPrefs({ tasksMode: "yes", horizonDays: -4, scope: "team", openingPrompt: "   " }),
    ).toEqual(FLIGHT_DECK_DEFAULTS);
  });

  it("keeps valid values, and caps the opening prompt", () => {
    const p = sanitizeFlightDeckPrefs({
      autoOpen: false,
      horizonDays: 14,
      scope: "all",
      openingPrompt: "x".repeat(30_000),
    });
    expect(p.autoOpen).toBe(false);
    expect(p.horizonDays).toBe(14);
    expect(p.scope).toBe("all");
    expect(p.openingPrompt?.length).toBe(20_000);
  });
});

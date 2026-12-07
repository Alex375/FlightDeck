import { describe, expect, it } from "vitest";
import {
  MIN_AXIS_MS,
  barGeometry,
  runAxis,
  spansInside,
  stepEnd,
  tickHeight,
  turnTrace,
  turnTraceOf,
  waitInBar,
} from "./stepTiming";

const step = (start: number | null, durationMs: number | null, running = false) => ({ start, durationMs, running });

describe("runAxis", () => {
  it("spans the first start to the latest end", () => {
    expect(runAxis([step(1000, 200), step(1300, 600), step(1300, 800)], 0)).toEqual({ start: 1000, end: 2100 });
  });
  it("runs to now for a running step", () => {
    expect(runAxis([step(1000, 200), step(1500, null, true)], 4000)).toEqual({ start: 1000, end: 4000 });
  });
  it("is null when no step was timed (hydrated from disk)", () => {
    expect(runAxis([step(null, null), step(null, 300)], 5000)).toBeNull();
  });
  it("never draws an axis shorter than the minimum", () => {
    expect(runAxis([step(1000, 5)], 0)).toEqual({ start: 1000, end: 1000 + MIN_AXIS_MS });
  });
  it("treats an unfinished step that is not running as instant", () => {
    expect(stepEnd(step(1000, null, false), 9000)).toBe(1000);
  });
});

describe("barGeometry", () => {
  it("places a step on the axis in percent", () => {
    const axis = { start: 1000, end: 2000 };
    expect(barGeometry(step(1250, 500), axis, 0)).toEqual({ left: 25, width: 50 });
  });
  it("never overflows the axis", () => {
    const g = barGeometry(step(1900, 500), { start: 1000, end: 2000 }, 0)!;
    expect(g.left + g.width).toBeLessThanOrEqual(100);
  });
  it("draws nothing for an untimed step", () => {
    expect(barGeometry(step(null, null), { start: 0, end: 1 }, 0)).toBeNull();
  });
});

describe("waitInBar", () => {
  it("is the waited share of the step's own bar", () => {
    expect(waitInBar(step(1000, 1000), { from: 1100, to: 1600 }, 0)).toEqual({ left: 10, width: 50 });
  });
  it("runs to now while the step still waits", () => {
    expect(waitInBar(step(1000, null, true), { from: 1000, to: null }, 2000)).toEqual({ left: 0, width: 100 });
  });
  it("is null when the step never waited", () => {
    expect(waitInBar(step(1000, 1000), undefined, 0)).toBeNull();
  });
});

describe("turnTrace", () => {
  const win = { start: 0, end: 100 };
  it("is all model when no tool ran", () => {
    expect(turnTrace(win, [], [])).toEqual([{ kind: "model", start: 0, end: 100 }]);
  });
  it("counts overlapping tools once and the model in between", () => {
    expect(turnTrace(win, [{ start: 10, end: 20 }, { start: 15, end: 30 }, { start: 60, end: 70 }], [])).toEqual([
      { kind: "model", start: 0, end: 10 },
      { kind: "tool", start: 10, end: 30 },
      { kind: "model", start: 30, end: 60 },
      { kind: "tool", start: 60, end: 70 },
      { kind: "model", start: 70, end: 100 },
    ]);
  });
  it("puts a permission wait above the tool it blocked", () => {
    expect(turnTrace(win, [{ start: 40, end: 80 }], [{ start: 40, end: 70 }])).toEqual([
      { kind: "model", start: 0, end: 40 },
      { kind: "wait", start: 40, end: 70 },
      { kind: "tool", start: 70, end: 80 },
      { kind: "model", start: 80, end: 100 },
    ]);
  });
  it("clips to the window", () => {
    expect(turnTrace({ start: 50, end: 100 }, [{ start: 0, end: 60 }], [])).toEqual([
      { kind: "tool", start: 50, end: 60 },
      { kind: "model", start: 60, end: 100 },
    ]);
  });
  it("is empty for an empty window", () => {
    expect(turnTrace({ start: 5, end: 5 }, [], [])).toEqual([]);
  });
});

describe("spansInside", () => {
  it("keeps the parts of a span inside the others", () => {
    const within = [
      { start: 0, end: 20 },
      { start: 30, end: 40 },
      { start: 60, end: 70 },
    ];
    expect(spansInside({ start: 10, end: 50 }, within)).toEqual([
      { start: 10, end: 20 },
      { start: 30, end: 40 },
    ]);
  });
  it("is empty when nothing overlaps", () => {
    expect(spansInside({ start: 10, end: 20 }, [{ start: 20, end: 30 }])).toEqual([]);
  });
});

describe("turnTraceOf", () => {
  const win = { start: 0, end: 100 };
  const timed = (at: number) => ({ at, timed: true });
  it("draws the main thread's calls with their frozen durations", () => {
    expect(turnTraceOf(win, { a: timed(10), b: timed(60) }, { a: 20, b: 5 }, {}, false)).toEqual([
      { kind: "model", start: 0, end: 10 },
      { kind: "tool", start: 10, end: 30 },
      { kind: "model", start: 30, end: 60 },
      { kind: "tool", start: 60, end: 65 },
      { kind: "model", start: 65, end: 100 },
    ]);
  });
  it("leaves out the calls that started outside the window (another run)", () => {
    expect(turnTraceOf({ start: 50, end: 100 }, { a: timed(10) }, { a: 80 }, {}, false)).toEqual([
      { kind: "model", start: 50, end: 100 },
    ]);
  });
  it("is unknown (null) when a call of the window has no known span", () => {
    expect(turnTraceOf(win, { a: timed(10), b: { at: 40, timed: false } }, { a: 5 }, {}, false)).toBeNull();
  });
  it("ignores an untimed call outside the window", () => {
    expect(turnTraceOf({ start: 50, end: 100 }, { old: { at: 10, timed: false } }, {}, {}, false)).toEqual([
      { kind: "model", start: 50, end: 100 },
    ]);
  });
  it("runs a call without a result to the window's end while live, instant once settled", () => {
    expect(turnTraceOf(win, { a: timed(40) }, {}, {}, true)).toEqual([
      { kind: "model", start: 0, end: 40 },
      { kind: "tool", start: 40, end: 100 },
    ]);
    expect(turnTraceOf(win, { a: timed(40) }, {}, {}, false)).toEqual([{ kind: "model", start: 0, end: 100 }]);
  });
  it("counts a main call's wait, and another thread's only inside a main call", () => {
    // `agent` is a foreground Agent call (10→60): its sub-agent's prompt (20→30) holds it. A
    // background agent's prompt (70→90) does not hold the turn, which is writing meanwhile.
    const calls = { agent: timed(10), edit: timed(62) };
    const durations = { agent: 50, edit: 6 };
    const waits = { sub_edit: { from: 20, to: 30 }, edit: { from: 63, to: 66 }, bg_edit: { from: 70, to: 90 } };
    expect(turnTraceOf(win, calls, durations, waits, false)).toEqual([
      { kind: "model", start: 0, end: 10 },
      { kind: "tool", start: 10, end: 20 },
      { kind: "wait", start: 20, end: 30 },
      { kind: "tool", start: 30, end: 60 },
      { kind: "model", start: 60, end: 62 },
      { kind: "tool", start: 62, end: 63 },
      { kind: "wait", start: 63, end: 66 },
      { kind: "tool", start: 66, end: 68 },
      { kind: "model", start: 68, end: 100 },
    ]);
  });
  it("is empty for an empty window", () => {
    expect(turnTraceOf({ start: 5, end: 5 }, { a: { at: 5, timed: false } }, {}, {}, false)).toEqual([]);
  });
});

describe("tickHeight", () => {
  it("grows with the duration and is capped", () => {
    expect(tickHeight(null)).toBe(3);
    expect(tickHeight(200)).toBeLessThan(tickHeight(5000));
    expect(tickHeight(600_000)).toBe(14);
  });
});

// useHeldTrue: on at once, off only once the value has STAYED false for `holdMs`.
//
// It gates the live thread's "a turn is running here" (the live fold, the live actions), whose
// signal drops for an instant in the middle of real runs. Both halves matter: a drop shorter
// than the hold must never reach the screen, and a real end must still land — on time.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LIVE_HOLD_MS, useHeldTrue } from "./useHeldTrue";

const HOLD = 500;

let container: HTMLDivElement;
let root: Root;
/** Every value the hook returned, render by render — so a flicker that a later render undoes
 *  still shows up. */
let seen: boolean[];

function Probe({ value, holdMs }: { value: boolean; holdMs: number }) {
  seen.push(useHeldTrue(value, holdMs));
  return null;
}

function render(value: boolean, holdMs = HOLD) {
  act(() => root.render(createElement(Probe, { value, holdMs })));
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

/** What the hook returns now. */
function current(): boolean {
  return seen[seen.length - 1];
}

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  seen = [];
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
});

describe("useHeldTrue", () => {
  it("starts on whatever the value is — no hold on mount", () => {
    render(false);
    expect(seen).toEqual([false]);
  });

  it("turns true at once, without waiting for any timer — and holds from then on", () => {
    render(false);
    render(true);
    expect(current()).toBe(true);
    // A rise after mount arms the hold just as one at mount does.
    render(false);
    expect(current()).toBe(true);
    advance(HOLD);
    expect(current()).toBe(false);
  });

  it("lands a real drop exactly holdMs later, not before", () => {
    render(true);
    render(false);
    expect(current()).toBe(true);
    advance(HOLD - 1);
    expect(current()).toBe(true);
    advance(1);
    expect(current()).toBe(false);
  });

  it("lets a drop shorter than holdMs change nothing", () => {
    render(true);
    render(false);
    advance(HOLD - 1);
    render(true);
    // Well past where the first drop would have landed: its pending release was cancelled, not
    // merely outrun.
    advance(HOLD * 3);
    expect(current()).toBe(true);
    expect(seen).not.toContain(false);
  });

  it("measures the hold from the LAST drop", () => {
    render(true);
    render(false);
    advance(HOLD - 100);
    render(true);
    render(false);
    // Past the first drop's deadline, short of the second's.
    advance(HOLD - 1);
    expect(current()).toBe(true);
    advance(1);
    expect(current()).toBe(false);
  });

  it("holds the live thread for LIVE_HOLD_MS", () => {
    expect(LIVE_HOLD_MS).toBeGreaterThan(0);
    render(true, LIVE_HOLD_MS);
    render(false, LIVE_HOLD_MS);
    advance(LIVE_HOLD_MS - 1);
    expect(current()).toBe(true);
    advance(1);
    expect(current()).toBe(false);
  });
});

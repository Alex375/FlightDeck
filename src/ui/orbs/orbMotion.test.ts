import { describe, it, expect } from "vitest";
import type { OrbFrame, OrbState } from "thinking-orbs";
import {
  IDLE_STATE,
  MORPH_S,
  MORPH_STYLES,
  liveFrame,
  morphFrame,
  morphProgress,
  pickMorphStyle,
  type Morph,
  type MorphStyle,
} from "./orbMotion";

const morph = (from: OrbState | null, to: OrbState, style: MorphStyle = "sweep", dir: 1 | -1 = 1, start = 3): Morph => ({
  from,
  to,
  start,
  duration: MORPH_S,
  style,
  dir,
});

/** The dot positions of a frame, as a sorted list of rounded "x,y" keys. */
const positions = (f: OrbFrame) => f.dots.map((d) => `${d.x.toFixed(3)},${d.y.toFixed(3)}`).sort();

describe("liveFrame tuning", () => {
  it("thins out the thinking orb to 21 dots (5 per orbit path + 2 particles, 3 orbits)", () => {
    expect(liveFrame("working", 20, 1).dots.length).toBe(21);
  });

  it("rests on a single lane of round dots, and keeps moving", () => {
    const a = liveFrame(IDLE_STATE, 20, 1);
    const b = liveFrame(IDLE_STATE, 20, 2);
    expect(a.dots.length).toBeLessThanOrEqual(40);
    expect(positions(a)).not.toEqual(positions(b));
  });
});

describe("morphFrame", () => {
  it("is the target's live frame when no transition runs", () => {
    const m = morph(null, "searching");
    expect(morphProgress(m, 5)).toBe(1);
    expect(morphFrame(m, 20, 2.5)).toEqual(liveFrame("searching", 20, 2.5));
  });

  it("is the target's live frame once the transition has ended", () => {
    const m = morph("working", "shaping");
    const t = m.start + MORPH_S + 0.01;
    expect(morphFrame(m, 20, t)).toEqual(liveFrame("shaping", 20, t));
  });

  it("an instant swap (duration 0, reduce motion) never transitions", () => {
    const m = { ...morph("working", "shaping"), duration: 0 };
    expect(morphProgress(m, m.start)).toBe(1);
  });

  // Every pair of very different dot counts, both ways: 9 (connecting) ↔ 208 (composing),
  // 21 (working) ↔ 54 (searching), 18 (shaping) ↔ the resting ring.
  const PAIRS: [OrbState, OrbState][] = [
    ["connecting", "composing"],
    ["composing", "connecting"],
    ["working", "searching"],
    ["shaping", IDLE_STATE],
    [IDLE_STATE, "working"],
  ];

  for (const style of MORPH_STYLES) {
    for (const [from, to] of PAIRS) {
      it(`${style}: ${from} → ${to} leaves from the old frame and lands on the new one`, () => {
        for (const dir of [1, -1] as const) {
          const m = morph(from, to, style, dir);
          // Start: exactly the frame that was on screen (dots born at a shared spot are invisible).
          expect(positions(morphFrame(m, 20, m.start))).toEqual(positions(liveFrame(from, 20, m.start)));
          // Landing: exactly the target's frame at the end instant — no jump at the hand-off.
          const end = m.start + MORPH_S;
          expect(positions(morphFrame(m, 20, end - 1e-9))).toEqual(positions(liveFrame(to, 20, end)));
        }
      });
    }
  }

  it("keeps every dot finite and on the canvas all along, in every style", () => {
    for (const style of MORPH_STYLES) {
      for (const [from, to] of PAIRS) {
        const m = morph(from, to, style, -1);
        for (let i = 0; i <= 20; i++) {
          const f = morphFrame(m, 20, m.start + (i / 20) * MORPH_S);
          for (const d of f.dots) {
            expect(Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.r)).toBe(true);
            expect(d.x).toBeGreaterThanOrEqual(0);
            expect(d.x).toBeLessThanOrEqual(20);
            expect(d.y).toBeGreaterThanOrEqual(0);
            expect(d.y).toBeLessThanOrEqual(20);
          }
        }
      }
    }
  });

  it("actually moves the dots mid-flight (not a cross-fade)", () => {
    const m = morph("working", "searching", "sweep");
    const mid = morphFrame(m, 20, m.start + MORPH_S * 0.5);
    const from = new Set(positions(liveFrame("working", 20, m.start)));
    const to = new Set(positions(liveFrame("searching", 20, m.start + MORPH_S)));
    const inBetween = positions(mid).filter((p) => !from.has(p) && !to.has(p));
    expect(inBetween.length).toBeGreaterThan(mid.dots.length / 2);
  });

  it("does not repeat itself: two directions travel differently", () => {
    const a = morphFrame(morph("working", "searching", "twist", 1), 20, 3 + MORPH_S * 0.4);
    const b = morphFrame(morph("working", "searching", "twist", -1), 20, 3 + MORPH_S * 0.4);
    expect(positions(a)).not.toEqual(positions(b));
  });
});

describe("pickMorphStyle", () => {
  it("never picks the previous style again", () => {
    for (const prev of MORPH_STYLES)
      for (let i = 0; i < 50; i++) expect(pickMorphStyle(prev, i / 50).style).not.toBe(prev);
  });

  it("reaches every other style and both directions", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const { style, dir } = pickMorphStyle("sweep", i / 200);
      seen.add(`${style}/${dir}`);
    }
    for (const s of MORPH_STYLES.filter((x) => x !== "sweep")) {
      expect(seen.has(`${s}/1`)).toBe(true);
      expect(seen.has(`${s}/-1`)).toBe(true);
    }
  });

  it("tolerates a random number at the edges", () => {
    expect(MORPH_STYLES).toContain(pickMorphStyle(null, 0).style);
    expect(MORPH_STYLES).toContain(pickMorphStyle(null, 1).style);
  });
});

// The activity orb's geometry: the per-state tuning over the thinking-orbs presets, and the
// MORPH between two shapes — the dots of the old shape fly, each on its own path, to the places
// of the dots of the new one. Pure math over (state, size, time) — no canvas, no clock, no
// React — so it is tested numerically.
//
// Why a particle morph and not the first version's "pinch" (contract + one full turn + spring,
// 0.85 s): the pinch hid the change behind a spin that was always the same, in the same
// direction — Alexandre (2026-11-30) wanted to SEE one shape turn into the next, quicker, and
// not the same move every time. So:
//   - the old shape's frame at the start and the new shape's frame at the END of the transition
//     are two point sets; every dot of one is paired with a dot of the other (by angle around
//     the centre, so the travel stays short and reads as a reshaping, not a shuffle);
//   - a set with fewer dots splits (extra dots fade in as they leave a shared spot) or merges
//     (they fade out as they reach one), so dot counts may differ freely;
//   - each transition picks one of a few STYLES (how the dots travel and in which order) and a
//     direction, never the same style twice in a row → the morph does not repeat itself;
//   - landing on the new shape's frame at the instant the transition ends makes the hand-off
//     to the live animation seamless.
import { MODE_FRAMES, angleDelta, finalizeFrame, hashD, resolvePreset, scaleRadii } from "thinking-orbs";
import type { Dot, Line, ModeFrame, ModeOpts, OrbFrame, OrbSize, OrbState } from "thinking-orbs";

// ---------------------------------------------------------------------------
// 1. Per-state tuning on top of the library presets
// ---------------------------------------------------------------------------

interface Tune {
  /** Multiplier on the preset's speed. */
  speed?: number;
  /** Multiplier on every dot radius. */
  dotSize?: number;
  /** Raw engine options merged over the preset (counts are set exactly, not scaled). */
  opts?: ModeOpts;
}

/** Speed / dot-size / density retouches per state.
 *  - `working` = the "Thinking…" state, thinned out on 2026-11-30 (the 39-dot cloud read busy
 *    at 16-20 px): 5 dots per orbit path instead of 10, 2 moving particles per orbit instead
 *    of 3 → 21 dots — and a touch faster (×1.35 → ×1.55 the preset) so the thinner cloud
 *    still reads as busy.
 *  - `shaping` (Edit / Write) runs faster so its shape change actually reads at 16-20 px.
 *  - `breathing` is the RESTING orb (an agent stopped on a state, see {@link IDLE_STATE}): one
 *    lane of 8 round dots instead of the preset's 120-dot double ring (unreadable at 16 px),
 *    slowed right down — it lives, it does not work. */
export const TUNE: Partial<Record<OrbState, Tune>> = {
  working: { speed: 1.55, dotSize: 1.3, opts: { ghostN: 5, particles: 2 } },
  shaping: { speed: 1.6 },
  breathing: { speed: 0.4, dotSize: 1.9, opts: { lanes: 1, segs: 8 } },
};

/** The shape of an orb whose agent stopped on a state (the sidebar's paused row): a slow
 *  breathing ring instead of the last shape frozen. */
export const IDLE_STATE: OrbState = "breathing";

interface Tuned {
  fn: ModeFrame;
  opts: ModeOpts;
  speed: number;
}
const tunedCache = new Map<string, Tuned>();

function tuned(state: OrbState, size: OrbSize): Tuned {
  const key = `${state}@${size}`;
  let r = tunedCache.get(key);
  if (!r) {
    const p = resolvePreset(state, size);
    const tu = TUNE[state] ?? {};
    let opts = tu.dotSize ? scaleRadii(p.opts, tu.dotSize) : p.opts;
    if (tu.opts) opts = { ...opts, ...tu.opts };
    r = { fn: MODE_FRAMES[p.mode], opts, speed: p.speed * (tu.speed ?? 1) };
    tunedCache.set(key, r);
  }
  return r;
}

/** One state's frame at `t` — seconds of the SHARED clock, before the state's own speed. */
export function liveFrame(state: OrbState, size: OrbSize, t: number): OrbFrame {
  const r = tuned(state, size);
  return r.fn(size, t * r.speed, r.opts);
}

// ---------------------------------------------------------------------------
// 2. The morph
// ---------------------------------------------------------------------------

/** Transition length (s). The pinch took 0.85 s and read slow; a morph shows its change all
 *  along, so it can be shorter. */
export const MORPH_S = 0.6;
/** When (0..1 of the transition) the words beside the orb change: mid-flight, when the dots
 *  are as far from the old shape as from the new one. */
export const SWAP = 0.5;
/** The latest a dot may leave (0..1 of the transition): the order dots leave in is what each
 *  style "draws" (a sweep, centre first, rim first, at random). */
export const STAGGER = 0.24;

/** How the dots travel from the old shape to the new one. */
export const MORPH_STYLES = ["sweep", "bloom", "gather", "scatter", "twist"] as const;
export type MorphStyle = (typeof MORPH_STYLES)[number];

/** A transition in flight (or done): `from` → `to`, started at `start` (shared-clock seconds),
 *  lasting `duration` s (0 = an instant swap, e.g. under "reduce motion"). `from === null`
 *  means no transition — the orb simply shows `to`. */
export interface Morph {
  from: OrbState | null;
  to: OrbState;
  start: number;
  duration: number;
  style: MorphStyle;
  /** The way the dots turn while they travel: +1 / -1. */
  dir: 1 | -1;
}

/** The style + direction of the next transition, from a random number in [0, 1): never the
 *  previous style again, the direction a coin toss. Pure (the caller owns the randomness). */
export function pickMorphStyle(prev: MorphStyle | null, rnd: number): { style: MorphStyle; dir: 1 | -1 } {
  const pool = MORPH_STYLES.filter((s) => s !== prev);
  const u = Math.min(0.999999, Math.max(0, rnd)) * pool.length;
  const i = Math.floor(u);
  return { style: pool[i], dir: u - i < 0.5 ? 1 : -1 };
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (a: number, b: number, x: number) => {
  const u = clamp01((x - a) / (b - a));
  return u * u * (3 - 2 * u);
};
/** Each dot's own progress: off at once, settling softly. An in-out curve sat still for the
 *  first fifth of the transition and read as lag; landing with zero speed keeps the hand-off
 *  to the live animation smooth. */
const ease = (q: number) => 1 - (1 - q) * (1 - q) * (1 - 0.35 * q);
const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
const TAU = Math.PI * 2;

/** Transition progress (0..1) at `t`; 1 when there is no transition. */
export function morphProgress(m: Morph, t: number): number {
  if (!m.from || m.duration <= 0) return 1;
  return clamp01((t - m.start) / m.duration);
}

/** One travelling dot: where it leaves from, where it lands, and how it gets there. */
interface Particle {
  a: Dot;
  b: Dot;
  /** Polar coordinates around the centre, at both ends. */
  thA: number;
  rhoA: number;
  rhoB: number;
  /** Signed angle travelled (radians): exactly from the old place to the new one. */
  dTh: number;
  /** The style's lean (radians) mid-flight, gone on landing. */
  swirl: number;
  /** When it leaves (0..STAGGER). */
  delay: number;
  /** 0: a dot of both shapes · 1: born at a shared spot (fades in) · 2: dies into one. */
  kind: 0 | 1 | 2;
  /** Per-dot randomness (deterministic). */
  h1: number;
  h2: number;
}

interface Plan {
  particles: Particle[];
  linesA: Line[];
  linesB: Line[];
  /** The canvas half-size: the radius no dot may fly past. */
  edge: number;
}

const plans = new WeakMap<Morph, Map<number, Plan>>();

function polar(d: Dot, c: number): { th: number; rho: number } {
  return { th: Math.atan2(d.y - c, d.x - c), rho: Math.hypot(d.x - c, d.y - c) };
}

function buildPlan(m: Morph, size: OrbSize): Plan {
  const c = size / 2;
  const A = liveFrame(m.from as OrbState, size, m.start);
  const B = liveFrame(m.to, size, m.start + m.duration);
  const pa = A.dots.map((d) => ({ d, ...polar(d, c) })).sort((x, y) => x.th - y.th);
  const pb = B.dots.map((d) => ({ d, ...polar(d, c) })).sort((x, y) => x.th - y.th);
  const nA = pa.length;
  const nB = pb.length;
  const n = Math.max(nA, nB);
  const R = size * 0.41; // the presets' outer radius (≈ size/2 × 0.82)
  // A random phase in the pairing turns the whole set a little — the sign follows `dir`.
  const seed = hashD(m.start * 7.31, size);
  const shift = Math.round(seed * 0.12 * nB) * m.dir;
  const particles: Particle[] = [];
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  for (let k = 0; k < n && nA > 0 && nB > 0; k++) {
    const i = Math.min(nA - 1, Math.floor(((k + 0.5) * nA) / n));
    const j = (((Math.min(nB - 1, Math.floor(((k + 0.5) * nB) / n)) + shift) % nB) + nB) % nB;
    const kind: 0 | 1 | 2 = !usedA.has(i) ? (!usedB.has(j) ? 0 : 2) : 1;
    usedA.add(i);
    usedB.add(j);
    const a = pa[i];
    const b = pb[j];
    const h1 = hashD(k * 1.37 + seed * 11, 3.1);
    const h2 = hashD(k * 2.71 + seed * 5, 7.7);
    const rhoMean = (a.rho + b.rho) / 2 / R;
    let swirl = 0;
    let delay = 0;
    const sweepPos = (((a.th + Math.PI) / TAU) * m.dir + 1) % 1;
    switch (m.style) {
      case "sweep": // a wave runs around the orb; each dot leans the same way as it goes
        swirl = m.dir * 0.55;
        delay = STAGGER * sweepPos;
        break;
      case "bloom": // the centre leaves first and everything puffs outward on the way
        swirl = m.dir * 0.3;
        delay = STAGGER * clamp01(a.rho / R);
        break;
      case "gather": // the rim leaves first, dots fall toward the centre then open again
        swirl = m.dir * 0.9;
        delay = STAGGER * (1 - clamp01(a.rho / R));
        break;
      case "scatter": // each dot on its own, wandering off its straight path
        swirl = (h2 * 2 - 1) * 1.1;
        delay = STAGGER * h1;
        break;
      case "twist": // inside turns one way, outside the other
        swirl = m.dir * (rhoMean * 2 - 1) * 1.6;
        delay = STAGGER * (1 - sweepPos);
        break;
    }
    particles.push({
      a: a.d,
      b: b.d,
      thA: a.th,
      rhoA: a.rho,
      rhoB: b.rho,
      dTh: angleDelta(b.th, a.th), // (a, b) → wrap(a − b): the way from A to B
      swirl,
      delay,
      kind,
      h1,
      h2,
    });
  }
  return { particles, linesA: A.lines, linesB: B.lines, edge: c };
}

function planFor(m: Morph, size: OrbSize): Plan {
  let bySize = plans.get(m);
  if (!bySize) {
    bySize = new Map();
    plans.set(m, bySize);
  }
  let p = bySize.get(size);
  if (!p) {
    p = buildPlan(m, size);
    bySize.set(size, p);
  }
  return p;
}

/** The radius of a dot in flight at its own progress `e`, for the style's path. */
function flightRho(style: MorphStyle, pt: Particle, e: number, edge: number): number {
  const base = lerp(pt.rhoA, pt.rhoB, e);
  const arc = Math.sin(Math.PI * e);
  switch (style) {
    case "bloom":
      return base + (edge * 0.94 - base) * 0.5 * arc;
    case "gather":
      return base * (1 - 0.72 * arc);
    case "scatter":
      return Math.min(edge * 0.94, Math.max(0, base + (pt.h1 * 2 - 1) * edge * 0.32 * arc));
    default:
      return base;
  }
}

/** The frame to paint at `t` (shared-clock seconds) for a possibly-transitioning orb. */
export function morphFrame(m: Morph, size: OrbSize, t: number): OrbFrame {
  const p = morphProgress(m, t);
  if (!m.from || p >= 1) return liveFrame(m.to, size, t);
  const plan = planFor(m, size);
  const c = size / 2;
  const dots: Dot[] = [];
  for (const pt of plan.particles) {
    const q = clamp01((p - pt.delay) / (1 - STAGGER));
    const e = ease(q);
    // The lean bends the path and is back to zero on landing: every dot lands exactly on its
    // place in the new shape, so the hand-off to the live animation has no jump.
    const th = pt.thA + pt.dTh * e + pt.swirl * Math.sin(Math.PI * e);
    const rho = flightRho(m.style, pt, e, plan.edge);
    let a = lerp(pt.a.a ?? 1, pt.b.a ?? 1, e);
    if (pt.kind === 1) a *= smooth(0, 0.4, e);
    else if (pt.kind === 2) a *= 1 - smooth(0.6, 1, e);
    if (a <= 0.003) continue;
    // A dot in flight is drawn a touch larger: the motion reads as a stream, not a blur.
    const lift = 1 + 0.18 * Math.sin(Math.PI * e);
    dots.push({
      x: c + rho * Math.cos(th),
      y: c + rho * Math.sin(th),
      z: lerp(pt.a.z, pt.b.z, e),
      r: lerp(pt.a.r, pt.b.r, e) * lift,
      white: lerp(pt.a.white, pt.b.white, e),
      a,
    });
  }
  // Edges (the `connecting` web) let go early and are drawn again once the nodes have landed.
  const outA = 1 - smooth(0, 0.3, p);
  const inB = smooth(0.82, 1, p);
  const lines: Line[] = [];
  if (outA > 0) for (const l of plan.linesA) lines.push({ ...l, a: (l.a ?? 1) * outA });
  if (inB > 0) for (const l of plan.linesB) lines.push({ ...l, a: (l.a ?? 1) * inB });
  return finalizeFrame(dots, lines, 0.3);
}

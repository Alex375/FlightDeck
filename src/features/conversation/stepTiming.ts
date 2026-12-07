// The measures the Instrument thread layout draws — pure, so they are pinned by tests:
//   - a run's TIME AXIS (first step's start → the latest end, "now" for a running step), on
//     which each step is a bar (where it started, how long it took);
//   - the part of a bar the step spent WAITING on the user's permission;
//   - a turn's TRACE: where its time went — the model (thinking / writing), the tools, the
//     user (permission waits) — as consecutive segments of one window;
//   - the height of a folded step's tick in the "Work" fold (longer step, taller tick).
// Everything here is wall-clock ms as the front measured it (toolStartedAt / toolDurations /
// permissionWaits / mainToolCalls); nothing is known for a step hydrated from disk, so it draws
// nothing.

/** A closed span of wall-clock ms. */
export interface Span {
  start: number;
  end: number;
}

/** One step's timing as the store knows it. */
export interface StepTime {
  /** When its tool_use appeared (null: never seen live, e.g. hydrated from disk). */
  start: number | null;
  /** Its frozen duration once its result landed (null: still running / unknown). */
  durationMs: number | null;
  /** Still running (part of the live turn, no result yet). */
  running: boolean;
}

/** The shortest axis drawn: a run of instant steps still reads as bars, not as a hairline. */
export const MIN_AXIS_MS = 300;

/** Where a step ends on the axis: its result, "now" while it runs, its start when unknown. */
export function stepEnd(step: StepTime, now: number): number | null {
  if (step.start == null) return null;
  if (step.durationMs != null) return step.start + step.durationMs;
  return step.running ? Math.max(step.start, now) : step.start;
}

/** A run's time axis, or null when none of its steps was timed. Pure. */
export function runAxis(steps: readonly StepTime[], now: number): Span | null {
  let start = Infinity;
  let end = -Infinity;
  for (const s of steps) {
    const e = stepEnd(s, now);
    if (s.start == null || e == null) continue;
    start = Math.min(start, s.start);
    end = Math.max(end, e);
  }
  if (!Number.isFinite(start)) return null;
  return { start, end: Math.max(end, start + MIN_AXIS_MS) };
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** A step's bar on its run's axis, in % of the axis (left, width). Null: nothing to draw. */
export function barGeometry(step: StepTime, axis: Span, now: number): { left: number; width: number } | null {
  const e = stepEnd(step, now);
  if (step.start == null || e == null) return null;
  const span = axis.end - axis.start;
  const left = clamp(((step.start - axis.start) / span) * 100, 0, 100);
  const width = clamp(((e - step.start) / span) * 100, 0, 100 - left);
  return { left, width };
}

/** The part of a step's OWN bar spent waiting on the user, in % of that bar. Null when it
 *  never waited (or nothing of the wait falls inside the bar). */
export function waitInBar(
  step: StepTime,
  wait: { from: number; to: number | null } | undefined,
  now: number,
): { left: number; width: number } | null {
  const e = stepEnd(step, now);
  if (!wait || step.start == null || e == null || e <= step.start) return null;
  const from = clamp(wait.from, step.start, e);
  const to = clamp(wait.to ?? now, step.start, e);
  if (to <= from) return null;
  const span = e - step.start;
  return { left: ((from - step.start) / span) * 100, width: ((to - from) / span) * 100 };
}

export type TraceKind = "model" | "tool" | "wait";

export interface TraceSegment {
  kind: TraceKind;
  start: number;
  end: number;
}

/** Where a turn's time went, over `window`: the user's permission waits first (the turn was
 *  blocked on them), then the tools (overlapping calls count once), the model everything
 *  else. Consecutive same-kind pieces merge. Pure. */
export function turnTrace(window: Span, tools: readonly Span[], waits: readonly Span[]): TraceSegment[] {
  if (window.end <= window.start) return [];
  const clip = (s: Span): Span | null => {
    const start = Math.max(window.start, s.start);
    const end = Math.min(window.end, s.end);
    return end > start ? { start, end } : null;
  };
  const t = tools.map(clip).filter((s): s is Span => s != null);
  const w = waits.map(clip).filter((s): s is Span => s != null);
  const cuts = new Set<number>([window.start, window.end]);
  for (const s of [...t, ...w]) {
    cuts.add(s.start);
    cuts.add(s.end);
  }
  const points = [...cuts].sort((a, b) => a - b);
  const inside = (list: Span[], a: number, b: number) => list.some((s) => s.start <= a && s.end >= b);
  const out: TraceSegment[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (b <= a) continue;
    const kind: TraceKind = inside(w, a, b) ? "wait" : inside(t, a, b) ? "tool" : "model";
    const last = out[out.length - 1];
    if (last && last.kind === kind && last.end === a) last.end = b;
    else out.push({ kind, start: a, end: b });
  }
  return out;
}

/** A main-thread tool call as the trace reads it (`SessionEntry.mainToolCalls`): when it started
 *  (or reached us), and whether its span is known. */
export interface TracedCall {
  at: number;
  timed: boolean;
}

/** The parts of `span` that lie inside any of `within` (overlapping pieces may repeat). Pure. */
export function spansInside(span: Span, within: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of within) {
    const start = Math.max(span.start, s.start);
    const end = Math.min(span.end, s.end);
    if (end > start) out.push({ start, end });
  }
  return out;
}

/**
 * A turn's trace over `window`, from the session's timings (see {@link turnTrace}):
 *  - the tools are the MAIN thread's calls (`calls` — a sub-agent's work is not the turn's: a
 *    foreground one's calls sit inside its Agent call, a background one's run beside the turn);
 *    one without a frozen duration runs to the window's end while it still grows (`live`), and
 *    counts as instant once it settled (it never finished: an interrupt, a dead process);
 *  - a wait holds the turn when its call is a main-thread one, or inside a main-thread call (a
 *    foreground sub-agent's prompt holds its Agent call); a background agent's does not;
 *  - `null` when a main-thread call of the window has an unknown span (it, or its result,
 *    reached us replayed): its time would read as the model's — nothing is drawn instead.
 * Pure.
 */
export function turnTraceOf(
  window: Span,
  calls: Readonly<Record<string, TracedCall>>,
  durations: Readonly<Record<string, number>>,
  waits: Readonly<Record<string, { from: number; to: number | null }>>,
  live: boolean,
): TraceSegment[] | null {
  if (window.end <= window.start) return [];
  const tools: Span[] = [];
  for (const [id, c] of Object.entries(calls)) {
    if (c.at < window.start || c.at > window.end) continue;
    if (!c.timed) return null;
    const d = durations[id];
    tools.push({ start: c.at, end: d != null ? c.at + d : live ? window.end : c.at });
  }
  const blocked: Span[] = [];
  for (const [id, w] of Object.entries(waits)) {
    if (w.from > window.end || (w.to != null && w.to < window.start)) continue;
    const span = { start: w.from, end: w.to ?? window.end };
    if (calls[id]) blocked.push(span);
    else blocked.push(...spansInside(span, tools));
  }
  return turnTrace(window, tools, blocked);
}

/** A folded step's tick height (px) in the "Work" fold: 3 px for an instant step, up to 14 px
 *  — on a log scale, so a 10 s build does not flatten every 200 ms read. Pure. */
export function tickHeight(durationMs: number | null): number {
  if (durationMs == null || !(durationMs > 0)) return 3;
  return Math.round(Math.min(14, 3 + 2.6 * Math.log(1 + (durationMs / 1000) * 3)));
}

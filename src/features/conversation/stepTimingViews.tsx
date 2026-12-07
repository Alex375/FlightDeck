// The Instrument layout's measures, drawn (the math is in ./stepTiming, pinned by tests):
//   - <RunAxisScope> gives a run of steps its time axis, ticking while one of them runs;
//   - <StepBar> is one step on that axis, with the part it waited on the user in amber;
//   - <WorkTicks> is one tick per folded step in the "Work" fold, taller for a longer step;
//   - <TurnTrace> is where a turn's time went: model, tools, waiting on the user.
// Plus the thread-layout context, so these only render where the layout asks for them.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useConversationStore } from "../../store/conversationStore";
import type { ThreadLayout } from "../../store/display";
import { fmtDuration } from "../../agent/subagentMeta";
import { Tooltip } from "../../ui/Tooltip";
import {
  barGeometry,
  runAxis,
  tickHeight,
  turnTraceOf,
  waitInBar,
  type Span,
  type StepTime,
  type TraceKind,
} from "./stepTiming";

/** The layout of the thread a component renders in (Classic anywhere off the main thread). */
export const ThreadLayoutContext = createContext<ThreadLayout>("classic");
export const useLayout = (): ThreadLayout => useContext(ThreadLayoutContext);

/** A clock that only ticks while `active` (a running step, a live turn): a settled run costs no
 *  timer at all. */
function useTicking(active: boolean, periodMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), periodMs);
    return () => clearInterval(t);
  }, [active, periodMs]);
  return now;
}

/** Each step's timing from the store, in one shallow subscription. A step runs while it belongs
 *  to the live turn (`active`), the session is busy, and its result has not landed — or while it
 *  waits on the user's permission. */
export function useStepTimes(session: string, ids: readonly string[], active: boolean): StepTime[] {
  const raw = useConversationStore(
    useShallow((s) => {
      const e = s.sessions[session];
      const out: (number | boolean | null)[] = [e?.state?.busy ?? false];
      for (const id of ids) {
        const w = e?.permissionWaits[id];
        out.push(e?.toolStartedAt[id] ?? null, e?.toolDurations[id] ?? null, !!e?.toolResults[id], !!w && w.to == null);
      }
      return out;
    }),
  );
  return useMemo(() => {
    const busy = raw[0] === true;
    const times: StepTime[] = [];
    for (let i = 0; i < ids.length; i++) {
      const start = raw[1 + i * 4] as number | null;
      const durationMs = raw[2 + i * 4] as number | null;
      const hasResult = raw[3 + i * 4] === true;
      // In flight: part of the live turn while the session works — or waiting on the user's
      // permission, which holds the turn (and drops `active`: the round is shown unfolded).
      const waiting = raw[4 + i * 4] === true;
      times.push({ start, durationMs, running: !hasResult && start != null && ((active && busy) || waiting) });
    }
    return times;
  }, [raw, ids, active]);
}

interface AxisValue {
  axis: Span | null;
  now: number;
}
const RunAxisContext = createContext<AxisValue | null>(null);

/** Gives the steps rendered below their run's time axis. Ticks ~4×/s while a step runs. */
export function RunAxisScope({
  session,
  ids,
  active,
  children,
}: {
  session: string;
  ids: readonly string[];
  active: boolean;
  children: ReactNode;
}) {
  const times = useStepTimes(session, ids, active);
  const running = times.some((t) => t.running);
  const now = useTicking(running, 250);
  const value = useMemo(() => ({ axis: runAxis(times, now), now }), [times, now]);
  return <RunAxisContext.Provider value={value}>{children}</RunAxisContext.Provider>;
}

/** One step on its run's time axis: where it started, how long it ran (hatched while it runs),
 *  and in amber the part it spent waiting on the user's permission. Nothing off a timed run. */
export function StepBar({ session, toolUseId, active }: { session: string; toolUseId: string; active: boolean }) {
  const ctx = useContext(RunAxisContext);
  const ids = useMemo(() => [toolUseId], [toolUseId]);
  const [time] = useStepTimes(session, ids, active);
  const wait = useConversationStore((s) => s.sessions[session]?.permissionWaits[toolUseId]);
  if (!ctx?.axis || !time) return null;
  const g = barGeometry(time, ctx.axis, ctx.now);
  if (!g) return null;
  const w = waitInBar(time, wait, ctx.now);
  return (
    <span className="cv-wf" aria-hidden="true">
      <i className="cv-wf-bar" data-run={time.running ? "" : undefined} style={{ left: `${g.left}%`, width: `${g.width}%` }}>
        {w ? <i className="cv-wf-wait" style={{ left: `${w.left}%`, width: `${w.width}%` }} /> : null}
      </i>
    </span>
  );
}

/** The most ticks a fold header draws; past it, consecutive steps share a tick (its tallest). */
const MAX_TICKS = 36;

/** One tick per folded step, taller for a longer one — the fold's shape at a glance. */
export function WorkTicks({ session, ids }: { session: string; ids: readonly string[] }) {
  const durations = useConversationStore(
    useShallow((s) => ids.map((id) => s.sessions[session]?.toolDurations[id] ?? null)),
  );
  const heights = useMemo(() => {
    const h = durations.map(tickHeight);
    if (h.length <= MAX_TICKS) return h;
    const per = Math.ceil(h.length / MAX_TICKS);
    const out: number[] = [];
    for (let i = 0; i < h.length; i += per) out.push(Math.max(...h.slice(i, i + per)));
    return out;
  }, [durations]);
  // The ticks there at mount are history; the ones after it just landed in the fold (they grow in).
  const initial = useRef(heights.length);
  if (heights.length === 0) return null;
  return (
    <span className="cv-work-ticks" aria-hidden="true">
      {heights.map((px, i) => (
        <i key={i} style={{ height: px }} data-new={i >= initial.current ? "" : undefined} />
      ))}
    </span>
  );
}

const TRACE_LABEL: Record<TraceKind, string> = {
  model: "Claude thinking / writing",
  tool: "Tools",
  wait: "Waiting on you",
};

/**
 * Where a turn's time went, from `from` to `to` (`null`: still going — it grows live): the
 * model's time (thinking, writing), the main thread's tools' (overlapping calls count once), and
 * the time it waited on the user's permission (see `turnTraceOf`). Read from the session's main
 * tool calls and permission waits, which a stream stop keeps — so a finished run's footer still
 * draws it then. Nothing is drawn when its timing is unknown: a turn this window never saw live
 * (hydrated from disk), or one whose calls reached us replayed after a remote link dropped.
 */
export function TurnTrace({ session, from, to }: { session: string; from: number; to: number | null }) {
  const live = to == null;
  const now = useTicking(live, 1000);
  const calls = useConversationStore((s) => s.sessions[session]?.mainToolCalls);
  const durations = useConversationStore((s) => s.sessions[session]?.toolDurations);
  const waits = useConversationStore((s) => s.sessions[session]?.permissionWaits);
  const end = to ?? now;
  const segments = useMemo(() => {
    if (!calls || !durations || !waits) return [];
    return turnTraceOf({ start: from, end }, calls, durations, waits, live) ?? [];
  }, [calls, durations, waits, from, end, live]);
  if (segments.length === 0) return null;
  const span = end - from;
  const totals: Record<TraceKind, number> = { model: 0, tool: 0, wait: 0 };
  for (const s of segments) totals[s.kind] += s.end - s.start;
  const summary = (["model", "tool", "wait"] as const)
    .filter((k) => totals[k] >= 500)
    .map((k) => `${TRACE_LABEL[k]} ${fmtDuration(totals[k])}`)
    .join(" · ");
  return (
    <Tooltip content={summary || "Where the time went"} label={summary || "Where the time went"} className="cv-trace-tip">
      <span className="cv-trace" data-live={live ? "" : undefined}>
        {segments.map((s, i) => (
          <i
            key={i}
            className={"cv-trace-" + s.kind}
            style={{ left: `${((s.start - from) / span) * 100}%`, width: `${((s.end - s.start) / span) * 100}%` }}
          />
        ))}
      </span>
    </Tooltip>
  );
}

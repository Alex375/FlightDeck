// The background-task registry: the UI-side mirror of the core's per-session
// `BackgroundTask` map (the socle — see `supervisor::assembler`). The core emits a
// FULL cumulative snapshot of a task on every `session_task` event, so applying one
// is a replace-by-`task_id`, never a patch-merge.
//
// Keyed by a conversation's STABLE id (the event router maps the live handle →
// stable id before calling in), exactly like `conversationStore`. This is a dumb
// data store: the sub-agent / Bash-bg / Monitor / workflow DISPLAY layers read from
// it; no rendering logic lives here (socle/UI separation).

import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { BackgroundTask, JsonValue } from "../ipc/client";
import { launchAgentId } from "../agent/subagentMeta";

/** Field-wise equality (everything but the immutable `task_id`), so a duplicated
 *  snapshot — Tauri delivery is at-least-once — is a no-op instead of a re-render. EVERY
 *  field counts: a snapshot that moves only the deadline (a command's limit settled by its
 *  late input or its own note) or the stop cause was dropped as a duplicate, leaving the
 *  time-left chip on the old figure. */
function taskEqual(a: BackgroundTask, b: BackgroundTask): boolean {
  return (
    a.kind === b.kind &&
    a.tool_use_id === b.tool_use_id &&
    a.label === b.label &&
    a.command === b.command &&
    a.subagent_type === b.subagent_type &&
    a.model === b.model &&
    a.agent_id === b.agent_id &&
    a.status === b.status &&
    a.progress === b.progress &&
    a.tokens === b.tokens &&
    a.tool_uses === b.tool_uses &&
    a.duration_ms === b.duration_ms &&
    a.summary === b.summary &&
    a.output_file === b.output_file &&
    a.woken_by === b.woken_by &&
    a.backgrounded === b.backgrounded &&
    a.ambient === b.ambient &&
    a.owned_by_subagent === b.owned_by_subagent &&
    a.time_limit_ms === b.time_limit_ms &&
    a.deadline_at_ms === b.deadline_at_ms &&
    a.stop_cause === b.stop_cause &&
    (a.started_at_ms ?? null) === (b.started_at_ms ?? null)
  );
}

/**
 * Is this task background WORK in progress — the one test behind every "in the background"
 * count, bar and badge, and the green `backgrounding` state?
 *
 * Not every task the CLI registers is: it also tracks a FOREGROUND sub-agent and a foreground
 * `Bash` past ~2 s (`backgrounded: false` — its tool call is blocking on it, the turn is busy
 * anyway), and housekeeping it asks hosts to keep out of activity indicators (`ambient`:
 * memory consolidation, auto-mode scan…). Counting those showed phantom "Bash" rows and could
 * hold a finished conversation green with no "done" notification. `backgrounded: null` (no
 * word from the CLI: a Workflow, an older binary) counts, as before the flag existed.
 */
export function isBackgroundActivity(t: BackgroundTask): boolean {
  return t.status === "running" && t.backgrounded !== false && !t.ambient;
}

interface BackgroundTasksState {
  /** convId → (task_id → latest cumulative snapshot). */
  sessions: Record<string, Record<string, BackgroundTask>>;
  /** convId → (task_id → when this task was FIRST seen). The wire carries no start time;
   *  this is what "working since" counts from (see {@link useBackgroundWorkSince}). `null` =
   *  first seen in a remote reattach REPLAY: it started at some moment this Mac never saw, so
   *  its start is UNKNOWN — never the moment the replay happened to re-deliver it, and never
   *  re-stamped by a later live snapshot either. */
  firstSeen: Record<string, Record<string, number | null>>;
  /** Apply a `session_task` snapshot (replace by `task_id`). `replay`: the snapshot comes from
   *  a remote reattach replay (history) — see `firstSeen`. */
  applyTask: (session: string, task: BackgroundTask, opts?: { replay?: boolean }) => void;
  /**
   * The session's process ended: reconcile any task still marked `running` to
   * `stopped`. The terminal `task_*` event can be missed when the whole session
   * exits (or is stopped), which would otherwise leave a "running" task lingering —
   * showing as live in the FlightDeck badge / status of a conversation that's off.
   */
  endSession: (session: string) => void;
  /** Forget a conversation's tasks (its conversation was deleted). */
  dropSession: (session: string) => void;
  /** Forget everything (wipe-all). */
  clear: () => void;
}

export const useBackgroundTasksStore = create<BackgroundTasksState>((set) => ({
  sessions: {},
  firstSeen: {},

  applyTask: (session, task, opts) =>
    set((s) => {
      const cur = s.sessions[session] ?? {};
      const prev = cur[task.task_id];
      if (prev && taskEqual(prev, task)) return s; // idempotent re-delivery
      // When the work started — what the sidebar's "working since" counter reads (the turn
      // that launched it is a moving target: a follow-up turn restarts that clock while the
      // same work keeps running). The stream's own date wins (`started_at_ms`, the line that
      // acknowledged the task, by the producing machine's clock): exact even for a task first
      // met in a remote reattach replay, minutes after it started. Until that date is in, the
      // first snapshot's arrival — or "start unknown" (`null`) for one first met in a replay,
      // never the replay's moment. Stamped once; only the stream's own, EARLIER, date moves it.
      const seen = s.firstSeen[session] ?? {};
      const stamped = task.task_id in seen ? seen[task.task_id] : undefined;
      const dated = task.started_at_ms ?? null;
      const at =
        stamped === undefined
          ? (dated ?? (opts?.replay ? null : Date.now()))
          : dated != null && (stamped == null || dated < stamped)
            ? dated
            : stamped;
      const firstSeen =
        at === stamped ? s.firstSeen : { ...s.firstSeen, [session]: { ...seen, [task.task_id]: at } };
      return {
        sessions: { ...s.sessions, [session]: { ...cur, [task.task_id]: task } },
        firstSeen,
      };
    }),

  endSession: (session) =>
    set((s) => {
      const cur = s.sessions[session];
      if (!cur) return s;
      let changed = false;
      const next: Record<string, BackgroundTask> = {};
      for (const [id, t] of Object.entries(cur)) {
        if (t.status === "running") {
          next[id] = { ...t, status: "stopped" };
          changed = true;
        } else {
          next[id] = t;
        }
      }
      if (!changed) return s;
      return { sessions: { ...s.sessions, [session]: next } };
    }),

  dropSession: (session) =>
    set((s) => {
      if (!s.sessions[session]) return s;
      const next = { ...s.sessions };
      delete next[session];
      const seen = { ...s.firstSeen };
      delete seen[session];
      return { sessions: next, firstSeen: seen };
    }),

  clear: () => set({ sessions: {}, firstSeen: {} }),
}));

// ---- Selector hooks --------------------------------------------------------

const EMPTY_TASKS: Record<string, BackgroundTask> = {};

/** All background tasks of a conversation, keyed by `task_id`. */
export const useSessionTasks = (
  session: string,
): Record<string, BackgroundTask> =>
  useBackgroundTasksStore(useShallow((s) => s.sessions[session] ?? EMPTY_TASKS));

/**
 * A conversation's RUNNING background shell commands (`kind: "bash"`,
 * {@link isBackgroundActivity}), ordered by `task_id` (stable). The pinned <BashBar> lists exactly these
 * — a finished command drops out of the bar (mirrors AgentBar, which drops a finished
 * agent). The store still keeps the finished snapshot, so an output popover opened
 * mid-run survives the command finishing (it reads the full task map, not this list).
 * Pure (no hook) so it is unit-testable; the hook below wraps it. Monitor (also
 * `local_bash`) is intentionally excluded — it has its own display task.
 */
export function orderBashTasks(
  tasks: Record<string, BackgroundTask>,
): BackgroundTask[] {
  return Object.values(tasks)
    .filter((t) => t.kind === "bash" && isBackgroundActivity(t))
    .sort((a, b) => a.task_id.localeCompare(b.task_id));
}

/** A conversation's background Bash tasks, ordered for the pinned BashBar. The array
 *  elements are referentially stable across no-op re-deliveries (`taskEqual`), so
 *  `useShallow` re-renders only when a task actually changes or the set changes. */
export const useBackgroundBashTasks = (session: string): BackgroundTask[] =>
  useBackgroundTasksStore(
    useShallow((s) => orderBashTasks(s.sessions[session] ?? EMPTY_TASKS)),
  );

/**
 * A conversation's RUNNING live watches (`kind: "monitor"`, {@link isBackgroundActivity}), ordered
 * by `task_id` (stable). The pinned <MonitorBar> lists exactly these — the watcher drops
 * out of the bar the moment its stream ends (mirrors <BashBar>). A Monitor and a
 * background Bash share `task_type:"local_bash"` on the wire; the core tells them apart
 * by the spawning tool name, so `kind` is the only discriminator here. Pure (no hook) so
 * it is unit-testable; the hook below wraps it. */
export function orderMonitorTasks(
  tasks: Record<string, BackgroundTask>,
): BackgroundTask[] {
  return Object.values(tasks)
    .filter((t) => t.kind === "monitor" && isBackgroundActivity(t))
    .sort((a, b) => a.task_id.localeCompare(b.task_id));
}

/** A conversation's background Monitor watches, ordered for the pinned MonitorBar. Same
 *  referential-stability guarantee as {@link useBackgroundBashTasks}. */
export const useBackgroundMonitorTasks = (session: string): BackgroundTask[] =>
  useBackgroundTasksStore(
    useShallow((s) => orderMonitorTasks(s.sessions[session] ?? EMPTY_TASKS)),
  );

/**
 * A conversation's RUNNING dynamic-workflow runs (`kind: "workflow"`, {@link isBackgroundActivity}),
 * ordered by `task_id` (stable). The pinned <WorkflowBar> lists exactly these — like every
 * other background-tools bar, a FINISHED run drops out (the bar shows only what is currently
 * running). The post-run rich report is reached from the PERSISTENT inline <WorkflowCard> in
 * the conversation thread, not from this transient bar. A Workflow is ALWAYS a background task
 * (the tool returns immediately with a task id), so there is no foreground variant to exclude.
 * Pure (no hook) so it is unit-testable; the hook below wraps it. */
export function orderWorkflowTasks(
  tasks: Record<string, BackgroundTask>,
): BackgroundTask[] {
  return Object.values(tasks)
    .filter((t) => t.kind === "workflow" && isBackgroundActivity(t))
    .sort((a, b) => a.task_id.localeCompare(b.task_id));
}

/** A conversation's RUNNING workflow runs, ordered for the pinned WorkflowBar. Same
 *  referential-stability guarantee as {@link useBackgroundBashTasks}. */
export const useBackgroundWorkflowTasks = (session: string): BackgroundTask[] =>
  useBackgroundTasksStore(
    useShallow((s) => orderWorkflowTasks(s.sessions[session] ?? EMPTY_TASKS)),
  );

/**
 * A conversation's RUNNING background MCP tool calls (`kind: "mcp"`, {@link isBackgroundActivity}),
 * ordered by `task_id` (stable). The pinned <McpBar> lists exactly these; a finished call drops
 * out (its result goes to the agent, not to a file the app could show). Pure (no hook) so it is
 * unit-testable; the hook below wraps it. */
export function orderMcpTasks(
  tasks: Record<string, BackgroundTask>,
): BackgroundTask[] {
  return Object.values(tasks)
    .filter((t) => t.kind === "mcp" && isBackgroundActivity(t))
    .sort((a, b) => a.task_id.localeCompare(b.task_id));
}

/** A conversation's RUNNING background MCP calls, ordered for the pinned McpBar. Same
 *  referential-stability guarantee as {@link useBackgroundBashTasks}. */
export const useBackgroundMcpTasks = (session: string): BackgroundTask[] =>
  useBackgroundTasksStore(
    useShallow((s) => orderMcpTasks(s.sessions[session] ?? EMPTY_TASKS)),
  );

/** How many background tasks are currently RUNNING for a conversation. Drives the
 *  "backgrounding" agent status (idle main loop + live background work). A plain
 *  number → referentially stable, re-renders only when the count changes. */
/** Running background tasks for ONE conversation, off a raw `sessions` snapshot.
 *
 *  The plain counterpart of {@link useRunningTaskCount}, for callers that already hold the
 *  snapshot and want a single conversation's number — building a whole-fleet map (and its
 *  object) to read one key out of it is the shape this exists to avoid. */
export function runningCountFor(
  sessions: Record<string, Record<string, BackgroundTask>>,
  convId: string,
): number {
  const tasks = sessions[convId];
  if (!tasks) return 0;
  let n = 0;
  for (const t of Object.values(tasks)) if (isBackgroundActivity(t)) n++;
  return n;
}

/** The Bash-only subset of {@link runningCountFor}. Read from the SAME snapshot as the total
 *  so the two stay consistent. */
export function runningBashCountFor(
  sessions: Record<string, Record<string, BackgroundTask>>,
  convId: string,
): number {
  const tasks = sessions[convId];
  if (!tasks) return 0;
  let n = 0;
  for (const t of Object.values(tasks)) if (t.kind === "bash" && isBackgroundActivity(t)) n++;
  return n;
}

export const useRunningTaskCount = (session: string): number =>
  useBackgroundTasksStore((s) => runningCountFor(s.sessions, session));

/**
 * When the background work still RUNNING for a conversation started — the earliest task
 * we saw among those still running, or `null` when none is. This is what the sidebar's
 * green "backgrounding" counter reads: the work itself outlives the turn that launched it
 * (and any turn the user runs meanwhile), so the turn's own clock would keep restarting it.
 * A plain number → referentially stable, so the row re-renders only when it really moves.
 */
export function backgroundWorkSinceFor(
  sessions: Record<string, Record<string, BackgroundTask>>,
  firstSeen: Record<string, Record<string, number | null>>,
  convId: string,
): number | null {
  const tasks = sessions[convId];
  const seen = firstSeen[convId];
  if (!tasks || !seen) return null;
  let min: number | null = null;
  for (const [id, t] of Object.entries(tasks)) {
    if (!isBackgroundActivity(t)) continue;
    const at = seen[id];
    if (at != null && (min == null || at < min)) min = at;
  }
  return min;
}

export const useBackgroundWorkSince = (session: string): number | null =>
  useBackgroundTasksStore((s) => backgroundWorkSinceFor(s.sessions, s.firstSeen, session));

/** How many background *Bash commands* (`kind: "bash"`) are currently RUNNING for a
 *  conversation. A SUBSET of {@link useRunningTaskCount}; when the two are equal (and
 *  non-zero) the background set is EXCLUSIVELY Bash — the case the "re-alert on background
 *  Bash" setting acts on (see {@link deriveAgentStatus}). A plain number → referentially
 *  stable, re-renders only when the bash count changes. */
export const useRunningBashTaskCount = (session: string): number =>
  useBackgroundTasksStore((s) => runningBashCountFor(s.sessions, session));

/** Running background-task count for EVERY conversation at once, `{ convId → n }`,
 *  omitting the zeros so the object stays small and shallow-stable — re-renders only
 *  when some conversation's count actually moves (a task starts/stops), not on the
 *  frequent progress/token ticks. Feeds the fleet-wide status derivation (readout +
 *  lanes), which must reflect background work without mounting one hook per card. */
export function runningCountsByConv(
  sessions: Record<string, Record<string, BackgroundTask>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [conv, tasks] of Object.entries(sessions)) {
    let n = 0;
    for (const t of Object.values(tasks)) if (isBackgroundActivity(t)) n++;
    if (n > 0) out[conv] = n;
  }
  return out;
}

export const useRunningCountsByConv = (): Record<string, number> =>
  useBackgroundTasksStore(useShallow((s) => runningCountsByConv(s.sessions)));

/** Running background *Bash-command* count for EVERY conversation at once, `{ convId → n }`,
 *  omitting the zeros — the Bash-only counterpart of {@link runningCountsByConv}, feeding the
 *  fleet-wide derivation so it can tell a Bash-only background set from a mixed one without a
 *  per-card hook. Read alongside `runningCountsByConv` from the SAME `sessions` snapshot so the
 *  total and the Bash subset stay consistent within a render. */
export function runningBashCountsByConv(
  sessions: Record<string, Record<string, BackgroundTask>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [conv, tasks] of Object.entries(sessions)) {
    let n = 0;
    for (const t of Object.values(tasks)) if (t.kind === "bash" && isBackgroundActivity(t)) n++;
    if (n > 0) out[conv] = n;
  }
  return out;
}

export const useRunningBashCountsByConv = (): Record<string, number> =>
  useBackgroundTasksStore(useShallow((s) => runningBashCountsByConv(s.sessions)));

/**
 * The task an `Agent` launch block stands for: the one keyed on its tool_use id, else — the
 * fallback for a woken task the socle could not re-key onto its launch (a session hosted on
 * another machine), still keyed on the waking SendMessage — the woken task of the agent this
 * launch gave its OWN id to (`launchAgent`, from {@link launchAgentId}). Exact id equality:
 * a launch merely mentioning another agent never adopts it. Shared by the inline card and
 * the clean-output fold, so both see the same task.
 */
export function launchTask(
  tasks: Record<string, BackgroundTask> | undefined,
  launchToolUseId: string,
  launchAgent: string | null,
): BackgroundTask | undefined {
  if (!tasks) return undefined;
  let woken: BackgroundTask | undefined;
  for (const t of Object.values(tasks)) {
    if (t.tool_use_id === launchToolUseId) return t;
    if (launchAgent && !woken && t.woken_by != null && t.agent_id === launchAgent) woken = t;
  }
  return woken;
}

/** {@link launchTask} for one launch block. A stable snapshot reference → re-renders only on
 *  a real change. */
export const useLaunchTask = (
  session: string,
  launchToolUseId: string,
  launchResult: JsonValue | undefined,
): BackgroundTask | undefined =>
  useBackgroundTasksStore((s) =>
    launchTask(s.sessions[session], launchToolUseId, launchAgentId(launchResult)),
  );

/**
 * The background task spawned by a given `tool_use` block (an `Agent` / `Bash` /
 * `Monitor` / `Workflow` card), matched on `tool_use_id`, or `undefined` if the
 * core hasn't reported one (e.g. a resumed conversation — task lifecycle is
 * live-only). The snapshot reference is stable across no-op re-deliveries
 * (`taskEqual`), so this drives a re-render only on a real change.
 */
export const useTaskByToolUse = (
  session: string,
  toolUseId: string,
): BackgroundTask | undefined =>
  useBackgroundTasksStore((s) => {
    const tasks = s.sessions[session];
    if (!tasks) return undefined;
    for (const t of Object.values(tasks)) {
      if (t.tool_use_id === toolUseId) return t;
    }
    return undefined;
  });

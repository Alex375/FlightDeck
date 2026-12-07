// The conversation store: a dumb reducer that applies pre-normalized events from
// the Rust core and reconciles them by id. The UI never reconstructs anything —
// it reads slices via fine-grained selectors so only affected turns re-render.
//
// Reconciliation rules (see the protocol):
//  - message_started opens a streaming Turn (blocks=[]) and an openBubble pointer.
//  - text_delta / thinking_delta append to the matching buffer (ignored once final).
//  - assistant_message carries ONE finalized content block of a message; Claude
//    sends a message's blocks as several same-id events (thinking, then text, then
//    tool_use). We APPEND its blocks to the turn and clear the live buffers — never
//    replace — so an earlier block (e.g. the text between two tools) is not wiped
//    by a later one. The turn stays "streaming" until turn_result. Mirrors
//    history.rs, which merges same-id transcript lines on resume.
//  - tool_result is joined to its tool_use lazily by tool_use_id.
//  - turn_result finalizes open bubbles and renders a footer — NEVER a new bubble.
//  - sub-agent (Task) turns carry parent_tool_use_id and are scoped to a sub-thread,
//    never leaking into the root timeline.
//  - all collections dedupe by id / tool_use_id (Tauri delivery is at-least-once).
//  - re-application is idempotent: a remote reattach replay can re-deliver what is already
//    on screen, so an assistant_message block the turn holds is skipped (`hasBlock`), a user
//    echo of one of our own bubbles (`wireUuid`) adds none, and a turn_result / notice that
//    carries its source line's identity keeps one entry.

import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type {
  BackgroundTask,
  ConversationItem,
  JsonValue,
  PermissionRequestPayload,
  SessionStatePayload,
  SessionUsage,
  TokenUsage,
} from "../ipc/client";
import type {
  AgentWake,
  ErrorItem,
  MainToolCall,
  NoticeItem,
  NormalizedBlock,
  PermissionWait,
  RoundMarker,
  SessionEntry,
  SessionUsageSource,
  TimelineEntry,
  TodoItem,
  TodoSummary,
  ToolResult,
  Turn,
  TurnResultMeta,
  UserTurnImage,
} from "./types";
import { isBackgroundAgentInput, isDetachedAgentAck, launchAgentId, reportsFailure } from "../agent/subagentMeta";
import { latestTodosInBlocks, todoSummary } from "./todos";
import { foldLinkEvent, linkEventOf, linkRunDetail, linkRunOf } from "./linkNotices";
import { THINKING_ACCRUAL_CAP_MS } from "./thinkingWords";
import { parseSpecialMessage } from "../features/conversation/specialMessage";
import {
  EMPTY_RUN_CLOCK,
  liveRunStart,
  runBusy,
  runEndAll,
  runFooterFor,
  runResult,
  runSend,
  runTask,
  type RunFooter,
} from "../agent/runClock";

/** Start timing a tool call's wait on the user's permission. A re-sent request keeps the first
 *  stamp; a wait already closed is REOPENED from that same first stamp — the call is waiting on
 *  the user again: re-asked after the CLI withdrew the prompt (a mode flip mid-check), or
 *  re-delivered by a remote attach after a stream stop closed the wait while the server process
 *  kept asking. One span per call, so the time in between counts as waited. Same map back when
 *  nothing changes. Pure. */
export function openWait(
  waits: Record<string, PermissionWait>,
  toolUseId: string,
  now: number,
): Record<string, PermissionWait> {
  if (!toolUseId) return waits;
  const w = waits[toolUseId];
  if (w && w.to == null) return waits;
  return { ...waits, [toolUseId]: { from: w ? w.from : now, to: null } };
}

/** Stop a tool call's permission wait (answered). Same map back when it was not waiting. Pure. */
export function closeWait(
  waits: Record<string, PermissionWait>,
  toolUseId: string,
  now: number,
): Record<string, PermissionWait> {
  const w = waits[toolUseId];
  if (!w || w.to != null) return waits;
  return { ...waits, [toolUseId]: { from: w.from, to: Math.max(w.from, now) } };
}

/** The starts of the tool calls that finished (a frozen duration): what a stream stop keeps of
 *  `toolStartedAt` — the step bars and the turn trace place those calls with them — while the
 *  starts of calls still in flight go (no result will come). Same map back when nothing goes.
 *  Pure. */
export function finishedToolStarts(
  starts: Record<string, number>,
  durations: Record<string, number>,
): Record<string, number> {
  let out: Record<string, number> | null = null;
  for (const id of Object.keys(starts)) {
    if (durations[id] != null) continue;
    out ??= { ...starts };
    delete out[id];
  }
  return out ?? starts;
}

/** Stop every wait still open (the turn ended / the process went away with them). Pure. */
export function closeOpenWaits(
  waits: Record<string, PermissionWait>,
  now: number,
): Record<string, PermissionWait> {
  let out: Record<string, PermissionWait> | null = null;
  for (const [id, w] of Object.entries(waits)) {
    if (w.to != null) continue;
    out ??= { ...waits };
    out[id] = { from: w.from, to: Math.max(w.from, now) };
  }
  return out ?? waits;
}

const connectingState: SessionStatePayload = {
  busy: false,
  session_id: null,
  cwd: null,
  model: null,
  permission_mode: null,
  output_style: null,
  effort: null,
  ultracode: false,
  ultracode_available: null,
  activity: null,
  awaiting_permission: false,
  retry: null,
  link: null,
  ended: false,
  context_tokens: null,
  context_window: null,
  context_usage: null,
  rate_limit: null,
  session_usage: null,
};

/**
 * Two session totals that read the same — compared BY VALUE. The core re-emits the whole
 * session state on many events (busy edges, activity, every root model call), and every push
 * after the first `result` carries a freshly deserialized `session_usage` object: holding on to
 * the SAME reference while the value is unchanged is what keeps every reader of it (the Stats
 * widget, the memoised telemetry) from re-rendering per model call.
 */
export function sameSessionUsage(a: SessionUsage | null, b: SessionUsage | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const eq = (x: TokenUsage, y: TokenUsage) =>
    x.input === y.input &&
    x.cache_creation === y.cache_creation &&
    x.cache_read === y.cache_read &&
    x.output === y.output;
  return (
    eq(a.total, b.total) &&
    a.cost_usd === b.cost_usd &&
    a.per_model.length === b.per_model.length &&
    a.per_model.every(
      (m, i) =>
        m.model === b.per_model[i].model &&
        m.cost_usd === b.per_model[i].cost_usd &&
        eq(m.usage, b.per_model[i].usage),
    )
  );
}

const usageSize = (u: SessionUsage) =>
  u.total.input + u.total.cache_creation + u.total.cache_read + u.total.output;

/**
 * What a LIVE session total covers, given what the entry held before it (see
 * {@link SessionUsageSource}). The first live snapshot after a disk seed tells whether the CLI
 * carried the recorded spend over on resume: at least the seed → it did, the figure covers the
 * whole session; below it → it restarted from zero, the figure only covers the time since the
 * session was reopened. With no record on disk at all (`missing`), the CLI had nothing to carry
 * over either. Once `reopened`, it stays so until the next reseed — later snapshots grow from
 * the same restarted count.
 */
export function liveUsageSource(
  prev: SessionUsageSource,
  held: SessionUsage | null,
  incoming: SessionUsage,
): Exclude<SessionUsageSource, "disk" | "missing" | null> {
  if (prev === "reopened" || prev === "missing") return "reopened";
  if (prev === "disk" && held && usageSize(incoming) < usageSize(held)) return "reopened";
  return "live";
}

/**
 * What a held session total covers once its PROCESS is gone (it ended on its own, or the stream
 * was turned off): a `live` figure becomes « as of the last close » (`disk`) — which is also
 * what the process wrote to disk as it exited — so that the NEXT process's first snapshot is
 * checked against it by {@link liveUsageSource}.
 *
 * ⚠️ Load-bearing: a message sent to a stopped conversation respawns it WITHOUT re-reading the
 * transcript (no reseed). If the old process died without writing its `cost-state` (a crash, a
 * SIGKILL), the CLI restarts its count from zero; left `live`, that lower figure would still
 * read « every agent, this session ». `reopened` stays as is (the restarted count carries on).
 */
export function closedUsageSource(
  source: SessionUsageSource,
  held: SessionUsage | null,
): SessionUsageSource {
  return source === "live" && held ? "disk" : source;
}

function emptyEntry(session: string): SessionEntry {
  return {
    session,
    state: { ...connectingState },
    timeline: [],
    turns: {},
    notices: {},
    errors: {},
    turnResults: {},
    toolResults: {},
    pendingPermissions: [],
    openBubble: {},
    subThreads: {},
    bgAgentIds: [],
    wakes: {},
    todos: [],
    // No finished turn yet → nothing to review (an idle, never-run session reads
    // as idle/off, not "ready for review").
    turnSeen: true,
    seq: 0,
    replayAnchor: 0,
    replayMerge: null,
    turnStartedAt: null,
    runClock: EMPTY_RUN_CLOCK,
    lastTurnStartedAt: null,
    lastTurnEndedAt: null,
    awaitingSince: null,
    compactingSince: null,
    turnCount: 0,
    thinkingMs: 0,
    thinkingSince: null,
    thinkingStartedAt: null,
    thinkingDurations: {},
    toolStartedAt: {},
    toolDurations: {},
    permissionWaits: {},
    mainToolCalls: {},
    sessionUsageSource: null,
  };
}

const rootKey = (parentToolUseId: string | null) => parentToolUseId ?? "root";

/** tool_use ids of `Agent`/`Task` blocks launched detached (`run_in_background`). */
function backgroundAgentIdsIn(blocks: NormalizedBlock[]): string[] {
  const ids: string[] = [];
  for (const b of blocks) {
    if (b.type === "tool_use" && (b.name === "Agent" || b.name === "Task") && isBackgroundAgentInput(b.input)) {
      ids.push(b.id);
    }
  }
  return ids;
}

/** `entry.wakes` updated with the `SendMessage` blocks of a main-thread message, or null when
 *  it holds none new. Each records the sub-threads' lengths at that moment; re-applying the
 *  same SendMessage keeps its first cut. */
function wakesIn(blocks: NormalizedBlock[], entry: SessionEntry): SessionEntry["wakes"] | null {
  let wakes: SessionEntry["wakes"] | null = null;
  for (const b of blocks) {
    if (b.type !== "tool_use" || b.name !== "SendMessage" || entry.wakes[b.id]) continue;
    const message = (b.input as { message?: unknown } | null)?.message;
    const cuts: Record<string, number> = {};
    for (const [parent, turns] of Object.entries(entry.subThreads)) cuts[parent] = turns.length;
    wakes = {
      ...(wakes ?? entry.wakes),
      [b.id]: { message: typeof message === "string" ? message : null, cuts },
    };
  }
  return wakes;
}

/** Is this the result of a `SendMessage` that failed (`success:false` in its body)? The cheap
 *  body test runs first; only then is the spawning block looked up to confirm the tool. */
function isFailedSendMessage(entry: SessionEntry, toolUseId: string, content: JsonValue): boolean {
  if (!reportsFailure(content)) return false;
  for (const tid in entry.turns) {
    for (const b of entry.turns[tid].blocks) {
      if (b.type === "tool_use" && b.id === toolUseId) return b.name === "SendMessage";
    }
  }
  return false;
}

/**
 * Is `toolUseId` a DETACHED sub-agent that should join `bgAgentIds` because of its launch
 * ACK, even though its live `tool_use` block lacked `run_in_background`? Gated on the cheap
 * ack check first; only then confirms the spawning block is an `Agent`/`Task` (bgAgentIds is
 * Agent-only — Bash-bg/Monitor/Workflow have their own bars/cards). Folding an id here HIDES
 * its inline card, so we FAIL SAFE: if the block isn't found (result before its
 * assistant_message — which the stream-json ordering makes essentially impossible), we do
 * NOT fold — never hide a tool_use we can't positively confirm is a detached Agent. */
function isDetachedAgentByAck(entry: SessionEntry, toolUseId: string, content: JsonValue): boolean {
  if (!isDetachedAgentAck(content)) return false;
  for (const tid in entry.turns) {
    for (const b of entry.turns[tid].blocks) {
      if (b.type === "tool_use" && b.id === toolUseId) {
        return b.name === "Agent" || b.name === "Task";
      }
    }
  }
  return false; // block not found → don't fold (fail safe: never hide an unconfirmed tool_use)
}

/**
 * Is `toolUseId` an `Agent`/`Task` block of the MAIN thread? The gate for folding the CLI's
 * live "this sub-agent runs in the background" into `bgAgentIds` — main thread only, for the
 * reason `backgroundAgentIdsIn`'s caller gives (a grandchild must never reach the
 * conversation's AgentBar). Fails safe like {@link isDetachedAgentByAck}: a block we cannot
 * find is never folded (folding HIDES its inline card).
 */
function isMainThreadAgentBlock(entry: SessionEntry, toolUseId: string): boolean {
  for (const tid in entry.turns) {
    const turn = entry.turns[tid];
    for (const b of turn.blocks) {
      if (b.type === "tool_use" && b.id === toolUseId) {
        return turn.parentToolUseId === null && (b.name === "Agent" || b.name === "Task");
      }
    }
  }
  return false;
}

function hasTimelineId(timeline: TimelineEntry[], id: string): boolean {
  return timeline.some((e) => e.id === id);
}

/**
 * Is `b` already among `blocks` — the SAME content block of the same message, delivered a
 * second time? Re-delivery is real for a remote conversation: a reattach replay re-sends lines
 * the thread already shows (a cursor rolled back over a line this build could not parse; a
 * new session re-joining a server process whose history is still on screen), and appending
 * them doubled every block of the message. A tool call is identified by its id; text and
 * thinking by their content (one message never carries the same text twice); anything else by
 * its raw JSON.
 *
 * Content, not a block INDEX: the wire carries no index on an assembled line (each carries one
 * block), and the streamed one is precisely what a compacted replay drops — counting blocks per
 * message would mislabel the first block a re-joined session sees mid-message.
 *
 * An index lookup, not a scan: the lines of one message are not bounded (a hostile server can
 * send thousands under one id), and comparing each new block with every prior one — by its
 * JSON, for a raw block — was quadratic, paid again on every replay. See {@link blockIndex}.
 */
function hasBlock(blocks: NormalizedBlock[], b: NormalizedBlock): boolean {
  const key = blockKey(b);
  const at = blockIndex(blocks).get(key);
  if (at === undefined) return false;
  if (at < blocks.length && blockKey(blocks[at]) === key) return true;
  // The index is shared by every array the turn grew through: a position another array of
  // that lineage recorded may not hold here. Rare — settle it by a scan of memoized keys.
  return blocks.some((x) => blockKey(x) === key);
}

/** A block's identity for {@link hasBlock} — a tool call by its id, text and thinking by their
 *  content, anything else by its raw JSON — computed once per block object. */
const blockKeys = new WeakMap<NormalizedBlock, string>();
function blockKey(b: NormalizedBlock): string {
  let key = blockKeys.get(b);
  if (key === undefined) {
    switch (b.type) {
      case "tool_use":
        key = `tool_use:${b.id}`;
        break;
      case "text":
      case "thinking":
        key = `${b.type}:${b.text}`;
        break;
      default:
        key = `raw:${JSON.stringify(b)}`;
    }
    blockKeys.set(b, key);
  }
  return key;
}

/** Where each block key sits in a turn's blocks — built once for an array, then carried over
 *  to the array the turn grows into (append-only, see {@link appendBlocks}). It only ever
 *  grows, so a key it lacks is in none of those arrays. */
const blockIndexes = new WeakMap<NormalizedBlock[], Map<string, number>>();
function blockIndex(blocks: NormalizedBlock[]): Map<string, number> {
  let index = blockIndexes.get(blocks);
  if (!index) {
    const built = new Map<string, number>();
    blocks.forEach((b, i) => built.set(blockKey(b), i));
    blockIndexes.set(blocks, built);
    index = built;
  }
  return index;
}

/** `blocks` followed by `fresh`: the turn's next blocks, its {@link blockIndex} carried over. */
function appendBlocks(blocks: NormalizedBlock[], fresh: NormalizedBlock[]): NormalizedBlock[] {
  const next = [...blocks, ...fresh];
  const index = blockIndex(blocks);
  fresh.forEach((b, i) => index.set(blockKey(b), blocks.length + i));
  blockIndexes.set(next, index);
  return next;
}

/**
 * What a refusal fallback took back, removed from the thread: the blocks the CLI named, each
 * tool call with its result, and a turn left with nothing to show. Idempotent — the CLI names
 * the same lines twice (on the replacing message, then at the end of the turn) and an unknown
 * id is a no-op.
 */
function applyRetraction(
  entry: SessionEntry,
  item: Extract<ConversationItem, { kind: "retracted" }>,
): SessionEntry {
  const turns = { ...entry.turns };
  const emptied = new Set<string>();
  const toolIds = new Set(item.tool_use_ids);
  let touched = false;
  for (const m of item.messages) {
    const turn = turns[m.id];
    if (!turn) continue;
    const named = new Set(m.blocks.map(blockKey));
    for (const b of turn.blocks) if (b.type === "tool_use" && named.has(blockKey(b))) toolIds.add(b.id);
    const blocks = turn.blocks.filter((b) => !named.has(blockKey(b)));
    touched = true;
    if (blocks.length === 0) {
      delete turns[m.id];
      emptied.add(m.id);
      continue;
    }
    turns[m.id] = {
      ...turn,
      blocks,
      hasThinking: blocks.some((b) => b.type === "thinking"),
      ...(m.partial ? { streamingText: "", streamingThinking: "", bufferHydrated: false } : null),
    };
  }
  const without = <T,>(map: Record<string, T>): Record<string, T> => {
    if (![...toolIds].some((id) => id in map)) return map;
    const next = { ...map };
    for (const id of toolIds) delete next[id];
    return next;
  };
  const toolResults = without(entry.toolResults);
  if (!touched && toolResults === entry.toolResults) return entry;
  // Timeline positions shift with what leaves: the two replay markers must follow them.
  const removedBefore = (at: number) =>
    entry.timeline.slice(0, at).filter((e) => e.kind === "turn" && emptied.has(e.id)).length;
  const merge = entry.replayMerge;
  return {
    ...entry,
    turns,
    timeline: entry.timeline.filter((e) => !(e.kind === "turn" && emptied.has(e.id))),
    toolResults,
    toolStartedAt: without(entry.toolStartedAt),
    toolDurations: without(entry.toolDurations),
    permissionWaits: without(entry.permissionWaits),
    mainToolCalls: without(entry.mainToolCalls),
    bgAgentIds: entry.bgAgentIds.filter((id) => !toolIds.has(id)),
    subThreads: Object.fromEntries(
      Object.entries(entry.subThreads).map(([parent, ids]) => [parent, ids.filter((id) => !emptied.has(id))]),
    ),
    openBubble: Object.fromEntries(Object.entries(entry.openBubble).filter(([, id]) => !id || !emptied.has(id))),
    replayAnchor: entry.replayAnchor - removedBefore(entry.replayAnchor),
    replayMerge: merge && merge.at != null ? { at: merge.at - removedBefore(merge.at) } : merge,
  };
}

/** A notice's own identity on the wire (`detail.source_id` — the line that produced it, or a
 *  task run for the front's own task notices), when it has one. Never rendered. */
function noticeSourceId(detail: JsonValue): string | null {
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const v = (detail as Record<string, JsonValue>).source_id;
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/** The timeline index, at or past `from`, of the ROOT line `item` re-delivers — a user turn
 *  (by its id, or the wire uuid of our own bubble), an assistant turn, a result footer or a
 *  sourced notice the timeline already holds — else -1. How a whole-history replay finds where
 *  it is in a history the timeline already shows (see `SessionEntry.replayMerge`). */
function replayedLineIndex(entry: SessionEntry, item: ConversationItem, from: number): number {
  let match: (e: TimelineEntry) => boolean;
  switch (item.kind) {
    case "user_message": {
      if (item.parent_tool_use_id) return -1;
      const ids = new Set([item.id]);
      for (const t of Object.values(entry.turns)) if (t.wireUuid === item.id) ids.add(t.id);
      match = (e) => e.kind === "turn" && ids.has(e.id);
      break;
    }
    case "message_started":
    case "assistant_message":
      if (item.parent_tool_use_id !== null || !entry.turns[item.id]) return -1;
      match = (e) => e.kind === "turn" && e.id === item.id;
      break;
    case "turn_result": {
      if (!item.uuid) return -1;
      const id = `tr_${item.uuid}`;
      match = (e) => e.kind === "turn_result" && e.id === id;
      break;
    }
    case "notice": {
      const source = noticeSourceId(item.detail);
      if (!source) return -1;
      const id = `nt_src_${source}`;
      match = (e) => e.kind === "notice" && e.id === id;
      break;
    }
    default:
      return -1;
  }
  // Most re-deliveries are of the line the replay is ON (a message's next block): no scan.
  if (from > 0 && match(entry.timeline[from - 1])) return from - 1;
  for (let i = from; i < entry.timeline.length; i++) if (match(entry.timeline[i])) return i;
  return -1;
}

/** Does this item close every turn still streaming — a turn's footer, or a notice saying what
 *  would have closed them can never arrive? */
function closesStream(item: ConversationItem): boolean {
  return item.kind === "turn_result" || (item.kind === "notice" && noticeEndsStream(item.detail));
}

/** Does this notice end every turn still drawn as streaming (`detail.ends_stream`)? Raised by
 *  the core when what would have closed them can never arrive: the server-side process was
 *  restarted, or the replay lost lines (its `result` may be among them). */
function noticeEndsStream(detail: JsonValue): boolean {
  return (
    !!detail &&
    typeof detail === "object" &&
    !Array.isArray(detail) &&
    (detail as Record<string, JsonValue>).ends_stream === true
  );
}

/** Every turn still `streaming` settled as `status` — what a `turn_result` does, without one. */
function finalizeStreaming(turns: Record<string, Turn>, status: Turn["status"]): Record<string, Turn> | null {
  let next: Record<string, Turn> | null = null;
  for (const [tid, t] of Object.entries(turns)) {
    if (t.status === "streaming") {
      next ??= { ...turns };
      next[tid] = { ...t, status };
    }
  }
  return next;
}

/** Clear the "en attente" badge on any queued user turns. Cheap to call on every
 *  boundary: bails out with zero allocation when nothing is waiting (the common
 *  case), then rebuilds only the entries that change. */
function clearQueuedBadges(entry: SessionEntry): SessionEntry {
  if (!Object.values(entry.turns).some((t) => t.queued)) return entry;
  const turns = { ...entry.turns };
  for (const [id, t] of Object.entries(turns)) {
    if (t.queued) turns[id] = { ...t, queued: false };
  }
  return { ...entry, turns };
}

/**
 * How items reach the reducer (the `hydrating` argument of {@link ConversationState.applyItem}):
 *  - `false`: live, as it happens;
 *  - `true`: a remote stream's REPLAY (`payload.replay`): what a dropped link missed (the turn
 *    in flight's own events among them), or the daemon's whole ring on an attach;
 *  - `"history"`: a restored transcript (`loadConversationHistory` / `reloadConversationHistory`,
 *    {@link ConversationState.mergeHistory}): past turns, read back from disk.
 * Both hydrating forms suppress the wall-clock stamps (tool start / freeze, thinking start /
 * freeze): they measure nothing. They differ on what the turn trace may record (see
 * `SessionEntry.mainToolCalls`): a replay while a turn runs can bring that turn's own calls, a
 * restored transcript brings turns no measured run holds — even when it lands mid-run.
 */
export type Hydration = boolean | "history";

interface ConversationState {
  sessions: Record<string, SessionEntry>;
  ensureSession: (session: string) => void;
  applyState: (session: string, state: SessionStatePayload) => void;
  /** Seed the context meter (tokens/window) from the on-disk transcript on open or
   *  stream-(re)start, so the ring shows the real fill BEFORE the first live turn.
   *  Only fills a field that's still null — never clobbers a fresher live value. */
  applyContextFill: (
    session: string,
    fill: {
      context_tokens: number | null;
      context_window: number | null;
      context_usage: TokenUsage | null;
    },
  ) => void;
  /** Seed the session total (`state.session_usage`) from disk on open or stream-(re)start —
   *  the transcript's last `cost-state` line (Claude) / the rollout's last token count (Codex),
   *  read by `commands.loadSessionUsage`. Never clobbers a LIVE value: a snapshot from the
   *  running process is always fresher.
   *
   *  `null` = disk holds no record. On CLAUDE that means the spend went unrecorded (the process
   *  was killed, an older CLI): the total is unknown, and the next live snapshot only covers the
   *  reopened session (`missing` → `reopened`). On CODEX a rollout without a token count is a
   *  thread that never finished a model call — nothing was spent before, so a null seed changes
   *  nothing and the first live total covers the whole thread. */
  applySessionUsageSeed: (
    session: string,
    usage: SessionUsage | null,
    backend?: "claude" | "codex",
  ) => void;
  /** Reset a session's live state to neutral (idle, not busy/ended) WITHOUT
   *  touching its timeline. Used when the stream is turned off: the terminal
   *  `ended` event is routed by the now-stale handle and gets dropped, so the
   *  last live state (e.g. busy=true) would otherwise linger and block the
   *  composer. Clears it so the conversation reads as off/idle (a send re-spawns). */
  clearState: (session: string) => void;
  /** Accrue the "Thinking…" spinner clock: `isGeneric` = the session is busy AND in the generic
   *  thinking state right now. Opens a spell (stamps `thinkingSince`) on enter, seals it into
   *  `thinkingMs` on leave; a no-op (same entry ref → no re-render) between transitions. Driven by
   *  a single global ticker so it accrues even for conversations not currently rendered. */
  accrueThinking: (session: string, isGeneric: boolean, now: number) => void;
  /** Apply one normalized item. `hydrating` (see {@link Hydration}) marks an item that is NOT a
   *  live stream event — a remote stream's replay (`true`) or a restored transcript
   *  (`"history"`): it suppresses the wall-clock timing stamps (tool start / freeze, thinking
   *  freeze), which measure real elapsed time and would otherwise record a bogus ~0ms for every
   *  replayed tool. Live calls omit it (default false). */
  applyItem: (session: string, item: ConversationItem, hydrating?: Hydration) => void;
  /** Apply a whole replayed history in ONE store commit — the same reducer as {@link applyItem},
   *  folded over the items. ⚠️ One `set` per item made every subscriber re-derive once per item
   *  (the side panel's stats and links walk the whole thread each time): opening a long
   *  conversation was quadratic. Subscribers now see the history land once. */
  applyItems: (
    session: string,
    items: ConversationItem[],
    hydrating?: Hydration,
    replayTurnSeen?: boolean,
  ) => void;
  /** Append streamed text to a message's live buffer. `hydrating` (a remote reattach replay)
   *  as in {@link applyItem}: no thinking-start stamp. */
  appendText: (session: string, messageId: string, text: string, hydrating?: boolean) => void;
  appendThinking: (session: string, messageId: string, text: string, hydrating?: boolean) => void;
  /** Append an optimistic user turn. `queued` marks it as sent mid-turn (the CLI
   *  injects it before the loop ends) → drives the "en attente" badge. */
  /** Appends the optimistic user bubble and returns ITS id (to attach the wire uuid). */
  addUserTurn: (
    session: string,
    text: string,
    queued?: boolean,
    images?: UserTurnImage[],
  ) => string;
  /** Record the wire uuid of a sent turn, so that message can be cancelled while queued. */
  setTurnWireUuid: (session: string, turnId: string, uuid: string) => void;
  /** Remove ONE user turn by id — ONLY after the binary confirmed that message was
   *  dropped from its queue. */
  removeUserTurn: (session: string, turnId: string) => void;
  /** Append a visible error bubble to the timeline (e.g. a send that failed to
   *  spawn the session). Makes an otherwise-silent command failure self-evident.
   *  `detail` (optional) is the raw technical payload, shown behind a disclosure. */
  addErrorTurn: (session: string, message: string, detail?: string | null) => void;
  enqueuePermission: (session: string, request: PermissionRequestPayload) => void;
  removePermission: (session: string, requestId: string) => void;
  /** Acknowledge the last finished turn ("Vu" button): mark it seen so the
   *  conversation drops from review / open-question back to idle. */
  markSeen: (session: string) => void;
  resetSession: (session: string) => void;
  /**
   * Re-arm the remote-replay insert anchor to the END of the timeline. Called after a
   * history hydration (which appends chronologically but never fires a `turn_result`,
   * so the anchor would otherwise stay at 0) so the FIRST live remote turn splices at
   * the end of the restored history, not above it. See `SessionEntry.replayAnchor`.
   */
  reanchorReplay: (session: string) => void;
  /** A remote attach starts replaying the daemon's WHOLE history: if the timeline already shows
   *  history, what the replay adds is placed where it is in that history (see
   *  `SessionEntry.replayMerge`). No-op on an empty timeline. */
  beginReplayMerge: (session: string) => void;
  /** That replay ended: back to appending, the replay anchor re-armed at the end. */
  endReplayMerge: (session: string) => void;
  /** Apply a restored history (hydration) to a timeline that ALREADY shows something — a message
   *  sent while the history was still on its way, or a remote conversation whose attach went
   *  ahead after an earlier read failed — matching what is shown and placing the rest where it
   *  falls (the older turns above), instead of appending all of it below. */
  mergeHistory: (session: string, items: ConversationItem[]) => void;
  /** Move the user turns `turnIds` to the END of the timeline (in their current order) and
   *  re-arm the replay anchor past them, as `addUserTurn` does. For a message the user sent
   *  before a remote reattach replay delivered the conversation's history: it was written
   *  after all of that history, so it belongs below it, not above it. Ids no longer on the
   *  timeline are ignored; a no-op (same entry) when they already end it. */
  moveTurnsToEnd: (session: string, turnIds: string[]) => void;
  /** Forget a session's timeline entirely (e.g. its conversation was deleted). */
  dropSession: (session: string) => void;
  /** A background task snapshot, for the run clock: `taskId` is (still) running or not.
   *  No-op for a session the store does not hold, and when the task's state is unchanged
   *  (snapshots arrive on every progress tick). */
  noteTask: (session: string, taskId: string, running: boolean) => void;
  /** The CLI reports the sub-agent launched by `toolUseId` as running in the BACKGROUND
   *  (`task_started` / a mid-run `task_updated`, `is_backgrounded: true`): fold it into
   *  `bgAgentIds`, like its launch input or ack would. No-op unless that id is a MAIN-thread
   *  `Agent`/`Task` block this session holds. */
  noteBackgroundedAgent: (session: string, toolUseId: string) => void;
}

export const useConversationStore = create<ConversationState>((set) => {
  /** Replace one session immutably; `fn` returns a NEW entry (or the same to skip). */
  const withEntry = (session: string, fn: (entry: SessionEntry) => SessionEntry) =>
    set((s) => {
      const entry = s.sessions[session] ?? emptyEntry(session);
      const next = fn(entry);
      if (next === entry) return s;
      return { sessions: { ...s.sessions, [session]: next } };
    });

  const openTurn = (
    entry: SessionEntry,
    id: string,
    parentToolUseId: string | null,
  ): SessionEntry => {
    if (entry.turns[id]) return entry; // dedupe
    const turn: Turn = {
      id,
      role: "assistant",
      status: "streaming",
      streamingText: "",
      streamingThinking: "",
      blocks: [],
      parentToolUseId,
      hasThinking: false,
    };
    const next: SessionEntry = {
      ...entry,
      turns: { ...entry.turns, [id]: turn },
      openBubble: { ...entry.openBubble, [rootKey(parentToolUseId)]: id },
    };
    if (parentToolUseId === null) {
      next.timeline = hasTimelineId(entry.timeline, id)
        ? entry.timeline
        : [...entry.timeline, { kind: "turn", id }];
    } else {
      const existing = entry.subThreads[parentToolUseId] ?? [];
      next.subThreads = {
        ...entry.subThreads,
        [parentToolUseId]: existing.includes(id) ? existing : [...existing, id],
      };
    }
    return next;
  };

  const appendBuffer = (
    session: string,
    messageId: string,
    field: "streamingText" | "streamingThinking",
    text: string,
    hydrating = false,
  ) =>
    withEntry(session, (entry) => {
      let turn = entry.turns[messageId];
      let base = entry;
      if (!turn) {
        // Defensive: a delta before its message_started — open the turn.
        base = openTurn(entry, messageId, null);
        turn = base.turns[messageId];
      }
      if (turn.status !== "streaming") return entry; // finalized: ignore late deltas
      // Stamp the start of a thinking block on the buffer's empty→non-empty edge: a NEW
      // block, since assistant_message resets streamingThinking + clears thinkingStartedAt
      // each time it finalizes one. Non-edge deltas leave the stamp untouched. Never for a
      // replayed delta: that block started at some unknown moment while the Mac was away.
      const thinkStart = !hydrating && field === "streamingThinking" && turn.streamingThinking === "";
      const nextTurn: Turn = {
        ...turn,
        [field]: turn[field] + text,
        hasThinking: field === "streamingThinking" ? true : turn.hasThinking,
      };
      return {
        ...base,
        thinkingStartedAt: thinkStart ? Date.now() : base.thinkingStartedAt,
        turns: { ...base.turns, [messageId]: nextTurn },
      };
    });

  /** One ConversationItem applied to one session entry — pure on the entry (a new entry, or the
   *  same one to skip). Shared by {@link applyItem} (live, one at a time) and {@link applyItems}
   *  (a replayed history, all at once). */
  function reduceItem(
    entry: SessionEntry,
    item: ConversationItem,
    hydrating: Hydration,
    replayTurnSeen?: boolean,
  ): SessionEntry {
    switch (item.kind) {
      case "message_started": {
        const opened = openTurn(entry, item.id, item.parent_tool_use_id);
        // A new ROOT assistant message = the agent's next model call, which is
        // past the boundary where the CLI injects queued messages. So a message
        // that was waiting "en attente" has now been delivered to the agent —
        // clear its badge here (not only at turn_result, the end of the whole
        // loop). Sub-agent (Task) messages don't count: the queued message is
        // injected into the ROOT loop, not the sub-thread.
        return item.parent_tool_use_id === null ? clearQueuedBadges(opened) : opened;
      }

      case "text_delta":
      case "thinking_delta": {
        // Normally deltas come via appendText/appendThinking (rAF-coalesced);
        // handle here too for completeness / out-of-band delivery.
        const field =
          item.kind === "text_delta" ? "streamingText" : "streamingThinking";
        // A REPLAYED delta with no message id belongs to a message whose start the replay
        // never delivered (the daemon's ring rolled past it): its target is unknown, and the
        // open bubble is then just the newest turn the history left "streaming" — it would
        // show another message's text under it for good. Its assembled line follows anyway.
        if (hydrating && !item.message_id) return entry;
        const key = rootKey(null);
        const messageId = item.message_id ?? entry.openBubble[key];
        if (!messageId) return entry;
        const turn = entry.turns[messageId];
        if (!turn || turn.status !== "streaming") return entry;
        // Same thinking-start stamp as appendBuffer (this is the out-of-band path) — and the
        // same exception: a replayed block's start is unknown, never "now".
        const thinkStart =
          !hydrating && field === "streamingThinking" && turn.streamingThinking === "";
        const nextTurn: Turn = {
          ...turn,
          [field]: turn[field] + item.text,
          hasThinking:
            field === "streamingThinking" ? true : turn.hasThinking,
          bufferHydrated: hydrating ? true : turn.bufferHydrated,
        };
        return {
          ...entry,
          thinkingStartedAt: thinkStart ? Date.now() : entry.thinkingStartedAt,
          turns: { ...entry.turns, [messageId]: nextTurn },
        };
      }

      case "user_message": {
        // A user turn from the stream. Our OWN turns are suppressed in the core (by
        // the uuid we stamped), so only REMOTE (phone/web) turns and history replays
        // reach here; both are keyed by their transcript uuid, so a re-delivery
        // dedupes. Mirrors addUserTurn (role "user", text in streamingText).
        if (entry.turns[item.id]) return entry;
        // …except when the core could NOT recognise it as ours: a new session re-joining a
        // server process re-delivers the echoes of prompts an earlier session sent (its
        // sent-uuid bookkeeping died with it), and a message reported lost then echoed after
        // all comes back the same way. The optimistic bubble already carries that uuid.
        if (Object.values(entry.turns).some((t) => t.wireUuid === item.id)) return entry;
        const turn: Turn = {
          id: item.id,
          role: "user",
          status: "final",
          streamingText: item.text,
          streamingThinking: "",
          blocks: [],
          parentToolUseId: item.parent_tool_use_id,
          hasThinking: false,
          // A message restored from a mid-turn injection (a transcript's queued_command)
          // carries the same durable flag a live mid-turn send sets, so clean output
          // groups the restored round as it did live.
          injectedMidTurn: item.mid_turn === true,
        };
        const line = { kind: "turn", id: item.id } as const;
        // A HISTORY restore (`replay:false`) is already chronological → APPEND. It
        // must NOT go through the splice: the anchor isn't re-armed during a resume
        // (the transcript carries no `turn_result`), so splicing would bunch every
        // user turn above the replies. Only a LIVE remote echo (`replay:true`) —
        // which can arrive out-of-order, after its own answer already streamed — is
        // spliced at the frozen anchor (the current turn boundary), landing right
        // before this turn's whole response; the anchor advances so several queued
        // replays keep their order. See `SessionEntry.replayAnchor`.
        if (!item.replay) {
          return {
            ...entry,
            turns: { ...entry.turns, [item.id]: turn },
            timeline: hasTimelineId(entry.timeline, item.id)
              ? entry.timeline
              : [...entry.timeline, line],
          };
        }
        const at = Math.min(entry.replayAnchor, entry.timeline.length);
        return {
          ...entry,
          turns: { ...entry.turns, [item.id]: turn },
          timeline: [...entry.timeline.slice(0, at), line, ...entry.timeline.slice(at)],
          replayAnchor: at + 1,
        };
      }

      case "assistant_message": {
        // Claude delivers one logical message (same id) as SEPARATE events,
        // one per finalized content block (thinking, then text, then tool_use).
        // APPEND the new block(s) to whatever the turn already shows — never
        // replace — otherwise the text rendered between two tools would be
        // overwritten by the following tool_use block and vanish. The live
        // buffers are cleared because the block they were typing is now
        // authoritative in `blocks`. The turn stays "streaming"; turn_result
        // finalizes it. (Resume takes a faster path: history.rs has already
        // merged the same-id lines, so this just appends the one merged event.)
        const base = openTurn(entry, item.id, item.parent_tool_use_id);
        const existing = base.turns[item.id];
        // A block the turn already holds is a RE-DELIVERY (see `hasBlock`), never new
        // content: everything below works on the fresh blocks only — re-applying an old
        // TodoWrite would roll the to-do list back, an old tool_use re-stamp its clock.
        const fresh = item.blocks.filter((b) => !hasBlock(existing.blocks, b));
        // Nothing new at all: leave the turn alone — its live buffers may be typing the
        // NEXT block, which clearing them would wipe. Unless a replay filled them: a replay
        // runs in order, so its deltas just typed THIS block again (the history already
        // held it), and left in place they would show its text a second time, for good.
        if (fresh.length === 0 && item.blocks.length > 0) {
          if (!hydrating || !existing.bufferHydrated) return base;
          return {
            ...base,
            turns: {
              ...base.turns,
              [item.id]: { ...existing, streamingText: "", streamingThinking: "", bufferHydrated: false },
            },
          };
        }
        const blocks = appendBlocks(existing.blocks, fresh);
        const turn: Turn = {
          ...existing,
          blocks,
          streamingText: "",
          streamingThinking: "",
          bufferHydrated: false,
          hasThinking: blocks.some((b) => b.type === "thinking"),
          // Codex: tag the turn with its backend turn id (for native rewind/fork by id).
          // Null on Claude; keep any prior value if a later block omits it.
          codexTurnId: item.turn_id ?? existing.codexTurnId,
        };
        // Freeze the elapsed of any thinking block finalized here, keyed by its text
        // (what the renderer receives). Clear the live start so the next block re-stamps.
        // Hydration freezes no elapsed (no wall-clock meaning) but still clears the start: a
        // remote replay can complete a block that was streaming LIVE when the link dropped,
        // and a start outliving its block reads as "still thinking" to everything that
        // watches it, until some later block happens to re-stamp it.
        let thinkingStartedAt = base.thinkingStartedAt;
        let thinkingDurations = base.thinkingDurations;
        if (thinkingStartedAt != null) {
          const finalized = fresh.filter(
            (b): b is Extract<NormalizedBlock, { type: "thinking" }> =>
              b.type === "thinking" && !!b.text,
          );
          if (finalized.length > 0) {
            if (!hydrating) {
              const dur = Date.now() - thinkingStartedAt;
              thinkingDurations = { ...thinkingDurations };
              for (const b of finalized) thinkingDurations[b.text] = dur;
            }
            thinkingStartedAt = null;
          }
        }
        // Stamp the start of each tool call appearing here (keyed by tool_use_id), so a
        // running tool row can show a live counter and its tool_result can freeze the
        // duration. Only the first sighting stamps (an assistant_message can't re-open a
        // tool). Sub-agent (Task) tool_uses are included — they get durations too.
        // NEVER stamp during hydration: replayed history has no wall-clock meaning, and
        // its tool_result lands in the SAME synchronous loop, freezing ~0ms → every tool
        // of a reloaded conversation would show a bogus "0ms" chip. Live only.
        let toolStartedAt = base.toolStartedAt;
        const toolUses = fresh.filter(
          (b): b is Extract<NormalizedBlock, { type: "tool_use" }> => b.type === "tool_use",
        );
        if (!hydrating && toolUses.length > 0) {
          const t = Date.now();
          toolStartedAt = { ...toolStartedAt };
          for (const b of toolUses) if (toolStartedAt[b.id] == null) toolStartedAt[b.id] = t;
        }
        // The MAIN thread's calls, for the turn trace (see `SessionEntry.mainToolCalls`): each one
        // seen live, timed from its start; and each one REPLAYED while a turn runs — a remote link
        // dropped mid-turn and the replay brings what it missed — recorded untimed, so that turn's
        // trace draws nothing instead of counting the call's time as the model's. A replay with no
        // turn running records nothing, and neither does a restored transcript (`"history"`), even
        // one merged in mid-run (a read that failed earlier, retried; a send that beat the read):
        // its calls are past turns that belong to no measured run — stamped "now", they would land
        // inside the running turn's window and wipe its trace.
        let mainToolCalls = base.mainToolCalls;
        const traced = !hydrating ? "timed" : hydrating === true && base.runClock.busy ? "untimed" : null;
        if (item.parent_tool_use_id === null && toolUses.length > 0 && traced) {
          const t = Date.now();
          mainToolCalls = { ...mainToolCalls };
          for (const b of toolUses) {
            if (mainToolCalls[b.id] != null) continue;
            const call: MainToolCall =
              traced === "untimed" ? { at: t, timed: false } : { at: toolStartedAt[b.id] ?? t, timed: true };
            mainToolCalls[b.id] = call;
          }
        }
        let next = {
          ...base,
          turns: { ...base.turns, [item.id]: turn },
          thinkingStartedAt,
          thinkingDurations,
          toolStartedAt,
          mainToolCalls,
        };
        // Record any detached sub-agent (`Agent` with run_in_background) launched in
        // this message, so the pinned AgentBar can list it WITHOUT re-scanning every
        // block on each streamed token. Done once per assistant_message.
        //
        // MAIN THREAD ONLY (same scoping as the TodoWrite capture below). A sub-agent
        // can spawn its own agents — the CLI nests them up to depth 3 by default, and
        // we pass `--forward-subagent-text`, so those messages reach us. Collecting
        // them here would list a GRANDCHILD in the conversation-level AgentBar as if
        // the user had launched it, and hide its block from the parent sub-agent's own
        // drill-in transcript (bgAgentIds also drives that fold).
        const newBg = (item.parent_tool_use_id === null
          ? backgroundAgentIdsIn(fresh)
          : []
        ).filter((id) => !next.bgAgentIds.includes(id));
        if (newBg.length > 0) {
          next = { ...next, bgAgentIds: [...next.bgAgentIds, ...newBg] };
        }
        // A main-thread SendMessage may wake a finished sub-agent: note where its sub-thread
        // stood, so a drill-in into the woken run shows that run (see `wakes`). Main thread
        // only, like the AgentBar it serves.
        if (item.parent_tool_use_id === null) {
          const wakes = wakesIn(fresh, next);
          if (wakes) next = { ...next, wakes };
        }
        // Capture the agent's to-do list from a TodoWrite tool_use (last
        // write wins). Scoped to the MAIN thread: a sub-agent (Task) keeps
        // its own todos and must not overwrite the conversation-level list.
        if (item.parent_tool_use_id === null) {
          const todos = latestTodosInBlocks(fresh);
          if (todos) return { ...next, todos };
        }
        return next;
      }

      case "tool_result": {
        const result: ToolResult = {
          toolUseId: item.tool_use_id,
          content: item.content,
          // A failed SendMessage carries no `is_error` (its body says `success:false`): mark
          // it here, live and on reload alike, or its step reads as a success.
          isError: item.is_error || isFailedSendMessage(entry, item.tool_use_id, item.content),
          parentToolUseId: item.parent_tool_use_id,
        };
        // Freeze the tool's duration (tool_use → tool_result) if we stamped its start.
        // Skipped during hydration (belt-and-suspenders: a replayed tool_use never gets a
        // stamp, so `startedAt` is already null here — but make the intent explicit).
        let toolDurations = entry.toolDurations;
        const startedAt = entry.toolStartedAt[item.tool_use_id];
        if (!hydrating && startedAt != null && toolDurations[item.tool_use_id] == null) {
          toolDurations = { ...toolDurations, [item.tool_use_id]: Date.now() - startedAt };
        }
        // A main-thread call seen live whose result froze no duration — it reached us replayed
        // (a remote link dropped while it ran), or after a stream stop dropped its start: when
        // it ended is unknown, so the turn trace must not draw it as an instant call.
        let mainToolCalls = entry.mainToolCalls;
        const call = mainToolCalls[item.tool_use_id];
        if (call?.timed && toolDurations[item.tool_use_id] == null) {
          mainToolCalls = { ...mainToolCalls, [item.tool_use_id]: { at: call.at, timed: false } };
        }
        const next: SessionEntry = {
          ...entry,
          toolResults: { ...entry.toolResults, [item.tool_use_id]: result },
          toolDurations,
          mainToolCalls,
        };
        // Robustness: a DETACHED sub-agent whose live `Agent` block arrived WITHOUT
        // `run_in_background` (a transient wire drop) would otherwise render inline as a
        // foreground card and never reach the AgentBar. Its launch ack is an independent,
        // reliable "detached" signal — fold the id into bgAgentIds so the AgentBar lists
        // it AND the inline hiding drops it, exactly as if the input flag had been present.
        if (
          isDetachedAgentByAck(entry, item.tool_use_id, item.content) &&
          !next.bgAgentIds.includes(item.tool_use_id)
        ) {
          next.bgAgentIds = [...next.bgAgentIds, item.tool_use_id];
        }
        return next;
      }

      case "turn_result": {
        // Keyed by the `result` line's own uuid when it has one, so the same result
        // delivered twice (a remote reattach replay re-sending what is already on screen)
        // keeps ONE footer; else by sequence, as before.
        const id = item.uuid ? `tr_${item.uuid}` : `tr_${entry.seq}`;
        if (entry.turnResults[id]) return entry;
        const meta: TurnResultMeta = {
          subtype: item.subtype,
          isError: item.is_error,
          result: item.result,
          apiErrorStatus: item.api_error_status ?? null,
          totalCostUsd: item.total_cost_usd,
          numTurns: item.num_turns,
          durationMs: item.duration_ms,
          durationApiMs: item.duration_api_ms,
          ttftMs: item.ttft_ms,
          usage: item.usage ?? null,
        };
        // finalize any still-streaming turns
        const turns = { ...entry.turns };
        let touched = false;
        for (const [tid, t] of Object.entries(turns)) {
          if (t.status === "streaming") {
            turns[tid] = {
              ...t,
              status: item.subtype === "interrupted" ? "interrupted" : "final",
            };
            touched = true;
          }
        }
        // Safety net for the "en attente" badge: normally cleared at the next
        // message_started, but a loop can end (e.g. interrupted) without one, so
        // clear any still-queued user turn now that the loop is over.
        return clearQueuedBadges({
          ...entry,
          seq: entry.seq + 1,
          turns: touched ? turns : entry.turns,
          turnResults: { ...entry.turnResults, [id]: meta },
          timeline: [...entry.timeline, { kind: "turn_result", id }],
          // Attach it to its run (a history replay carries no results; guarded anyway).
          runClock: hydrating
            ? entry.runClock
            : runResult(entry.runClock, id, Date.now(), item.duration_api_ms),
          openBubble: {},
          pendingPermissions: [],
          // A request cleared by the turn ending (never answered on our side) stops waiting here.
          permissionWaits: closeOpenWaits(entry.permissionWaits, Date.now()),
          // Re-anchor the replay insert point to the (new) end of the timeline at
          // this turn boundary, so the NEXT remote turn's echo splices right after
          // this turn — never inside the response that just finished. (+1 = the
          // turn_result footer we just appended.) See `SessionEntry.replayAnchor`.
          replayAnchor: entry.timeline.length + 1,
          // A turn just finished → it's now "to review", UNLESS it was
          // interrupted (the user did that, so they're already aware). A result a remote
          // replay re-delivers from the daemon's WHOLE history, into a conversation that
          // held none of it, may have been seen long ago: the caller then passes what the
          // persisted reminder says instead (`replayTurnSeen`, see the event router).
          turnSeen:
            hydrating && replayTurnSeen !== undefined ? replayTurnSeen : item.subtype === "interrupted",
        });
      }

      case "notice": {
        // Keyed by its source when it has one (`detail.source_id`), so a re-delivered notice
        // keeps one line — see `noticeSourceId`.
        const source = noticeSourceId(item.detail);
        const id = source ? `nt_src_${source}` : `nt_${entry.seq}`;
        if (source && entry.notices[id]) return entry;
        // A remote link's lifecycle (lost / reconnected / another address): folded into the run
        // the timeline ENDS on, in place — a flapping link keeps one line, whatever the count.
        // Anything else in between closed that run; this one then opens a new line.
        const linkEvent = linkEventOf(item.subtype, item.detail);
        if (linkEvent) {
          const last = entry.timeline[entry.timeline.length - 1];
          const open = last?.kind === "notice" ? entry.notices[last.id] : undefined;
          const run = open ? linkRunOf(open.subtype, open.detail) : null;
          if (open && run) {
            return {
              ...entry,
              notices: { ...entry.notices, [open.id]: { ...open, detail: linkRunDetail(foldLinkEvent(run, linkEvent)) } },
            };
          }
        }
        const notice: NoticeItem = {
          id,
          subtype: item.subtype,
          detail: linkEvent ? linkRunDetail(foldLinkEvent(null, linkEvent)) : item.detail,
        };
        const timeline: TimelineEntry[] = [...entry.timeline, { kind: "notice", id }];
        // What would have closed the streaming turns can never arrive (the server process
        // restarted, or the replay lost lines): close them here, as their `result` would.
        if (noticeEndsStream(item.detail)) {
          const turns = finalizeStreaming(entry.turns, "final");
          return clearQueuedBadges({
            ...entry,
            seq: entry.seq + 1,
            notices: { ...entry.notices, [id]: notice },
            turns: turns ?? entry.turns,
            timeline,
            openBubble: {},
            replayAnchor: timeline.length,
          });
        }
        // A notice landing AT the anchor (nothing of the current turn sits above it) is
        // committed content at the boundary, exactly like `addErrorTurn`'s bubble: move
        // the anchor past it so a LATER remote echo splices below it, not above — else a
        // "Background task failed" would read as happening after a message the user only
        // sent afterwards. A notice arriving MID-response (anchor already behind the
        // streaming reply) leaves the anchor alone: the late echo of the prompt that
        // caused that reply still belongs before the whole response.
        // See `SessionEntry.replayAnchor`.
        const atBoundary = entry.replayAnchor >= entry.timeline.length;
        return {
          ...entry,
          seq: entry.seq + 1,
          notices: { ...entry.notices, [id]: notice },
          timeline,
          replayAnchor: atBoundary ? timeline.length : entry.replayAnchor,
        };
      }

      case "retracted":
        return applyRetraction(entry, item);

      default:
        // A ConversationItem kind we don't handle (a new core/protocol variant
        // landing before the front catches up). TS has no exhaustiveness guard on
        // this switch, so it would be dropped without a trace — log it instead.
        console.warn("[conversationStore] unhandled ConversationItem kind:", (item as { kind?: string }).kind);
        return entry;
    }
  }

  /** {@link reduceItem}, placing what a whole-history replay adds where the replay IS (see
   *  `SessionEntry.replayMerge`) instead of after the history the timeline already shows. */
  function reduceMerging(
    entry: SessionEntry,
    item: ConversationItem,
    hydrating: Hydration,
    replayTurnSeen?: boolean,
  ): SessionEntry {
    const merge = entry.replayMerge;
    const next = reduceItem(entry, item, hydrating, replayTurnSeen);
    if (!merge || !hydrating) return next;
    // A line the replay re-delivers, at or past the merge point: the replay has reached it.
    const from = merge.at ?? 0;
    const hit = replayedLineIndex(entry, item, from);
    if (hit >= 0) return hit + 1 === merge.at ? next : { ...next, replayMerge: { at: hit + 1 } };
    // New lines APPENDED while the merge point sits inside the shown history: move them to it.
    const before = entry.timeline;
    const added = next.timeline.length - before.length;
    if (merge.at === null || merge.at >= before.length || added <= 0) {
      return merge.at !== null && added > 0 ? { ...next, replayMerge: { at: next.timeline.length } } : next;
    }
    if (!before.every((e, i) => next.timeline[i] === e)) return next; // spliced elsewhere (a live echo)
    const tail = next.timeline.slice(before.length);
    const timeline = [...before.slice(0, merge.at), ...tail, ...before.slice(merge.at)];
    const placed = { ...next, timeline, replayMerge: { at: merge.at + added } };
    return closesStream(item) ? keepLaterTurnsOpen(entry, placed, merge.at) : placed;
  }

  /** What a footer (or a stream-ending notice) placed at `at` inside the shown history did to the
   *  turns AFTER it — finalized them, closed the open bubble, dropped the pending prompts and
   *  closed their waits — is undone: it closes the turn it ends, not the newer ones, among them the
   *  message the server may still be writing (whose live text would otherwise be dropped). Sub-agent
   *  turns follow the root turn that launched them. */
  function keepLaterTurnsOpen(before: SessionEntry, placed: SessionEntry, at: number): SessionEntry {
    const later = new Set<string>();
    for (const e of before.timeline.slice(at)) if (e.kind === "turn") later.add(e.id);
    if (later.size === 0) return placed;
    for (const id of [...later]) {
      for (const b of before.turns[id]?.blocks ?? []) {
        if (b.type === "tool_use") for (const sub of before.subThreads[b.id] ?? []) later.add(sub);
      }
    }
    const turns = { ...placed.turns };
    for (const id of later) if (before.turns[id]) turns[id] = before.turns[id];
    const openBubble = Object.values(before.openBubble).some((id) => id !== undefined && later.has(id))
      ? before.openBubble
      : placed.openBubble;
    // The prompts put back still wait on the user: so do their waits (the footer closed them).
    let permissionWaits = placed.permissionWaits;
    for (const p of before.pendingPermissions) {
      const w = before.permissionWaits[p.tool_use_id];
      if (!w || permissionWaits[p.tool_use_id] === w) continue;
      if (permissionWaits === placed.permissionWaits) permissionWaits = { ...permissionWaits };
      permissionWaits[p.tool_use_id] = w;
    }
    return { ...placed, turns, openBubble, pendingPermissions: before.pendingPermissions, permissionWaits };
  }

  return {
    sessions: {},

    ensureSession: (session) =>
      set((s) =>
        s.sessions[session]
          ? s
          : { sessions: { ...s.sessions, [session]: emptyEntry(session) } },
      ),

    applyState: (session, state) =>
      // Carry forward the context meter + rate-limit snapshot when a state event
      // omits them (null): a freshly-spawned session's first states (system/init,
      // status) carry no usage yet, and would otherwise WIPE a value seeded from the
      // transcript (or set by an earlier message_start) — making the ring flicker
      // full → empty → full at the start of every (re)engaged conversation. The
      // assembler's real (non-null) values always win; only nulls defer to what we
      // already hold.
      withEntry(session, (entry) => {
        // Stamp the turn's wall-clock start on the false→true busy edge, clear it on
        // true→false. Gated on the EDGE (not every state event) so the LIVE elapsed
        // counter doesn't reset each time `system/init`/`status` re-emits busy:true
        // mid-turn. Left untouched while busy stays the same.
        let turnStartedAt = entry.turnStartedAt;
        let thinkingStartedAt = entry.thinkingStartedAt;
        // The same false→true edge bumps the turn count, which re-seeds the playful
        // "Thinking…" word so it changes on each new turn (the tier itself is driven by
        // cumulative thinking time — see thinkingWords.ts). Left untouched on true→false /
        // mid-turn re-emits.
        let turnCount = entry.turnCount;
        // The same two edges also keep the SETTLED timing the sidebar row freezes on a
        // conversation that stopped on a state (review / error / question): unlike
        // `turnStartedAt`, `lastTurnStartedAt` survives the end of the turn, and
        // `lastTurnEndedAt` stamps that end. `awaitingSince` stamps the moment the agent
        // blocked on the user (permission / questionnaire), which pauses the counter
        // mid-turn — the agent is waiting, not working.
        let lastTurnStartedAt = entry.lastTurnStartedAt;
        let lastTurnEndedAt = entry.lastTurnEndedAt;
        if (state.busy && !entry.state.busy) {
          turnStartedAt = Date.now();
          lastTurnStartedAt = turnStartedAt;
          lastTurnEndedAt = null;
          turnCount = entry.turnCount + 1;
        } else if (!state.busy && entry.state.busy) {
          turnStartedAt = null;
          lastTurnEndedAt = Date.now();
          thinkingStartedAt = null; // a turn ending also ends any in-flight thinking
        }
        let awaitingSince = entry.awaitingSince;
        if (state.awaiting_permission && !entry.state.awaiting_permission) {
          awaitingSince = Date.now();
        } else if (!state.awaiting_permission && entry.state.awaiting_permission) {
          awaitingSince = null;
        }
        // A compaction's own clock, from the CLI's `status:"compacting"` edge — the working
        // line counts the summarization itself, not the whole turn it interrupted.
        const compacting = state.activity === "compacting";
        const compactingSince = compacting
          ? (entry.state.activity === "compacting" ? entry.compactingSince : null) ?? Date.now()
          : null;
        // The run clock follows the same busy edges (a no-op on a mid-turn re-emit), and a
        // process that ENDED can leave nothing of any run running.
        let runClock = runBusy(entry.runClock, state.busy, Date.now());
        if (state.ended && !entry.state.ended) runClock = runEndAll(runClock, Date.now());
        // The session total: carried forward like the meter (a fresh process reports none
        // until its first `result`, and must not wipe the disk seed meanwhile), and kept by
        // REFERENCE while its value is unchanged (see sameSessionUsage).
        const held = entry.state.session_usage ?? null;
        const incoming = state.session_usage ?? null;
        let sessionUsage = held;
        let sessionUsageSource = entry.sessionUsageSource;
        if (incoming) {
          sessionUsageSource = liveUsageSource(entry.sessionUsageSource, held, incoming);
          if (!sameSessionUsage(held, incoming)) sessionUsage = incoming;
        }
        // The process is gone: its total now dates from its close (see closedUsageSource). On
        // every `ended` push, not just the edge — a repeat would otherwise flip it back to live.
        if (state.ended) sessionUsageSource = closedUsageSource(sessionUsageSource, sessionUsage);
        return {
          ...entry,
          turnStartedAt,
          runClock,
          lastTurnStartedAt,
          lastTurnEndedAt,
          awaitingSince,
          compactingSince,
          turnCount,
          thinkingStartedAt,
          sessionUsageSource,
          state: {
            ...state,
            context_tokens: state.context_tokens ?? entry.state.context_tokens,
            context_window: state.context_window ?? entry.state.context_window,
            rate_limit: state.rate_limit ?? entry.state.rate_limit,
            session_usage: sessionUsage,
          },
        };
      }),

    applyContextFill: (session, fill) =>
      withEntry(session, (entry) => {
        const s = entry.state;
        const tokens = s.context_tokens ?? fill.context_tokens;
        const window = s.context_window ?? fill.context_window;
        // The breakdown travels WITH the tokens: take the transcript's only when its total
        // is the one being seeded, so the bar never splits a fill it didn't sum to.
        const usage = s.context_tokens === null ? fill.context_usage : s.context_usage;
        if (tokens === s.context_tokens && window === s.context_window && usage === s.context_usage)
          return entry;
        return {
          ...entry,
          state: { ...s, context_tokens: tokens, context_window: window, context_usage: usage },
        };
      }),

    applySessionUsageSeed: (session, usage, backend = "claude") =>
      withEntry(session, (entry) => {
        const src = entry.sessionUsageSource;
        // A live snapshot is fresher than anything on disk: leave it (and what it covers).
        if (src === "live" || src === "reopened" || (src === null && entry.state.session_usage))
          return entry;
        if (!usage && backend === "codex") return entry;
        if (!usage)
          return src === "missing" && !entry.state.session_usage
            ? entry
            : { ...entry, sessionUsageSource: "missing", state: { ...entry.state, session_usage: null } };
        if (src === "disk" && sameSessionUsage(entry.state.session_usage ?? null, usage)) return entry;
        return { ...entry, sessionUsageSource: "disk", state: { ...entry.state, session_usage: usage } };
      }),

    clearState: (session) =>
      // Also drop any "en attente" badge: the session is being turned off, so the
      // queued message will never be picked up — no message_started/turn_result will
      // arrive to clear it otherwise (the terminal `ended` event is routed by the
      // now-stale handle and dropped).
      withEntry(session, (entry) =>
        clearQueuedBadges({
          ...entry,
          // The session total survives the stream going off: what was spent stays spent (the
          // process writes that same figure to disk as it exits) — now « as of the last
          // close », so the next process's first snapshot is checked against it.
          state: { ...connectingState, session_usage: entry.state.session_usage ?? null },
          sessionUsageSource: closedUsageSource(entry.sessionUsageSource, entry.state.session_usage ?? null),
          turnStartedAt: null,
          // The process is going away with everything it was running.
          runClock: runEndAll(entry.runClock, Date.now()),
          awaitingSince: null,
          compactingSince: null,
          thinkingSince: null, // seal the open spinner spell (kept thinkingMs = per-discussion total)
          thinkingStartedAt: null,
          // The calls still in flight go with the process (no result will come); a finished
          // call's start stays — the past runs' step bars and turn traces still draw from it.
          toolStartedAt: finishedToolStarts(entry.toolStartedAt, entry.toolDurations),
          // Nothing waits on our side any more. A request the server process outlives keeps its
          // card, and its wait reopens when an attach re-delivers it (see `enqueuePermission`).
          permissionWaits: closeOpenWaits(entry.permissionWaits, Date.now()),
        }),
      ),

    accrueThinking: (session, isGeneric, now) =>
      withEntry(session, (entry) => {
        // Accrue INCREMENTALLY (each sample credits the delta since the last one, capped), not only
        // on the seal: the busy→false event that ends a turn is itself processed at wake time after
        // a sleep, so sealing the whole open spell then would still credit the sleep gap. Sampling
        // frequently + capping each delta bounds any frozen-ticker gap while a genuine long think
        // still accrues in full.
        if (isGeneric && entry.thinkingSince == null) return { ...entry, thinkingSince: now }; // open
        if (entry.thinkingSince == null) return entry; // not thinking, nothing open → no-op
        const delta = Math.min(Math.max(0, now - entry.thinkingSince), THINKING_ACCRUAL_CAP_MS);
        return {
          ...entry,
          thinkingMs: entry.thinkingMs + delta,
          thinkingSince: isGeneric ? now : null, // keep sampling while thinking; seal on leave
        };
      }),

    appendText: (session, messageId, text, hydrating) =>
      appendBuffer(session, messageId, "streamingText", text, hydrating),

    appendThinking: (session, messageId, text, hydrating) =>
      appendBuffer(session, messageId, "streamingThinking", text, hydrating),

    // Returns the id of the turn it created, so the caller can attach the wire uuid to
    // THIS turn once `send_message` answers — matching by "the last user turn" would
    // pin the uuid on the wrong bubble when two sends overlap.
    addUserTurn: (session, text, queued, images) => {
      let createdId = "";
      withEntry(session, (entry) => {
        const id = `user_${entry.seq}`;
        createdId = id;
        const turn: Turn = {
          id,
          role: "user",
          status: "final",
          streamingText: text,
          streamingThinking: "",
          blocks: [],
          parentToolUseId: null,
          hasThinking: false,
          queued,
          images: images && images.length ? images : undefined,
          // Durable twin of `queued` for clean-output grouping: never cleared, so a mid-work
          // injection stays distinguishable from a fresh prompt long after the badge clears.
          injectedMidTurn: queued,
        };
        return {
          ...entry,
          seq: entry.seq + 1,
          turns: { ...entry.turns, [id]: turn },
          timeline: [...entry.timeline, { kind: "turn", id }],
          // A locally-sent turn is committed content at the current boundary: move the
          // replay anchor past it so a concurrent remote echo (multi-device: desktop +
          // phone in the same window) splices AFTER our own message, not before it.
          replayAnchor: entry.timeline.length + 1,
          // Sending the next message consumes any pending review/question: the
          // user has clearly moved on from the previous result.
          turnSeen: true,
          // The Enter a run is timed from. A message sent mid-turn joins the run in flight.
          runClock: runSend(entry.runClock, Date.now(), !!queued),
        };
      });
      return createdId;
    },

    // Attach the wire uuid `send_message` returned, so this exact message can later be
    // dropped from the binary's queue. No-op if the turn is already gone (cancelled or
    // rewound while the send was in flight).
    setTurnWireUuid: (session, turnId, uuid) =>
      withEntry(session, (entry) => {
        const turn = entry.turns[turnId];
        if (!turn) return entry;
        return { ...entry, turns: { ...entry.turns, [turnId]: { ...turn, wireUuid: uuid } } };
      }),

    // Take back the optimistic bubble of a message the BINARY confirmed it dropped from
    // its queue. Called ONLY after that confirmation: the CLI persists a user message to
    // its on-disk transcript as soon as it RUNS it, so removing a bubble on our own
    // initiative would just bring it back on the next history reload.
    removeUserTurn: (session, turnId) =>
      withEntry(session, (entry) => {
        const idx = entry.timeline.findIndex((e) => e.kind === "turn" && e.id === turnId);
        if (idx < 0) return entry;
        const { [turnId]: _dropped, ...turns } = entry.turns;
        return {
          ...entry,
          turns,
          timeline: entry.timeline.filter((_, i) => i !== idx),
          replayAnchor: Math.min(entry.replayAnchor, entry.timeline.length - 1),
        };
      }),

    addErrorTurn: (session, message, detail) =>
      withEntry(session, (entry) => {
        const id = `err_${entry.seq}`;
        // An error turn means the send failed (or a respawn fallback): a message
        // that was optimistically flagged "en attente" will never be delivered, so
        // clear its badge instead of leaving it stuck.
        return clearQueuedBadges({
          ...entry,
          seq: entry.seq + 1,
          errors: { ...entry.errors, [id]: { id, message, detail: detail ?? null } },
          timeline: [...entry.timeline, { kind: "error", id }],
          // Committed content at the boundary → advance the replay anchor past it so a
          // later remote echo doesn't render above this error (e.g. a failed
          // remote-control toggle's own error bubble).
          replayAnchor: entry.timeline.length + 1,
        });
      }),

    enqueuePermission: (session, request) =>
      withEntry(session, (entry) => {
        const permissionWaits = openWait(entry.permissionWaits, request.tool_use_id, Date.now());
        // Already queued (delivery is at-least-once): one card. But a request re-delivered while
        // still pending — a remote attach re-sending what its server still asks, after a stream
        // stop closed the wait — is waiting again: its wait reopens.
        if (entry.pendingPermissions.some((p) => p.request_id === request.request_id)) {
          return permissionWaits === entry.permissionWaits ? entry : { ...entry, permissionWaits };
        }
        return { ...entry, pendingPermissions: [...entry.pendingPermissions, request], permissionWaits };
      }),

    removePermission: (session, requestId) =>
      withEntry(session, (entry) => {
        if (!entry.pendingPermissions.some((p) => p.request_id === requestId))
          return entry;
        const answered = entry.pendingPermissions.find((p) => p.request_id === requestId);
        return {
          ...entry,
          pendingPermissions: entry.pendingPermissions.filter(
            (p) => p.request_id !== requestId,
          ),
          permissionWaits: answered
            ? closeWait(entry.permissionWaits, answered.tool_use_id, Date.now())
            : entry.permissionWaits,
        };
      }),

    markSeen: (session) =>
      withEntry(session, (entry) =>
        entry.turnSeen ? entry : { ...entry, turnSeen: true },
      ),

    resetSession: (session) =>
      set((s) => ({ sessions: { ...s.sessions, [session]: emptyEntry(session) } })),

    reanchorReplay: (session) =>
      withEntry(session, (entry) => ({ ...entry, replayAnchor: entry.timeline.length })),

    moveTurnsToEnd: (session, turnIds) =>
      withEntry(session, (entry) => {
        const ids = new Set(turnIds);
        const moved = entry.timeline.filter((e) => e.kind === "turn" && ids.has(e.id));
        if (moved.length === 0) return entry;
        const rest = entry.timeline.filter((e) => !(e.kind === "turn" && ids.has(e.id)));
        const tail = entry.timeline.slice(entry.timeline.length - moved.length);
        if (tail.every((e, i) => e === moved[i])) return entry;
        const timeline = [...rest, ...moved];
        // A merge point past a moved turn shifts back by one per turn moved out from before it.
        const at = entry.replayMerge?.at;
        const replayMerge =
          entry.replayMerge && at != null
            ? { at: at - entry.timeline.slice(0, at).filter((e) => e.kind === "turn" && ids.has(e.id)).length }
            : entry.replayMerge;
        return { ...entry, timeline, replayAnchor: timeline.length, replayMerge };
      }),

    dropSession: (session) =>
      set((s) => {
        if (!s.sessions[session]) return s;
        const next = { ...s.sessions };
        delete next[session];
        return { sessions: next };
      }),

    noteTask: (session, taskId, running) =>
      set((s) => {
        const entry = s.sessions[session];
        if (!entry) return s;
        const runClock = runTask(entry.runClock, taskId, running, Date.now());
        if (runClock === entry.runClock) return s;
        return { sessions: { ...s.sessions, [session]: { ...entry, runClock } } };
      }),

    noteBackgroundedAgent: (session, toolUseId) =>
      set((s) => {
        const entry = s.sessions[session];
        if (!entry || entry.bgAgentIds.includes(toolUseId)) return s;
        if (!isMainThreadAgentBlock(entry, toolUseId)) return s;
        return {
          sessions: { ...s.sessions, [session]: { ...entry, bgAgentIds: [...entry.bgAgentIds, toolUseId] } },
        };
      }),

    applyItem: (session, item, hydrating = false) =>
      withEntry(session, (entry) => reduceMerging(entry, item, hydrating)),

    applyItems: (session, items, hydrating = false, replayTurnSeen) =>
      withEntry(session, (entry) =>
        items.reduce((acc, item) => reduceMerging(acc, item, hydrating, replayTurnSeen), entry),
      ),

    beginReplayMerge: (session) =>
      withEntry(session, (entry) =>
        entry.timeline.length > 0 && !entry.replayMerge ? { ...entry, replayMerge: { at: null } } : entry,
      ),

    endReplayMerge: (session) =>
      withEntry(session, (entry) =>
        entry.replayMerge ? { ...entry, replayMerge: null, replayAnchor: entry.timeline.length } : entry,
      ),

    mergeHistory: (session, items) =>
      withEntry(session, (entry) => {
        // The lines the replay anchor and an ongoing replay merge sit at, to find them again
        // once the history is in.
        const anchorLine = entry.timeline[entry.replayAnchor];
        const mergeAt = entry.replayMerge?.at ?? null;
        const mergeLine = mergeAt ? entry.timeline[mergeAt - 1] : undefined;
        // The whole history from its start: what the timeline already shows is matched, what it
        // does not is placed where it falls — before everything shown, for the older turns.
        let acc: SessionEntry = { ...entry, replayMerge: { at: 0 } };
        for (const item of items) acc = reduceMerging(acc, item, "history");
        const at = (line: TimelineEntry | undefined, fallback: number) => {
          const i = line ? acc.timeline.indexOf(line) : -1;
          return i >= 0 ? i : fallback;
        };
        return {
          ...acc,
          replayAnchor: anchorLine ? at(anchorLine, acc.timeline.length) : acc.timeline.length,
          replayMerge: entry.replayMerge && {
            at: mergeAt === null ? null : mergeLine ? at(mergeLine, acc.timeline.length - 1) + 1 : 0,
          },
        };
      }),
  };

});

// ---- Fine-grained selector hooks -------------------------------------------

const EMPTY_TIMELINE: TimelineEntry[] = [];
const EMPTY_PERMS: PermissionRequestPayload[] = [];
const EMPTY_IDS: string[] = [];
const EMPTY_TODOS: TodoItem[] = [];
const EMPTY_STRINGS: string[] = [];

export const useSessionState = (session: string): SessionStatePayload | undefined =>
  useConversationStore((s) => s.sessions[session]?.state);

/** Start of the run in flight — the user's Enter, NOT the current turn's start, so a
 *  follow-up turn the CLI runs on its own never restarts the count — falling back to the
 *  turn's start when no run is known; `null` when idle. Drives the live elapsed counter
 *  in the working indicator. See {@link SessionEntry.runClock}. */
export const useRunStartedAt = (session: string): number | null =>
  useConversationStore((s) => {
    const e = s.sessions[session];
    return e ? (liveRunStart(e.runClock) ?? e.turnStartedAt) : null;
  });

/** What the footer of `turn_result` `resultId` shows for its run (see `runFooterFor`):
 *  `null` = no run known (show the turn's own duration), `"hidden"` = not its run's latest
 *  result. Shallow-compared, so the footer re-renders only when a figure moves. */
export const useRunFooter = (session: string, resultId: string): RunFooter | "hidden" | null =>
  useConversationStore(useShallow((s) => runFooterFor(s.sessions[session]?.runClock, resultId)));

/** Wall-clock start of the thinking block currently streaming, or `null`. Drives the live
 *  counter on a streaming ThinkingBlock. See {@link SessionEntry.thinkingStartedAt}. */
export const useThinkingStartedAt = (session: string): number | null =>
  useConversationStore((s) => s.sessions[session]?.thinkingStartedAt ?? null);

/** Start of the compaction in flight, or `null`. See {@link SessionEntry.compactingSince}. */
export const useCompactingSince = (session: string): number | null =>
  useConversationStore((s) => s.sessions[session]?.compactingSince ?? null);

/** Frozen duration (ms) of a finalized thinking block, looked up by its text, or `null`
 *  when unknown (still live, or hydrated from disk). See {@link SessionEntry.thinkingDurations}. */
export const useThinkingDuration = (session: string, text: string): number | null =>
  useConversationStore((s) => s.sessions[session]?.thinkingDurations[text] ?? null);

/** Wall-clock start of a tool call seen live (by tool_use_id), or `null`. Drives the live
 *  counter on a running tool row. See {@link SessionEntry.toolStartedAt}. */
export const useToolStartedAt = (session: string, toolUseId: string): number | null =>
  useConversationStore((s) => s.sessions[session]?.toolStartedAt[toolUseId] ?? null);

/** Frozen duration (ms) of a finished tool call (by tool_use_id), or `null` when unknown
 *  (still running, or hydrated from disk). See {@link SessionEntry.toolDurations}. */
export const useToolDuration = (session: string, toolUseId: string): number | null =>
  useConversationStore((s) => s.sessions[session]?.toolDurations[toolUseId] ?? null);

export const useTimeline = (session: string): TimelineEntry[] =>
  useConversationStore(
    useShallow((s) => s.sessions[session]?.timeline ?? EMPTY_TIMELINE),
  );

export const useTurn = (session: string, id: string): Turn | undefined =>
  useConversationStore((s) => s.sessions[session]?.turns[id]);

/** A render item for the thread. Consecutive main ASSISTANT turns coalesce into ONE
 *  `ai` group, so a run of tool calls spread over several assistant messages renders as
 *  one grouped response (not one section per message); a user message / error / etc.
 *  breaks the group. */
export type RenderItem =
  // `markers` (clean-output only) are in-band items — a control-change bar, a message injected
  // mid-work — absorbed into this round so they render inline WITHOUT cutting the work fold
  // (see coalesceCleanRounds). Absent/empty in the default plan.
  | { kind: "ai"; ids: string[]; markers?: RoundMarker[] }
  | { kind: "user"; id: string }
  | { kind: "notice"; id: string }
  | { kind: "turn_result"; id: string }
  | { kind: "error"; id: string };

const EMPTY_PLAN: RenderItem[] = [];

/** Pure: fold the timeline into render items, coalescing consecutive assistant turns. */
export function planTimelineRender(entry: SessionEntry | undefined): RenderItem[] {
  if (!entry) return EMPTY_PLAN;
  const out: RenderItem[] = [];
  let aiGroup: { kind: "ai"; ids: string[] } | null = null;
  for (const e of entry.timeline) {
    if (e.kind === "turn") {
      const t = entry.turns[e.id];
      if (t && t.role === "assistant") {
        if (!aiGroup) {
          aiGroup = { kind: "ai", ids: [] };
          out.push(aiGroup);
        }
        aiGroup.ids.push(e.id);
        continue;
      }
      aiGroup = null;
      out.push({ kind: "user", id: e.id });
      continue;
    }
    aiGroup = null;
    out.push({ kind: e.kind, id: e.id });
  }
  return out.length ? out : EMPTY_PLAN;
}

/** A `notice` that is a NEUTRAL in-band marker (folds into a clean-output round without
 *  cutting the work): a confirmed control change, or a local command's echoed output
 *  (`command_output` — "Set model to opus", "Login successful"). Every other notice — errors,
 *  `compact_boundary` (a real break: its separator must stay visible, never folded) and
 *  `interrupted`, which really does end the work — is a hard boundary that ends the round.
 *
 *  Keeping `command_output` soft matters: these lines used to arrive as fake USER bubbles,
 *  which split one response into two folded rounds. Turning them into hard notices would
 *  have preserved exactly that split under a new name.
 *
 *  `task_failed` (a background task failed) is soft too: it carries the weight of a failed
 *  tool step, and like one it sits inside the work instead of cutting the response in two.
 *  So is `task_stopped` (the CLI stopped a background task on its own), for the same reason,
 *  and a remote link's lifecycle line (see {@link noticeFoldKind}). */
function isSoftNotice(subtype: string | undefined): boolean {
  return (
    subtype === "control_change" ||
    subtype === "command_output" ||
    subtype === "task_failed" ||
    subtype === "task_stopped" ||
    subtype === LINK_RUN_FOLD
  );
}

/** What {@link coalesceCleanRounds} folds a remote link's lifecycle line as (see
 *  {@link noticeFoldKind}). Not a wire subtype. */
const LINK_RUN_FOLD = "remote_link_run";

/**
 * A notice's kind as clean output folds it: its subtype — except a remote link's lifecycle run
 * (`linkNotices.ts`), soft too. A dropped and restored link is a pause in the work, not a break
 * in it: it must not cut a response into two folds, nor pull the user out of clean output. Every
 * OTHER `remote_link` line stays hard — "send your last message again", "the server restarted"
 * are news the fold must not hide.
 */
export function noticeFoldKind(notice: NoticeItem | undefined): string | undefined {
  if (!notice) return undefined;
  return linkRunOf(notice.subtype, notice.detail) ? LINK_RUN_FOLD : notice.subtype;
}

/**
 * Clean-output only: merge the `ai` groups of ONE assistant response that a mid-turn marker
 * split apart, back into a single round — absorbing the marker(s) as inline `markers` so they
 * render in place WITHOUT cutting the "Travail de Claude" fold or resetting the live window.
 * Two triggers, treated identically: a control-change bar (`notice control_change`) and a
 * message injected while Claude works (a `user` turn mid-response).
 *
 * A round ends at a HARD boundary — `turn_result` / `error` / a non-control notice — OR at a
 * genuine new user prompt. The critical distinction: a `user` item joins the round as a marker
 * ONLY when `userIsInjected(id)` says it was sent mid-work (durable `injectedMidTurn`); any
 * other user turn is a real new prompt that ENDS the round and stays its own item. This is what
 * keeps a RESUMED conversation correct: hydrated history carries no `turn_result` boundaries and
 * no injection flag, so without this gate every past prompt would be swallowed and the whole
 * conversation would collapse into one fold. A LEADING user message (round not started) is never
 * absorbed either. Pure + testable; the default plan (non-clean) is untouched.
 *
 * `userIsAgentMessage` tags an absorbed user turn that ANOTHER conversation sent (an
 * `<flightdeck-message>` envelope) as an `agent` marker: same in-place rendering, but it stays in
 * clear rather than folding with the work (see `isDecisionKind`).
 *
 * A response can also outlive its CLI turn. The agent launches a build in the background, ends
 * its turn ("Build running."), and the CLI wakes it on its own when the build is done — a
 * `<task-notification>` (or a sub-agent's hand-back) arriving as a user line, followed by a fresh
 * turn. That wake is not a prompt: `userIsWake` says so, and it joins the round as a `user`
 * marker, live AND on reload (where it is never flagged injected). The `turn_result` that
 * closed the turn before it is dropped from the round too — a run shows one timing line, under
 * its latest result (see `runFooterFor`) — unless it carries an error (`resultIsError`), which
 * stays a hard boundary so it is never hidden. So the whole exchange, however many CLI turns it
 * took, folds as ONE response with only its real final message in clear.
 */
export function coalesceCleanRounds(
  plan: RenderItem[],
  noticeSubtype: (id: string) => string | undefined,
  userIsInjected: (id: string) => boolean,
  {
    userIsAgentMessage = () => false,
    userIsWake = () => false,
    resultIsError = () => false,
  }: {
    userIsAgentMessage?: (id: string) => boolean;
    userIsWake?: (id: string) => boolean;
    resultIsError?: (id: string) => boolean;
  } = {},
): RenderItem[] {
  // Does the response go on after the `turn_result` at `k`? Only when, past any further clean
  // results and soft notices (a `task_failed` lands between the result and the wake it causes),
  // the next item is a wake. A real prompt, a hard boundary or the end of the plan: it doesn't.
  const continuesAfterResult = (k: number): boolean => {
    for (let m = k + 1; m < plan.length; m++) {
      const it = plan[m];
      if (it.kind === "turn_result" && !resultIsError(it.id)) continue;
      if (it.kind === "notice" && isSoftNotice(noticeSubtype(it.id))) continue;
      return it.kind === "user" && userIsWake(it.id);
    }
    return false;
  };
  const out: RenderItem[] = [];
  let i = 0;
  while (i < plan.length) {
    const item = plan[i];
    if (item.kind !== "ai") {
      out.push(item);
      i++;
      continue;
    }
    const ids = [...item.ids];
    const markers: RoundMarker[] = [];
    let j = i + 1;
    for (; j < plan.length; j++) {
      const nxt = plan[j];
      if (nxt.kind === "ai") {
        ids.push(...nxt.ids);
        continue;
      }
      if (nxt.kind === "notice" && isSoftNotice(noticeSubtype(nxt.id))) {
        markers.push({ markerKind: "notice", id: nxt.id, after: ids.length });
        continue;
      }
      if (nxt.kind === "user" && userIsInjected(nxt.id)) {
        markers.push({
          markerKind: userIsAgentMessage(nxt.id) ? "agent" : "user",
          id: nxt.id,
          after: ids.length,
        });
        continue;
      }
      if (nxt.kind === "user" && userIsWake(nxt.id)) {
        markers.push({ markerKind: "user", id: nxt.id, after: ids.length });
        continue;
      }
      if (nxt.kind === "turn_result" && !resultIsError(nxt.id) && continuesAfterResult(j)) continue;
      // A real new prompt, turn_result, error or hard notice ends the response (and this round).
      break;
    }
    out.push(markers.length ? { kind: "ai", ids, markers } : { kind: "ai", ids });
    i = j;
  }
  return out;
}

// Memoised on `timeline` identity: turn roles never change, so the plan is stable while
// the agent streams (timeline ref unchanged) and recomputes only when an entry is added.
const renderPlanCache = new Map<string, { timeline: TimelineEntry[]; result: RenderItem[] }>();

export const useTimelineRender = (session: string): RenderItem[] =>
  useConversationStore((s) => {
    const entry = s.sessions[session];
    if (!entry) return EMPTY_PLAN;
    const cached = renderPlanCache.get(session);
    if (cached && cached.timeline === entry.timeline) return cached.result;
    const result = planTimelineRender(entry);
    renderPlanCache.set(session, { timeline: entry.timeline, result });
    return result;
  });

export const useToolResult = (
  session: string,
  toolUseId: string,
): ToolResult | undefined =>
  useConversationStore((s) => s.sessions[session]?.toolResults[toolUseId]);

/** True if ANY of these tool_use ids has an error result. Lets a grouped run
 *  section surface a failure (and auto-expand) without expanding every row. Returns
 *  a primitive, so the default equality re-renders the section only on flip. */
export const useRunErrored = (session: string, ids: string[]): boolean =>
  useConversationStore((s) => {
    const tr = s.sessions[session]?.toolResults;
    if (!tr) return false;
    for (const id of ids) if (tr[id]?.isError) return true;
    return false;
  });

export const useTurnResult = (
  session: string,
  id: string,
): TurnResultMeta | undefined =>
  useConversationStore((s) => s.sessions[session]?.turnResults[id]);

export const useNotice = (session: string, id: string): NoticeItem | undefined =>
  useConversationStore((s) => s.sessions[session]?.notices[id]);

export const useError = (session: string, id: string): ErrorItem | undefined =>
  useConversationStore((s) => s.sessions[session]?.errors[id]);

export const usePendingPermissions = (
  session: string,
): PermissionRequestPayload[] =>
  useConversationStore(
    useShallow((s) => s.sessions[session]?.pendingPermissions ?? EMPTY_PERMS),
  );

/** The permission wait of ONE tool call (`undefined` when it never waited). */
export const usePermissionWait = (session: string, toolUseId: string): PermissionWait | undefined =>
  useConversationStore((s) => s.sessions[session]?.permissionWaits[toolUseId]);

/** Subscribe to the pending permission for ONE tool_use, or undefined. Unlike
 *  {@link usePendingPermissions} this does not observe the whole array: add/remove preserve the
 *  existing request object references, so `.find` returns a stable ref (Object.is-equal) and a
 *  permission raised/answered for another tool in the session never re-renders this subscriber. */
export const usePendingPermission = (
  session: string,
  toolUseId: string,
): PermissionRequestPayload | undefined =>
  useConversationStore((s) =>
    s.sessions[session]?.pendingPermissions.find((p) => p.tool_use_id === toolUseId),
  );

export const useSubThread = (
  session: string,
  parentToolUseId: string,
): string[] =>
  useConversationStore(
    useShallow((s) => s.sessions[session]?.subThreads[parentToolUseId] ?? EMPTY_IDS),
  );

/** The `prompt` an `Agent`/`Task` tool_use was launched with — read from the spawning
 *  tool_use block. A drill-down (AgentBar / FlightDeck badge) only has the
 *  `BackgroundTask` (no prompt), so it looks it up here to prepend it to the live
 *  sub-thread, which streams ONLY the sub-agent's replies. Scans turns lazily (called
 *  only while a transcript popover is open) and returns a primitive → no spurious
 *  re-renders. */
export const useSubAgentPrompt = (
  session: string,
  toolUseId: string,
): string | null =>
  useConversationStore((s) => {
    const entry = s.sessions[session];
    if (!entry || !toolUseId) return null;
    for (const id in entry.turns) {
      for (const b of entry.turns[id].blocks) {
        if (b.type === "tool_use" && b.id === toolUseId) {
          const p = (b.input as { prompt?: unknown } | null)?.prompt;
          return typeof p === "string" ? p : null;
        }
      }
    }
    return null;
  });

/**
 * The tool_use id a sub-agent task's LIVE messages stream under (their
 * `parent_tool_use_id`) — what a drill-down keys its live sub-thread and prompt on. Usually
 * the task's own `tool_use_id`. A sub-agent woken by `SendMessage` (`woken_by`) after a
 * reload, though, may carry the SendMessage's id when the socle could not re-key it onto
 * its launch (a session hosted on another machine has no sidecar to read here), while its
 * messages keep streaming under the LAUNCHING `Agent`. That launch is found from the
 * rehydrated transcript: the `Agent`/`Task` block whose result gave the agent its id
 * ({@link launchAgentId}).
 */
export function agentStreamKey(entry: SessionEntry | undefined, task: BackgroundTask): string | null {
  const own = task.tool_use_id;
  const agentId = task.agent_id;
  if (!entry || task.woken_by == null || !agentId) return own;
  // Usually already keyed on its launch (re-keyed by the socle, or a warm wake): settle that
  // with id comparisons alone — this runs on every store update while the popover is open.
  const launches: string[] = [];
  for (const id in entry.turns) {
    for (const b of entry.turns[id].blocks) {
      if (b.type !== "tool_use" || (b.name !== "Agent" && b.name !== "Task")) continue;
      if (b.id === own) return own;
      launches.push(b.id);
    }
  }
  // The launch that gave this agent its id — exact, never one that merely mentions it.
  return launches.find((id) => launchAgentId(entry.toolResults[id]?.content) === agentId) ?? own;
}

/** Per-`toolResults` memo for {@link agentLaunchBlock}: a launch is found through its result,
 *  so the answer can only change when a result arrives (a new `toolResults` object). */
type ToolUseBlock = Extract<NormalizedBlock, { type: "tool_use" }>;
const launchMemo = new WeakMap<SessionEntry["toolResults"], Map<string, ToolUseBlock | null>>();

/**
 * The `Agent`/`Task` tool_use that launched the sub-agent `agentId` — the block whose result
 * gave the agent its id ({@link launchAgentId}: the background ack, or a foreground report's
 * trailer). Read from the thread itself, so it answers on a reloaded conversation too, where
 * the background-task registry is empty. Null when the launch isn't in this thread.
 */
export function agentLaunchBlock(entry: SessionEntry | undefined, agentId: string | null): ToolUseBlock | null {
  if (!entry || !agentId) return null;
  let memo = launchMemo.get(entry.toolResults);
  if (!memo) launchMemo.set(entry.toolResults, (memo = new Map()));
  const hit = memo.get(agentId);
  if (hit !== undefined) return hit;
  let found: ToolUseBlock | null = null;
  for (const id in entry.turns) {
    for (const b of entry.turns[id].blocks) {
      if (b.type !== "tool_use" || (b.name !== "Agent" && b.name !== "Task")) continue;
      if (launchAgentId(entry.toolResults[b.id]?.content) === agentId) found = b;
    }
  }
  memo.set(agentId, found);
  return found;
}

/** {@link agentLaunchBlock} as a hook. The block is a stable store reference. */
export const useAgentLaunchBlock = (session: string, agentId: string | null): ToolUseBlock | null =>
  useConversationStore((s) => agentLaunchBlock(s.sessions[session], agentId));

/** The main-thread `SendMessage` `sendId` as recorded when it was sent (see
 *  `SessionEntry.wakes`), or undefined — e.g. no id. A stable reference. */
export const useAgentWake = (session: string, sendId: string | null): AgentWake | undefined =>
  useConversationStore((s) => (sendId ? s.sessions[session]?.wakes[sendId] : undefined));

/**
 * Does turn `turnId` come AFTER the turn holding tool_use `toolUseId` in the main timeline?
 * For a sub-agent's hand-back (a user turn) and the `SendMessage` that woke the agent's
 * current run (`BackgroundTask.woken_by`): only then is that report the woken run's — one
 * BEFORE it closed an earlier run. False when either is not in the timeline. Pure.
 */
export function turnFollowsToolUse(entry: SessionEntry | undefined, turnId: string, toolUseId: string): boolean {
  if (!entry) return false;
  let toolAt = -1;
  let turnAt = -1;
  entry.timeline.forEach((t, i) => {
    if (t.kind !== "turn") return;
    if (t.id === turnId) turnAt = i;
    if (toolAt === -1 && entry.turns[t.id]?.blocks.some((b) => b.type === "tool_use" && b.id === toolUseId)) toolAt = i;
  });
  return toolAt !== -1 && turnAt > toolAt;
}

/** {@link agentStreamKey} for a drill-down's task (`null` when none is open). Scans turns
 *  only for a woken task, only while its popover is open, and returns a primitive → no
 *  spurious re-renders (same contract as {@link useSubAgentPrompt}). */
export const useAgentStreamKey = (session: string, task: BackgroundTask | null): string | null =>
  useConversationStore((s) => (task ? agentStreamKey(s.sessions[session], task) : null));

/**
 * tool_use ids of the sub-agents (`Agent`/`Task`) this conversation launched DETACHED
 * (`run_in_background: true`). Captured at write time (see `bgAgentIds` in the
 * reducer), so this is an O(1) field read — shallow-compared, re-renders only when a
 * new detached sub-agent appears. Detached sub-agents show in the pinned AgentBar,
 * not inline; the inline card suppresses itself for them. */
export const useBackgroundAgentIds = (session: string): string[] =>
  useConversationStore(
    useShallow((s) => s.sessions[session]?.bgAgentIds ?? EMPTY_IDS),
  );

/** The conversation's current to-do list (raw items, in agent order). */
export const useTodos = (session: string): TodoItem[] =>
  useConversationStore(
    useShallow((s) => s.sessions[session]?.todos ?? EMPTY_TODOS),
  );

/** Derived progress summary (counts + current item) for the conversation's todos.
 *  Shallow-compared so it only re-renders when the underlying list changes. */
export const useTodoSummary = (session: string): TodoSummary =>
  useConversationStore(
    useShallow((s) => todoSummary(s.sessions[session]?.todos ?? EMPTY_TODOS)),
  );

/**
 * Chronological (oldest→newest) list of the user's OWN messages in this
 * conversation — the root-level `role:"user"` turns, in timeline order. Drives the
 * composer's ↑/↓ shell-style history recall. Blank messages are dropped and
 * consecutive duplicates collapsed, like a shell history. Sub-agent (Task) user
 * turns (`parentToolUseId !== null`) are excluded. Shallow-compared so it only
 * re-renders when the user actually sends a new (distinct) message. */
/** The id `addUserTurn` gives an optimistic bubble (`user_<seq>`); a turn from the stream or
 *  from history is keyed by its transcript uuid. */
const LOCAL_SEND_ID = /^user_\d+$/;

/**
 * The messages the user sent from THIS Mac that END the timeline — optimistic bubbles with
 * nothing of the stream after them — oldest first. What a remote reattach replay of the whole
 * history must land ABOVE (see the event router's `heldSends`). Pure.
 */
export function trailingLocalSends(entry: SessionEntry | undefined): string[] {
  if (!entry) return EMPTY_STRINGS;
  const ids: string[] = [];
  for (let i = entry.timeline.length - 1; i >= 0; i--) {
    const e = entry.timeline[i];
    if (e.kind !== "turn" || !LOCAL_SEND_ID.test(e.id) || entry.turns[e.id]?.role !== "user") break;
    ids.unshift(e.id);
  }
  return ids.length ? ids : EMPTY_STRINGS;
}

/**
 * The messages the user sent from THIS Mac that sit at or after the first of `ids` on the
 * timeline, in timeline order. A message held below a replayed history (see
 * {@link trailingLocalSends}) moves together with every message sent after it: one sent while
 * the replay was still coming in followed it, and must still follow it once it has moved.
 * Pure.
 */
export function localSendsFrom(entry: SessionEntry | undefined, ids: string[]): string[] {
  if (!entry || ids.length === 0) return EMPTY_STRINGS;
  const wanted = new Set(ids);
  const start = entry.timeline.findIndex((e) => e.kind === "turn" && wanted.has(e.id));
  if (start < 0) return EMPTY_STRINGS;
  const out: string[] = [];
  for (const e of entry.timeline.slice(start)) {
    if (e.kind === "turn" && LOCAL_SEND_ID.test(e.id) && entry.turns[e.id]?.role === "user") out.push(e.id);
  }
  return out;
}

/**
 * The user's OWN messages in a session, chronological — the root-level `role:"user"`
 * turns in timeline order. Blank messages are dropped and consecutive duplicates
 * collapsed (like a shell history); sub-agent (Task) user turns
 * (`parentToolUseId !== null`) are excluded, as are CLI-injected special messages
 * (`<task-notification>` &c. — Claude talking to itself, not the human), which arrive
 * as `role:"user"` turns but are NOT something the user sent. Pure (no hook, no memo)
 * so it is unit-testable; the hook below memoises it. */
export function selectUserMessageHistory(entry: SessionEntry | undefined): string[] {
  const marks = selectUserMessageMarks(entry);
  if (!marks.length) return EMPTY_STRINGS;
  const out: string[] = [];
  for (const m of marks) {
    if (!m.text.trim()) continue; // image-only turn: nothing to recall in the composer
    if (out.length && out[out.length - 1] === m.text) continue; // collapse consecutive dups
    out.push(m.text);
  }
  return out.length ? out : EMPTY_STRINGS;
}

/** One of the user's own messages, with the turn id that anchors it in the rendered
 *  thread (`data-user-turn`). `text` is empty for an image-only send. */
export interface UserMessageMark {
  id: string;
  text: string;
}

const EMPTY_MARKS: UserMessageMark[] = [];

/**
 * The same set of messages as {@link selectUserMessageHistory}, but carrying each turn's
 * id and WITHOUT collapsing consecutive duplicates. Drives the message minimap, where
 * every user bubble needs its own bar: two identical consecutive sends are two distinct
 * places in the thread, and collapsing them would leave the second unreachable. (The
 * collapse in the history above is shell-recall semantics — a different purpose.)
 *
 * An IMAGE-ONLY send is included too (empty text, joined images): it is a bubble in the
 * thread, so it must be navigable. The history above drops it instead — there is nothing
 * to recall into the composer. That also keeps parity with a reloaded conversation, where
 * the transcript reader gives such a turn an `[image]` placeholder text.
 *
 * Pure (no hook, no memo) so it is unit-testable; the hook below memoises it.
 */
export function selectUserMessageMarks(entry: SessionEntry | undefined): UserMessageMark[] {
  if (!entry) return EMPTY_MARKS;
  const out: UserMessageMark[] = [];
  for (const t of entry.timeline) {
    if (t.kind !== "turn") continue;
    const turn = entry.turns[t.id];
    if (!turn || turn.role !== "user" || turn.parentToolUseId !== null) continue;
    const text = turn.streamingText;
    if (!text.trim() && !turn.images?.length) continue;
    // Skip CLI-injected markers (task-notification…): they're rendered as a dedicated
    // card, never a user bubble — so they must not count as "the user's last message"
    // in the preview/pin or the composer's recall history.
    if (text.trim() && parseSpecialMessage(text)) continue;
    out.push({ id: t.id, text });
  }
  return out.length ? out : EMPTY_MARKS;
}

// Memoised by `timeline` identity: the set of user root-turns (and their text, set
// once at creation, never streamed into) changes ONLY when a new timeline entry is
// pushed — the per-token streaming path replaces `turns` but keeps the same
// `timeline` reference. So while the agent streams a reply, this returns the cached
// array (same reference) instead of re-walking the whole history on every token.
const userHistoryCache = new Map<string, { timeline: TimelineEntry[]; result: string[] }>();

/** `selectUserMessageHistory` cached per session on the `timeline` reference. Pure
 *  (the cache is an arg-free module singleton) so the memo invariant is testable. */
export function memoizedUserMessageHistory(
  session: string,
  entry: SessionEntry | undefined,
): string[] {
  if (!entry) return EMPTY_STRINGS;
  const cached = userHistoryCache.get(session);
  if (cached && cached.timeline === entry.timeline) return cached.result;
  const result = selectUserMessageHistory(entry);
  userHistoryCache.set(session, { timeline: entry.timeline, result });
  return result;
}

export const useUserMessageHistory = (session: string): string[] =>
  useConversationStore(
    useShallow((s) => memoizedUserMessageHistory(session, s.sessions[session])),
  );

// Same memo discipline as the history above, and it must be a memo rather than a
// `useShallow`: the marks are OBJECTS, so a fresh walk would hand back new identities on
// every streamed token and re-render the minimap continuously. Caching on the `timeline`
// reference means the array (and each mark in it) keeps its identity until a turn is
// actually appended.
const userMarksCache = new Map<string, { timeline: TimelineEntry[]; result: UserMessageMark[] }>();

/** `selectUserMessageMarks` cached per session on the `timeline` reference. */
export function memoizedUserMessageMarks(
  session: string,
  entry: SessionEntry | undefined,
): UserMessageMark[] {
  if (!entry) return EMPTY_MARKS;
  const cached = userMarksCache.get(session);
  if (cached && cached.timeline === entry.timeline) return cached.result;
  const result = selectUserMessageMarks(entry);
  userMarksCache.set(session, { timeline: entry.timeline, result });
  return result;
}

/** The user's own messages (id + text) for the message minimap. */
export const useUserMessageMarks = (session: string): UserMessageMark[] =>
  useConversationStore((s) => memoizedUserMessageMarks(session, s.sessions[session]));

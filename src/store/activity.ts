// "What is the agent doing right now?" — derived from the live stream, so it
// always says something concrete even when the agent doesn't use TodoWrite. We
// read the most recent main-thread tool_use ("Read App.tsx", "Run pnpm test"),
// fall back to the current to-do, then to "writing"/"thinking". Pure + testable;
// the React hook `useActivityLabel` renders it (and swaps the generic "Thinking…"
// for the playful word). Shared by the conversation thread's working indicator and
// the FlightDeck card, so they never describe the agent differently.
import type { JsonValue, SessionEntry } from "./types";
import { todoSummary } from "./todos";
import { field } from "../agent/ask";
import { mcpStepLabel } from "../agent/toolNames";
import { hostOf } from "../features/conversation/webResults";
import { flightdeckStepLabel } from "../features/conversation/flightdeckTool";
import { useConversationStore } from "./conversationStore";
import { useNow } from "../ui/useNow";
import { thinkingWord, THINKING_ACCRUAL_CAP_MS } from "./thinkingWords";

function basename(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

function truncate(s: string, n: number): string {
  const t = s.trim().replace(/\s+/g, " ");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

/**
 * A human phrase for a tool_use: short English verb + its most telling argument
 * ("Read App.tsx", "Run pnpm test"). English by request — the tool action names
 * read like the claude.ai/code transcript. The in-flight indicator names a tool like its
 * settled step row does (see `liveToolLabel`), so the two never disagree. (The generic working
 * states — "Thinking…", "Writing a reply…" — live in describeActivity.)
 */
export function toolActivityLabel(name: string, input: JsonValue): string {
  const fp = field(input, "file_path");
  const base = fp ? basename(fp) : null;
  switch (name) {
    case "Read":
      return base ? `Read ${base}` : "Read a file";
    case "Edit":
    case "MultiEdit":
      return base ? `Edit ${base}` : "Edit a file";
    case "Write":
      return base ? `Write ${base}` : "Write a file";
    case "NotebookEdit": {
      const nb = field(input, "notebook_path");
      return nb ? `Edit ${basename(nb)}` : "Edit a notebook";
    }
    case "Bash": {
      const c = field(input, "command");
      return c ? `Run ${truncate(c, 38)}` : "Run a command";
    }
    case "Grep": {
      const p = field(input, "pattern");
      return p ? `Search "${truncate(p, 28)}"` : "Search the code";
    }
    case "Glob": {
      const p = field(input, "pattern");
      return p ? `Find ${truncate(p, 28)}` : "Find files";
    }
    // `Agent` is the wire name of the sub-agent tool (was `Task`); keep `Task` as an
    // alias so resumed/old transcripts still label correctly.
    case "Agent":
    case "Task": {
      const d = field(input, "description");
      return d ? `Sub-agent: ${truncate(d, 28)}` : "Delegate to a sub-agent";
    }
    case "WebFetch": {
      const u = field(input, "url");
      // hostOf returns the raw input verbatim on a parse failure (scheme-less url),
      // so truncate like every other arg-bearing label to avoid a long leak.
      return u ? `Fetch ${truncate(hostOf(u), 28)}` : "Fetch a web page";
    }
    case "WebSearch": {
      const q = field(input, "query");
      return q ? `Search "${truncate(q, 26)}"` : "Search the web";
    }
    case "TodoWrite":
      return "Update the plan";
    case "AskUserQuestion": {
      const qs =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, JsonValue>).questions
          : undefined;
      const n = Array.isArray(qs) ? qs.length : 0;
      return n ? `Ask ${n} question${n > 1 ? "s" : ""}` : "Ask a question";
    }
    // A skill/command invocation: name it directly so the step reads "Skill : code-review"
    // without having to expand the box.
    case "Skill": {
      const s = field(input, "skill");
      return s && s.trim() ? `Skill : ${s.trim()}` : "Skill";
    }
    default: {
      // A call to the app's own MCP server reads like its settled step row ("List
      // conversations"). No name resolver here: a target reads "a conversation" until the row.
      const fd = flightdeckStepLabel(name, input);
      if (fd) return fd;
      // MCP tools arrive as `mcp__<server>__<tool>` — show "<server> : <tool>" instead
      // of the raw wire name. Falls through to the generic "<name>…" otherwise.
      const mcp = mcpStepLabel(name);
      return mcp ?? `${name}…`;
    }
  }
}

export interface ToolUseRef {
  id: string;
  name: string;
  input: JsonValue;
}

/** The live line's name for an in-flight tool: what its step row will read — the agent's own
 *  `description` for a shell command or a sub-agent ("Run the tests"), never the raw command —
 *  else the verb + argument phrase. Pure. */
export function liveToolLabel(name: string, input: JsonValue): string {
  if (name === "Bash" || name === "Agent" || name === "Task") {
    const d = field(input, "description");
    if (d && d.trim()) return d.trim();
  }
  return toolActivityLabel(name, input);
}

/**
 * The tool the agent is running RIGHT NOW: the most-recent UNRESOLVED tool_use of
 * the CURRENT main-thread turn. We stop at the first main turn we hit (scanning
 * newest-first): if it's the user's just-sent message — or an assistant turn with
 * no unresolved tool — nothing is in flight. We never fall through to an older
 * turn, so a finished (or interrupted, result-less) tool from a previous turn can't
 * leak into the next turn's activity line. Scanning the current turn's blocks
 * newest-first also surfaces a slow Read still running when a later parallel tool
 * (batched in the same message) already returned.
 */
export function lastInFlightMainToolUse(entry: SessionEntry): ToolUseRef | null {
  for (let i = entry.timeline.length - 1; i >= 0; i--) {
    const e = entry.timeline[i];
    if (e.kind !== "turn") continue;
    const turn = entry.turns[e.id];
    if (!turn || turn.parentToolUseId !== null) continue; // skip sub-agent turns
    // The latest MAIN turn. If it's the user's message, the agent hasn't acted yet.
    if (turn.role !== "assistant") return null;
    for (let b = turn.blocks.length - 1; b >= 0; b--) {
      const blk = turn.blocks[b];
      if (blk.type === "tool_use" && !entry.toolResults[blk.id])
        return { id: blk.id, name: blk.name, input: blk.input };
    }
    return null; // current turn has nothing in flight — don't look at older turns
  }
  return null;
}

/** Is a main-thread assistant turn currently streaming visible text? */
function isStreamingText(entry: SessionEntry): boolean {
  for (const id in entry.turns) {
    const t = entry.turns[id];
    if (
      t.role === "assistant" &&
      t.parentToolUseId === null &&
      t.status === "streaming" &&
      t.streamingText.trim() !== ""
    )
      return true;
  }
  return false;
}

/** The working line while the CLI compacts the conversation. */
export const COMPACTING_LABEL = "Compacting conversation…";

/**
 * WHAT kind of work the activity line describes — the label's source, kept apart from its
 * wording so a consumer can pick a visual by kind (the activity orb's shape, see
 * `agent/orbState.ts`) without re-parsing a phrase. `tool` carries the raw wire name of the
 * in-flight tool (`Read`, `Bash`, `mcp__tosse__get_tasks`, Codex's `ApplyPatch`…).
 */
export type ActivityKind =
  | { kind: "compacting" }
  | { kind: "tool"; name: string }
  | { kind: "todo" }
  | { kind: "writing" }
  | { kind: "thinking" };

/**
 * Single classification of "what's happening now", so describeActivity and isGenericThinking
 * never disagree. Priority: a compaction in progress → a tool in flight (most concrete) → the
 * current to-do's active phrasing → writing a reply → the generic "thinking" state (nothing
 * else in flight). Never the raw protocol hint ("requesting"). `generic` marks the last-resort thinking state — the
 * ONLY case the playful word ladder substitutes. `source` says which of those it was.
 */
function classifyActivity(entry: SessionEntry): { generic: boolean; label: string; source: ActivityKind } {
  // The CLI is summarizing the conversation (`system/status` "compacting"): it says so itself,
  // and it trumps everything else — no tool or reply makes progress until it ends.
  if (entry.state.activity === "compacting")
    return { generic: false, label: COMPACTING_LABEL, source: { kind: "compacting" } };

  const tool = lastInFlightMainToolUse(entry);
  if (tool)
    return {
      generic: false,
      label: liveToolLabel(tool.name, tool.input),
      source: { kind: "tool", name: tool.name },
    };

  const current = todoSummary(entry.todos).current;
  if (current?.activeForm) return { generic: false, label: current.activeForm, source: { kind: "todo" } };

  if (isStreamingText(entry)) return { generic: false, label: "Writing a reply…", source: { kind: "writing" } };

  return { generic: true, label: "Thinking…", source: { kind: "thinking" } };
}

/** The kind of work in flight (see {@link ActivityKind}); `thinking` without an entry. Pure. */
export function activityKind(entry: SessionEntry | undefined): ActivityKind {
  return entry ? classifyActivity(entry).source : { kind: "thinking" };
}

/**
 * A live, human "what's happening now" line — the raw activity WITHOUT the playful word
 * substitution (that lives in `useActivityLabel`, which needs live time). Pure + testable.
 */
export function describeActivity(entry: SessionEntry | undefined): string {
  if (!entry) return "Working…";
  return classifyActivity(entry).label;
}

/** True when the activity is the generic "Thinking…" state — where the playful word applies. */
export function isGenericThinking(entry: SessionEntry | undefined): boolean {
  return !!entry && classifyActivity(entry).generic;
}

/**
 * Cumulative time (ms) the generic "Thinking…" spinner has been shown across the whole
 * discussion: the sealed total plus the open spell in flight (`now - thinkingSince`). This is
 * what the user actually watches — NOT internal reasoning-block time, which is often ~0 and left
 * the word stuck on the anchor. Accrued by the global ticker (see `accrueThinking`); in-memory →
 * resets on reload. `now` is passed in so callers can tick it via `useNow`.
 */
export function cumulativeThinkingMs(entry: SessionEntry, now: number): number {
  // Cap the live open spell like the ticker does, so a render right after wake (before the next
  // tick advances thinkingSince) can't briefly spike the tier.
  const live =
    entry.thinkingSince != null
      ? Math.min(Math.max(0, now - entry.thinkingSince), THINKING_ACCRUAL_CAP_MS)
      : 0;
  return entry.thinkingMs + live;
}

/**
 * The activity label to render: the concrete action (tool/to-do/writing) verbatim, or — in the
 * generic "Thinking…" state — the playful word for the discussion's cumulative thinking time.
 * `useNow` re-renders once a second so live cumulative time (and thus the tier / the 40 s word
 * rotation) advances; it's cheap because the working indicator is mounted only while active.
 */
export function useActivityLabel(convId: string): string {
  const entry = useConversationStore((s) => s.sessions[convId]);
  const now = useNow(1000);
  if (!entry) return "Working…";
  const { generic, label } = classifyActivity(entry);
  if (!generic) return label;
  return thinkingWord(cumulativeThinkingMs(entry, now), entry.turnCount, convId) + "…";
}

/**
 * True while the live line names THOUGHT rather than an action — the generic thinking state or
 * the reply being written. The conversation's working line shimmers then (an action's name stays
 * still: it is a fact, not a mood).
 */
export function useActivityIsThought(convId: string): boolean {
  return useConversationStore((s) => {
    const k = activityKind(s.sessions[convId]).kind;
    return k === "thinking" || k === "writing";
  });
}

/**
 * What a sub-agent is doing right now, read from its live sub-thread (the turns streamed under
 * the `Agent` tool_use that launched it): its in-flight tool, named like a step row; else
 * "Writing…" while it streams its answer; else the last tool it used. `null` before it acts.
 * Primitive result → re-renders only when the line changes.
 */
export function useSubAgentActivity(convId: string, parentToolUseId: string): string | null {
  return useConversationStore((s) => {
    const entry = s.sessions[convId];
    const ids = entry?.subThreads[parentToolUseId];
    if (!entry || !ids || ids.length === 0) return null;
    for (let i = ids.length - 1; i >= 0; i--) {
      const t = entry.turns[ids[i]];
      if (!t || t.role !== "assistant") continue;
      for (let b = t.blocks.length - 1; b >= 0; b--) {
        const blk = t.blocks[b];
        if (blk.type === "tool_use" && !entry.toolResults[blk.id]) return liveToolLabel(blk.name, blk.input);
      }
      if (t.status === "streaming" && t.streamingText.trim() !== "") return "Writing…";
      for (let b = t.blocks.length - 1; b >= 0; b--) {
        const blk = t.blocks[b];
        if (blk.type === "tool_use") return liveToolLabel(blk.name, blk.input);
      }
    }
    return null;
  });
}

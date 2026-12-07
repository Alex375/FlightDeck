import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useConversationStore } from "./conversationStore";
import { runFooterFor, type RunFooter } from "../agent/runClock";
import { turnTraceOf } from "../features/conversation/stepTiming";
import type { ConversationItem, PermissionRequestPayload } from "../ipc/client";
import type { SessionStatePayload } from "./types";

// What the Instrument layout's turn trace draws from: the MAIN thread's tool calls
// (`mainToolCalls`), their frozen durations and the permission waits — kept across a stream stop
// (the finished runs' footers stay on screen), never counting a sub-agent's work as the turn's,
// and saying "unknown" (nothing drawn) rather than fabricating model time.

const store = () => useConversationStore.getState();
const entry = (s: string) => store().sessions[s]!;

function state(busy: boolean): SessionStatePayload {
  return {
    busy,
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
  } as SessionStatePayload;
}

const at = (ms: number) => vi.setSystemTime(new Date(ms));

function toolUse(s: string, msgId: string, toolUseId: string, parent: string | null = null, hydrating = false) {
  store().applyItem(
    s,
    {
      kind: "assistant_message",
      id: msgId,
      parent_tool_use_id: parent,
      blocks: [{ type: "tool_use", id: toolUseId, name: "Bash", input: {} }],
    } as ConversationItem,
    hydrating,
  );
}

function toolResult(s: string, toolUseId: string, parent: string | null = null, hydrating = false) {
  store().applyItem(
    s,
    {
      kind: "tool_result",
      tool_use_id: toolUseId,
      content: "ok",
      is_error: false,
      parent_tool_use_id: parent,
    } as ConversationItem,
    hydrating,
  );
}

function turnResult(s: string, uuid: string) {
  store().applyItem(s, {
    kind: "turn_result",
    subtype: "success",
    is_error: false,
    result: null,
    api_error_status: null,
    total_cost_usd: null,
    num_turns: 1,
    duration_ms: null,
    duration_api_ms: null,
    ttft_ms: null,
    usage: null,
    uuid,
  } as ConversationItem);
}

/** The footer of result `tr_<uuid>` — what RunTiming renders the trace for. */
function footer(s: string, uuid: string): RunFooter {
  const f = runFooterFor(entry(s).runClock, `tr_${uuid}`);
  if (!f || f === "hidden") throw new Error("no footer");
  return f;
}

/** The trace RunTiming draws under that footer (null: timing unknown, nothing drawn). */
function footerTrace(s: string, uuid: string) {
  const f = footer(s, uuid);
  const e = entry(s);
  return turnTraceOf(
    { start: f.startedAt, end: f.startedAt + f.mainMs },
    e.mainToolCalls,
    e.toolDurations,
    e.permissionWaits,
    false,
  );
}

/** A run: the user's Enter at 0, a 2-minute Bash, the answer at 125 s. */
function runWithATool(s: string) {
  store().resetSession(s);
  at(0);
  store().addUserTurn(s, "run the tests");
  at(100);
  store().applyState(s, state(true));
  at(2_000);
  toolUse(s, "m1", "toolu_bash");
  at(122_000);
  toolResult(s, "toolu_bash");
  at(125_000);
  turnResult(s, "r1");
  store().applyState(s, state(false));
}

const TRACE = [
  { kind: "model", start: 0, end: 2_000 },
  { kind: "tool", start: 2_000, end: 122_000 },
  { kind: "model", start: 122_000, end: 125_000 },
];

describe("turn trace across a stream stop", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a finished run's trace still shows its tool time after clearState", () => {
    const s = "trace-stop";
    runWithATool(s);
    expect(footerTrace(s, "r1")).toEqual(TRACE);
    at(200_000);
    store().clearState(s);
    // The footer survives the stop (runEndAll keeps the runs)…
    expect(footer(s, "r1").mainMs).toBe(125_000);
    // …and so does what its trace is drawn from: never one solid "model" bar.
    expect(footerTrace(s, "r1")).toEqual(TRACE);
  });

  it("clearState keeps a finished call's start (step bars) and drops the ones still in flight", () => {
    const s = "trace-stop-starts";
    runWithATool(s);
    at(130_000);
    store().addUserTurn(s, "again");
    store().applyState(s, state(true));
    at(131_000);
    toolUse(s, "m2", "toolu_running");
    store().clearState(s);
    expect(entry(s).toolStartedAt).toEqual({ toolu_bash: 2_000 });
    expect(entry(s).toolDurations).toEqual({ toolu_bash: 120_000 });
  });

  it("a call that lost its start to the stop and gets its result later is unknown, not instant", () => {
    const s = "trace-stop-late-result";
    runWithATool(s);
    at(130_000);
    store().addUserTurn(s, "again");
    store().applyState(s, state(true));
    at(131_000);
    toolUse(s, "m2", "toolu_long");
    store().clearState(s);
    // A remote server outlived the stop; its replay brings the call's result.
    toolResult(s, "toolu_long", null, true);
    expect(entry(s).mainToolCalls["toolu_long"]).toEqual({ at: 131_000, timed: false });
    // The finished run before it is untouched.
    expect(footerTrace(s, "r1")).toEqual(TRACE);
  });
});

describe("turn trace counts the main thread only", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a background sub-agent's tools are not the turn's tool time", () => {
    const s = "trace-bg-agent";
    store().resetSession(s);
    at(0);
    store().addUserTurn(s, "look into it in the background");
    at(100);
    store().applyState(s, state(true));
    at(1_000);
    toolUse(s, "m1", "toolu_agent");
    at(1_200);
    toolResult(s, "toolu_agent"); // the detached launch's ack
    // While the main thread writes its answer, the background agent runs a minute of Bash.
    at(2_000);
    toolUse(s, "sub1", "toolu_sub_bash", "toolu_agent");
    at(62_000);
    toolResult(s, "toolu_sub_bash", "toolu_agent");
    at(70_000);
    turnResult(s, "r1");
    store().applyState(s, state(false));
    expect(Object.keys(entry(s).mainToolCalls)).toEqual(["toolu_agent"]);
    expect(footerTrace(s, "r1")).toEqual([
      { kind: "model", start: 0, end: 1_000 },
      { kind: "tool", start: 1_000, end: 1_200 },
      { kind: "model", start: 1_200, end: 70_000 },
    ]);
  });

  it("a background sub-agent's permission prompt does not hold the turn; a foreground one's does", () => {
    const s = "trace-sub-wait";
    store().resetSession(s);
    at(0);
    store().addUserTurn(s, "go");
    store().applyState(s, state(true));
    // A foreground agent: its Agent call spans its work, its sub-agent's prompt holds it.
    at(1_000);
    toolUse(s, "m1", "toolu_fg");
    at(2_000);
    toolUse(s, "sub1", "toolu_fg_edit", "toolu_fg");
    store().enqueuePermission(s, perm("p1", "toolu_fg_edit"));
    at(5_000);
    store().removePermission(s, "p1");
    toolResult(s, "toolu_fg_edit", "toolu_fg");
    at(6_000);
    toolResult(s, "toolu_fg");
    // A background agent asks while the main thread writes.
    at(7_000);
    toolUse(s, "m2", "toolu_bg");
    toolResult(s, "toolu_bg");
    at(8_000);
    toolUse(s, "sub2", "toolu_bg_edit", "toolu_bg");
    store().enqueuePermission(s, perm("p2", "toolu_bg_edit"));
    at(12_000);
    store().removePermission(s, "p2");
    at(20_000);
    turnResult(s, "r1");
    expect(footerTrace(s, "r1")).toEqual([
      { kind: "model", start: 0, end: 1_000 },
      { kind: "tool", start: 1_000, end: 2_000 },
      { kind: "wait", start: 2_000, end: 5_000 },
      { kind: "tool", start: 5_000, end: 6_000 },
      { kind: "model", start: 6_000, end: 20_000 },
    ]);
  });
});

describe("turn trace with calls of unknown timing", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a main-thread call replayed while the turn runs makes the trace unknown", () => {
    const s = "trace-replayed";
    store().resetSession(s);
    at(0);
    store().addUserTurn(s, "go");
    store().applyState(s, state(true));
    at(1_000);
    toolUse(s, "m1", "toolu_live");
    at(3_000);
    toolResult(s, "toolu_live");
    // The remote link dropped; the replay brings a call (and its result) the Mac never saw.
    at(40_000);
    toolUse(s, "m2", "toolu_missed", null, true);
    toolResult(s, "toolu_missed", null, true);
    at(45_000);
    turnResult(s, "r1");
    expect(entry(s).mainToolCalls["toolu_missed"]).toEqual({ at: 40_000, timed: false });
    expect(footerTrace(s, "r1")).toBeNull();
  });

  it("a replay with no turn running records nothing: those calls belong to no measured run", () => {
    const s = "trace-history";
    store().resetSession(s);
    toolUse(s, "m1", "toolu_old", null, true);
    toolResult(s, "toolu_old", null, true);
    expect(entry(s).mainToolCalls).toEqual({});
  });

  it("a history merged in while a run is busy records none of its calls: that run's trace still draws", () => {
    const s = "trace-merge-history";
    store().resetSession(s);
    at(0);
    store().addUserTurn(s, "go");
    at(100);
    store().applyState(s, state(true));
    at(1_000);
    toolUse(s, "m_live", "toolu_live");
    at(3_000);
    toolResult(s, "toolu_live");
    // The thread is opened again mid-run: a history read that failed earlier (a server out of
    // reach) is retried, and the transcript's older turns are merged in around what is shown.
    at(4_000);
    store().mergeHistory(s, [
      { kind: "user_message", id: "u_old", text: "earlier", parent_tool_use_id: null, replay: false },
      {
        kind: "assistant_message",
        id: "m_old",
        parent_tool_use_id: null,
        blocks: [{ type: "tool_use", id: "toolu_old", name: "Bash", input: {} }],
      },
      { kind: "tool_result", tool_use_id: "toolu_old", content: "ok", is_error: false, parent_tool_use_id: null },
    ] as ConversationItem[]);
    // The older turn is placed above the run's turns, its call is never taken for the run's.
    expect(entry(s).timeline.map((l) => l.id).slice(0, 2)).toEqual(["u_old", "m_old"]);
    expect(Object.keys(entry(s).mainToolCalls)).toEqual(["toolu_live"]);
    at(10_000);
    turnResult(s, "r1");
    store().applyState(s, state(false));
    expect(footerTrace(s, "r1")).toEqual([
      { kind: "model", start: 0, end: 1_000 },
      { kind: "tool", start: 1_000, end: 3_000 },
      { kind: "model", start: 3_000, end: 10_000 },
    ]);
  });

  it("a history loaded while a run is busy, nothing shown yet, records none of its calls", () => {
    const s = "trace-history-busy";
    store().resetSession(s);
    at(0);
    store().applyState(s, state(true));
    at(5_000);
    store().applyItems(
      s,
      [
        {
          kind: "assistant_message",
          id: "m_old",
          parent_tool_use_id: null,
          blocks: [{ type: "tool_use", id: "toolu_old", name: "Bash", input: {} }],
        },
        { kind: "tool_result", tool_use_id: "toolu_old", content: "ok", is_error: false, parent_tool_use_id: null },
      ] as ConversationItem[],
      "history",
    );
    expect(entry(s).mainToolCalls).toEqual({});
  });

  it("a live call whose result is replayed has no known end", () => {
    const s = "trace-late-result";
    store().resetSession(s);
    at(0);
    store().addUserTurn(s, "go");
    store().applyState(s, state(true));
    at(1_000);
    toolUse(s, "m1", "toolu_cut");
    at(30_000);
    toolResult(s, "toolu_cut", null, true);
    expect(entry(s).mainToolCalls["toolu_cut"]).toEqual({ at: 1_000, timed: false });
  });

  it("a retracted call leaves the main calls with the rest of it", () => {
    const s = "trace-retracted";
    store().resetSession(s);
    at(0);
    store().applyState(s, state(true));
    toolUse(s, "m1", "toolu_kept");
    toolUse(s, "m2", "toolu_gone");
    store().applyItem(s, {
      kind: "retracted",
      messages: [
        { id: "m2", blocks: [{ type: "tool_use", id: "toolu_gone", name: "Bash", input: {} }], partial: false },
      ],
      tool_use_ids: ["toolu_gone"],
    } as unknown as ConversationItem);
    expect(Object.keys(entry(s).mainToolCalls)).toEqual(["toolu_kept"]);
  });
});

function perm(requestId: string, toolUseId: string): PermissionRequestPayload {
  return {
    request_id: requestId,
    tool_name: "Edit",
    tool_use_id: toolUseId,
    input: {},
    title: null,
    description: null,
  } as unknown as PermissionRequestPayload;
}

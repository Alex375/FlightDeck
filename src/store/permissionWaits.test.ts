import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { closeOpenWaits, closeWait, openWait, useConversationStore } from "./conversationStore";
import type { ConversationItem, PermissionRequestPayload } from "../ipc/client";

// How long each tool call waited on the user's permission — what the Instrument layout draws in
// amber inside the step's bar and in the turn's trace.

const store = () => useConversationStore.getState();
const waits = (s: string) => store().sessions[s]?.permissionWaits ?? {};

const request = (requestId: string, toolUseId: string) =>
  ({
    request_id: requestId,
    tool_name: "Edit",
    tool_use_id: toolUseId,
    input: {},
    title: null,
    description: null,
  }) as unknown as PermissionRequestPayload;

describe("permission waits (pure)", () => {
  it("opens a wait once — a re-sent request keeps the first stamp", () => {
    const a = openWait({}, "t1", 100);
    expect(a).toEqual({ t1: { from: 100, to: null } });
    expect(openWait(a, "t1", 500)).toBe(a);
  });
  it("reopens a closed wait from its first stamp — the call waits on the user again", () => {
    expect(openWait({ t1: { from: 100, to: 400 } }, "t1", 900)).toEqual({ t1: { from: 100, to: null } });
  });
  it("closes an open wait, and leaves a closed one alone", () => {
    const closed = closeWait({ t1: { from: 100, to: null } }, "t1", 400);
    expect(closed).toEqual({ t1: { from: 100, to: 400 } });
    expect(closeWait(closed, "t1", 900)).toBe(closed);
    expect(closeWait(closed, "unknown", 900)).toBe(closed);
  });
  it("closes every open wait at once, same map when none is open", () => {
    const m = { a: { from: 1, to: 5 }, b: { from: 2, to: null } };
    expect(closeOpenWaits(m, 9)).toEqual({ a: { from: 1, to: 5 }, b: { from: 2, to: 9 } });
    const done = { a: { from: 1, to: 5 } };
    expect(closeOpenWaits(done, 9)).toBe(done);
  });
});

describe("permission waits (store)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("times a request from its arrival to its answer", () => {
    const s = "perm-wait";
    store().ensureSession(s);
    vi.setSystemTime(new Date(1_000_000));
    store().enqueuePermission(s, request("r1", "toolu_edit"));
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: null });
    vi.setSystemTime(new Date(1_014_000));
    store().removePermission(s, "r1");
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: 1_014_000 });
  });

  it("a request re-delivered after a stream stop closed its wait waits again until answered", () => {
    // A remote conversation whose server outlived the Stop: clearState closes the wait but keeps
    // the card; the next attach re-delivers the same request (same request_id).
    const s = "perm-wait-redelivered";
    store().resetSession(s);
    vi.setSystemTime(new Date(1_000_000));
    store().enqueuePermission(s, request("r1", "toolu_edit"));
    vi.setSystemTime(new Date(1_010_000));
    store().clearState(s);
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: 1_010_000 });
    expect(store().sessions[s]?.pendingPermissions).toHaveLength(1);
    vi.setSystemTime(new Date(1_200_000));
    store().enqueuePermission(s, request("r1", "toolu_edit"));
    expect(store().sessions[s]?.pendingPermissions).toHaveLength(1); // still one card
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: null });
    vi.setSystemTime(new Date(1_500_000));
    store().removePermission(s, "r1");
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: 1_500_000 });
  });

  it("a request re-asked under a new id after the CLI withdrew it reopens the same wait", () => {
    const s = "perm-wait-reasked";
    store().resetSession(s);
    vi.setSystemTime(new Date(1_000_000));
    store().enqueuePermission(s, request("r1", "toolu_edit"));
    vi.setSystemTime(new Date(1_003_000));
    store().removePermission(s, "r1"); // withdrawn (a mode flip mid-check)
    vi.setSystemTime(new Date(1_003_100));
    store().enqueuePermission(s, request("r2", "toolu_edit"));
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: null });
    vi.setSystemTime(new Date(1_020_000));
    store().removePermission(s, "r2");
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: 1_020_000 });
  });

  it("a replayed footer that puts back the later turns' prompts puts back their waits too", () => {
    // The transcript shows two turns, the second asking for a permission; the daemon's whole-
    // history replay then re-delivers turn 1's footer, placed inside the shown history — it
    // closes turn 1, not the turn still waiting on the user.
    const s = "perm-wait-replay-merge";
    store().resetSession(s);
    const said = (id: string) => ({
      kind: "assistant_message",
      id,
      parent_tool_use_id: null,
      turn_id: null,
      blocks: [{ type: "text", text: "a" }],
    });
    const transcript = [
      { kind: "user_message", id: "u1", text: "one", parent_tool_use_id: null, replay: false },
      said("m1"),
      { kind: "user_message", id: "u2", text: "two", parent_tool_use_id: null, replay: false },
      {
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        turn_id: null,
        blocks: [{ type: "tool_use", id: "toolu_edit", name: "Edit", input: {} }],
      },
    ] as unknown as ConversationItem[];
    store().applyItems(s, transcript, true);
    store().reanchorReplay(s);
    vi.setSystemTime(new Date(1_000_000));
    store().enqueuePermission(s, request("r1", "toolu_edit"));
    store().beginReplayMerge(s);
    vi.setSystemTime(new Date(1_005_000));
    store().applyItems(
      s,
      [
        { kind: "user_message", id: "u1", text: "one", parent_tool_use_id: null, replay: true },
        { kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null },
        said("m1"),
        {
          kind: "turn_result",
          subtype: "success",
          is_error: false,
          result: null,
          api_error_status: null,
          total_cost_usd: null,
          num_turns: 1,
          duration_ms: 1000,
          duration_api_ms: null,
          ttft_ms: null,
          usage: null,
          uuid: "r1",
        },
      ] as unknown as ConversationItem[],
      true,
      true,
    );
    store().endReplayMerge(s);
    expect(store().sessions[s]?.pendingPermissions.map((p) => p.request_id)).toEqual(["r1"]);
    expect(waits(s)["toolu_edit"]).toEqual({ from: 1_000_000, to: null });
  });
});

import { describe, expect, it } from "vitest";
import type { ConversationItem } from "../../ipc/client";
import { useConversationStore } from "../../store/conversationStore";
import { lastTurnWasStopped } from "./continueAfterStop";

const store = () => useConversationStore.getState();

const user = (id: string, text = "do it"): ConversationItem => ({
  kind: "user_message",
  id,
  text,
  parent_tool_use_id: null,
  replay: false,
  mid_turn: false,
});
const assistant = (id: string, parent: string | null = null): ConversationItem => ({
  kind: "assistant_message",
  id,
  blocks: [{ type: "text", text: "on it" }],
  parent_tool_use_id: parent,
});
const notice = (subtype: string): ConversationItem => ({
  kind: "notice",
  subtype,
  detail: { message: "x" },
});
const result = (subtype: string): ConversationItem => ({
  kind: "turn_result",
  subtype,
  is_error: false,
  result: null,
  api_error_status: null,
  total_cost_usd: null,
  num_turns: 1,
  duration_ms: 1000,
  duration_api_ms: 500,
  ttft_ms: null,
  usage: null,
});

let n = 0;
function stoppedAfter(...items: ConversationItem[]): boolean {
  const session = `continue-${n++}`;
  store().ensureSession(session);
  for (const item of items) store().applyItem(session, item);
  return lastTurnWasStopped(store().sessions[session]);
}

describe("lastTurnWasStopped", () => {
  it("is true once the user stopped the turn", () => {
    expect(
      stoppedAfter(user("u1"), assistant("a1"), notice("interrupted"), result("interrupted")),
    ).toBe(true);
  });

  it("is true on a reloaded transcript, which only has the notice", () => {
    expect(stoppedAfter(user("u1"), assistant("a1"), notice("interrupted"))).toBe(true);
  });

  it("survives a setting change and a background sub-agent still talking", () => {
    expect(
      stoppedAfter(
        user("u1"),
        result("interrupted"),
        notice("control_change"),
        assistant("sub1", "toolu_agent"),
      ),
    ).toBe(true);
  });

  it("is false after a turn that ended on its own", () => {
    expect(stoppedAfter(user("u1"), assistant("a1"), result("success"))).toBe(false);
  });

  it("is false as soon as a message follows the stop", () => {
    expect(stoppedAfter(user("u1"), result("interrupted"), user("u2", "Continue"))).toBe(false);
  });

  it("is false for an empty or unknown conversation", () => {
    expect(stoppedAfter()).toBe(false);
    expect(lastTurnWasStopped(undefined)).toBe(false);
  });
});

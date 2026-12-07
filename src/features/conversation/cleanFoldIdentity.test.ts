// The clean-output fold must keep its DOM IDENTITY across the live → settled transition.
//
// This is the invariant `CleanBlocks` was built around ("live → settled is just a prop change
// here, not a remount"), and the exit choreography nearly destroyed it: the animation wrapper
// was rendered ONLY while the round was live, so at the moment the answer arrived every child
// of an open fold changed element type at a stable key. React then tears the subtree down and
// rebuilds it — every expanded `ToolSection` and step row snaps shut, and a sub-agent transcript
// already fetched is thrown away.
//
// The pure-logic tests in cleanExit.test.ts CANNOT see this: it only exists once the real
// components render. So this mounts the real ConductorThread against a seeded store.
//
// ⚠️ "Settled" is not the render right after the turn ends. `live` is HELD (useHeldTrue) for
// LIVE_HOLD_MS past the drop of "running", and only THEN does the round settle — after which its
// last live rows are still flying into the block (cleanExit) for a staggered exit flight. Each of
// those three moments re-renders the fold through a different path, so the clock is faked and
// driven across all of them, and identity is checked at every step: asserting before the hold
// lets go would only ever look at the live render. A permission prompt no longer touches
// `live` at all (a pending question does not end the run) — the second test pins that.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConductorThread } from "./ConductorThread";
import { EXIT_MAX_SLOTS, EXIT_MS, exitDelayMs } from "./cleanExit";
import { LIVE_HOLD_MS } from "./useHeldTrue";
import { useConversationStore } from "../../store/conversationStore";
import { useDisplay } from "../../store/display";
import { useWorkFold } from "../../store/workFold";
import type { NormalizedBlock, SessionStatePayload } from "../../ipc/client";
import type { SessionEntry, Turn } from "../../store/types";

const SESSION = "conv-fold-identity";
const TURN = "a1";

let container: HTMLDivElement;
let root: Root;

function blocks(): NormalizedBlock[] {
  return [
    { type: "text", text: "Let me look." },
    { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
    { type: "tool_use", id: "t2", name: "Read", input: { file_path: "b.ts" } },
    { type: "tool_use", id: "t3", name: "Read", input: { file_path: "c.ts" } },
    { type: "tool_use", id: "t4", name: "Edit", input: { file_path: "d.ts" } },
    { type: "text", text: "Done." },
  ] as NormalizedBlock[];
}

/** A round whose work has all settled (every tool has a result) — so the fold holds work and
 *  the closing prose stays in clear, on both sides of the live flag. `awaiting` is the session
 *  paused on a permission prompt. */
function seed(busy: boolean, awaiting = false) {
  const turn = {
    id: TURN,
    role: "assistant",
    status: "streaming",
    streamingText: "",
    streamingThinking: "",
    blocks: blocks(),
    parentToolUseId: null,
    hasThinking: false,
  } as Turn;
  const entry = {
    session: SESSION,
    state: { busy, awaiting_permission: awaiting } as unknown as SessionStatePayload,
    timeline: [{ kind: "turn", id: TURN }],
    turns: { [TURN]: turn },
    notices: {},
    errors: {},
    turnResults: {},
    toolResults: Object.fromEntries(
      ["t1", "t2", "t3", "t4"].map((id) => [id, { content: "ok", isError: false }]),
    ),
    pendingPermissions: [],
    openBubble: {},
    subThreads: {},
    bgAgentIds: [],
    wakes: {},
    todos: [],
    toolDurations: {},
    toolStartedAt: {},
    thinkingDurations: {},
    markers: [],
  } as unknown as SessionEntry;
  act(() => {
    useConversationStore.setState((s) => ({ sessions: { ...s.sessions, [SESSION]: entry } }));
  });
}

function render() {
  act(() => {
    root.render(
      // The thread asks whether TOSSE calls get their CRM rendering, which reads the CRM
      // session through react-query — so the real app's provider has to be here too. Retries
      // off and a fresh client per render keep the question instant and answer-free (the mock
      // IPC is not wired in this test), which is all this test needs: it is about DOM identity
      // across the live → settled flip, not about TOSSE.
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(ConductorThread, {
          session: SESSION,
          scrollRef: () => {},
          onRender: () => {},
        }),
      ),
    );
  });
}

/** Advance the faked clock inside `act`, so every timer that fires and every re-render it causes
 *  is flushed before the next assertion. */
function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

/** The assistant response is rendered live (the trailing run + live actions), as opposed to
 *  settled. */
function isLive(): boolean {
  return container.querySelector(".cv-msg.cv-ai[data-live]") !== null;
}

/** Rows currently flying across the fold boundary (either half of the travel). */
function inFlight(): number {
  return container.querySelectorAll("[data-motion]").length;
}

/** The longest exit flight: the whole batch retires on its LAST slot's deadline. */
const FLIGHT_MS = EXIT_MS + exitDelayMs(EXIT_MAX_SLOTS);

/** Open the fold, then expand the run inside it, the way the user would. Returns that run's
 *  node: the local state a remount would destroy. */
function openFoldAndExpandRun(): Element {
  const header = container.querySelector<HTMLButtonElement>(".cv-work-h");
  expect(header).not.toBeNull();
  act(() => header!.click());
  const section = container.querySelector(".cv-steps");
  expect(section).not.toBeNull();
  const runHeader = section!.querySelector<HTMLButtonElement>(".cv-steps-h");
  act(() => runHeader!.click());
  expect(section!.querySelector(".cv-steps-b")).not.toBeNull();
  return section!;
}

/** The very same node, still in the document, still expanded: a prop change, not a rebuild. */
function expectSameExpanded(section: Element) {
  expect(container.querySelector(".cv-steps")).toBe(section);
  expect(section.isConnected).toBe(true);
  expect(section.querySelector(".cv-steps-b")).not.toBeNull();
}

beforeEach(() => {
  // Before anything mounts, so every timer the thread arms (the live hold, the exit flight)
  // runs on the faked clock — and `Date.now()`, which the exit deadlines are stamped with, too.
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDisplay.getState().set({ cleanOutput: true });
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  useDisplay.getState().set({ cleanOutput: false });
  useWorkFold.setState({ open: {} });
  useConversationStore.setState((s) => {
    const sessions = { ...s.sessions };
    delete sessions[SESSION];
    return { sessions };
  });
});

describe("clean-output fold identity", () => {
  it("does not remount the open fold's contents when the round settles", () => {
    seed(true);
    render();
    expect(isLive()).toBe(true);
    const section = openFoldAndExpandRun();

    // The turn finishes.
    seed(false);
    render();
    // Still live for now: the hold has not let go yet.
    expect(isLive()).toBe(true);
    expectSameExpanded(section);

    // The hold lets go: the round settles, and its last live rows start flying into the block.
    advance(LIVE_HOLD_MS);
    expect(isLive()).toBe(false);
    expect(inFlight()).toBeGreaterThan(0);
    expectSameExpanded(section);

    // The flight lands: nothing is moving any more — the plain settled render.
    advance(FLIGHT_MS + 1);
    expect(isLive()).toBe(false);
    expect(inFlight()).toBe(0);
    expectSameExpanded(section);
  });

  it("keeps the run live, and the fold untouched, while a permission prompt is pending", () => {
    seed(true);
    render();
    const section = openFoldAndExpandRun();

    // A permission prompt pauses the turn without ending it: `live` reads busy + a streaming
    // last turn, NOT the pending question, so nothing folds and nothing moves.
    seed(true, true);
    render();
    expect(isLive()).toBe(true);
    expectSameExpanded(section);

    // Not merely held: well past the hold and any flight, the run is still live.
    advance(LIVE_HOLD_MS + FLIGHT_MS + 1);
    expect(isLive()).toBe(true);
    expect(inFlight()).toBe(0);
    expectSameExpanded(section);

    // Answered: the run carries on, same node.
    seed(true);
    render();
    advance(LIVE_HOLD_MS + FLIGHT_MS + 1);
    expect(isLive()).toBe(true);
    expectSameExpanded(section);
  });
});

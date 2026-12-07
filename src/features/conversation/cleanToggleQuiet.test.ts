// Switching clean output OFF mid-run must not replay anything the thread already showed.
//
// Clean output merges the parts of a round that a message injected mid-run split apart (see
// coalesceCleanRounds). Switching it off splits them again: each later part mounts as a NEW
// message group, and the injected message returns to its own row at the thread's top level —
// outside any region of a response. During a live run those mounts would judge themselves live:
// the injected bubble would play its entrance, and the run's newest reply, already on screen,
// would empty out and type again. Only the real components show it, so this mounts the real
// ConductorThread against a seeded store.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConductorThread } from "./ConductorThread";
import { THREAD_EPOCH_ATTR, noteThreadMount, noteThreadSettled } from "./smoothReveal";
import { useConversationStore } from "../../store/conversationStore";
import { useDisplay } from "../../store/display";
import type { SessionStatePayload } from "../../ipc/client";
import type { Turn } from "../../store/types";

const SESSION = "conv-clean-toggle-quiet";
const NEWEST = "Newest words here, already on screen before the switch.";
const INJECTED = "please also check X";

let container: HTMLDivElement;
let root: Root;

const aTurn = (id: string, text: string, over: Partial<Turn> = {}): Turn =>
  ({
    id,
    role: "assistant",
    status: "final",
    streamingText: "",
    streamingThinking: "",
    blocks: [{ type: "text", text }],
    parentToolUseId: null,
    hasThinking: false,
    ...over,
  }) as Turn;
const uTurn = (id: string, text: string, over: Partial<Turn> = {}): Turn =>
  ({
    id,
    role: "user",
    status: "final",
    streamingText: text,
    streamingThinking: "",
    blocks: [],
    parentToolUseId: null,
    hasThinking: false,
    ...over,
  }) as Turn;

/** A busy conversation: a past round split by an injected message, then the current run, split
 *  the same way, still streaming its newest reply. */
function seed() {
  const turns = [
    uTurn("u1", "first prompt"),
    aTurn("a1", "An earlier reply."),
    uTurn("i1", INJECTED, { injectedMidTurn: true }),
    aTurn("a2", "The earlier round, after the injected message."),
    uTurn("u2", "second prompt"),
    aTurn("a3", "Working on it."),
    uTurn("i2", "and Y too", { injectedMidTurn: true }),
    aTurn("a4", NEWEST, { status: "streaming" }),
  ];
  act(() => {
    useConversationStore.getState().ensureSession(SESSION);
    useConversationStore.setState((s) => {
      const e = s.sessions[SESSION];
      return {
        sessions: {
          ...s.sessions,
          [SESSION]: {
            ...e,
            state: { ...(e.state ?? {}), busy: true, awaiting_permission: false } as SessionStatePayload,
            timeline: turns.map((t) => ({ kind: "turn" as const, id: t.id })),
            turns: Object.fromEntries(turns.map((t) => [t.id, t])),
          },
        },
      };
    });
  });
}

function render() {
  act(() => {
    root.render(
      // See cleanFoldIdentity.test.ts: the thread asks react-query whether TOSSE calls get their
      // CRM rendering; a fresh client with retries off keeps that answer-free.
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(ConductorThread, { session: SESSION, scrollRef: () => {}, onRender: () => {} }),
      ),
    );
  });
}

const setClean = (on: boolean) => act(() => useDisplay.getState().set({ cleanOutput: on }));
const entering = () => Array.from(container.querySelectorAll("[data-enter]"));
const newestShown = () =>
  Array.from(container.querySelectorAll(".cv-smd")).some((el) => (el.textContent ?? "").includes(NEWEST));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDisplay.getState().set({ cleanOutput: true, smoothStreaming: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useDisplay.getState().set({ cleanOutput: false });
  useConversationStore.setState((s) => {
    const sessions = { ...s.sessions };
    delete sessions[SESSION];
    return { sessions };
  });
});

describe("switching clean output mid-run", () => {
  it("replays no entrance and re-types nothing", () => {
    seed();
    // The conversation is opened while it runs: its history lands, then the thread settles.
    noteThreadMount(SESSION);
    render();
    noteThreadSettled(SESSION);
    expect(newestShown()).toBe(true);
    expect(entering()).toEqual([]);
    const inner = container.querySelector(".cv-thread-inner");
    expect(inner?.getAttribute(THREAD_EPOCH_ATTR)).toBe("clean:classic");

    // Off: the merged rounds split again, the injected messages return to their own rows.
    setClean(false);
    expect(container.querySelector(".cv-thread-inner")).toBe(inner);
    expect(inner?.getAttribute(THREAD_EPOCH_ATTR)).toBe("raw:classic");
    expect(container.textContent).toContain(INJECTED);
    expect(entering()).toEqual([]);
    expect(newestShown()).toBe(true);

    // And back on.
    setClean(true);
    expect(inner?.getAttribute(THREAD_EPOCH_ATTR)).toBe("clean:classic");
    expect(entering()).toEqual([]);
    expect(newestShown()).toBe(true);
  });
});

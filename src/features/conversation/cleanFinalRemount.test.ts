// Clean output, mid-run: the round's closing prose T sits in the clear zone (`final`). When the
// next tool call lands, T becomes work and moves into the live `visible` region — another child
// array, so React mounts it again. T was already on screen: it must stay whole, never empty out
// and type itself again. Only the real components show the move, so this mounts the real
// ConductorThread against a seeded store and drives the animation frames by hand.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConductorThread } from "./ConductorThread";
import { noteThreadMount, noteThreadSettled } from "./smoothReveal";
import { useConversationStore } from "../../store/conversationStore";
import { useDisplay } from "../../store/display";
import type { NormalizedBlock, SessionStatePayload } from "../../ipc/client";
import type { Turn } from "../../store/types";

const SESSION = "conv-clean-final-remount";
const FIRST = "Let me look at the file first.";
const T = "The config reads the port from the environment, so the default never applies.";

let container: HTMLDivElement;
let root: Root;

/** Animation frames run by hand. */
let frames: FrameRequestCallback[] = [];
let clock = 0;
function tick(n = 1, ms = 16) {
  for (let i = 0; i < n; i++) {
    clock += ms;
    const due = frames;
    frames = [];
    act(() => due.forEach((f) => f(clock)));
  }
}

function seed(blocks: NormalizedBlock[], results: string[]) {
  const turns = [
    {
      id: "u1",
      role: "user",
      status: "final",
      streamingText: "why is the port ignored?",
      streamingThinking: "",
      blocks: [],
      parentToolUseId: null,
      hasThinking: false,
    },
    {
      id: "a1",
      role: "assistant",
      status: "streaming",
      streamingText: "",
      streamingThinking: "",
      blocks,
      parentToolUseId: null,
      hasThinking: false,
    },
  ] as Turn[];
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
            toolResults: Object.fromEntries(
              results.map((id) => [id, { toolUseId: id, content: "ok", isError: false, parentToolUseId: null }]),
            ),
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

/** T's text block: the last one in the thread (FIRST comes before it). */
const blockOfT = () => {
  const all = container.querySelectorAll(".cv-smd");
  return all[all.length - 1] ?? null;
};
/** How much of T is on screen. */
const shownOfT = () => {
  const s = (blockOfT()?.textContent ?? "").trim();
  return T.startsWith(s) ? s.length : -1;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    frames.push(f);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useDisplay.getState().set({ cleanOutput: true, smoothStreaming: true });
});

afterEach(() => {
  act(() => root.unmount());
  tick(200, 100); // let every reveal finish, so the shared clock is idle for the next test
  vi.unstubAllGlobals();
  container.remove();
  useDisplay.getState().set({ cleanOutput: false });
  useConversationStore.setState((s) => {
    const sessions = { ...s.sessions };
    delete sessions[SESSION];
    return { sessions };
  });
});

describe("clean output — the closing prose moving into the work", () => {
  it("stays whole when the next tool call lands (opened mid-run)", () => {
    const before = [
      { type: "text", text: FIRST },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
      { type: "text", text: T },
    ] as NormalizedBlock[];
    seed(before, ["t1"]);
    // The conversation is opened while it runs: its history lands, then the thread settles.
    noteThreadMount(SESSION);
    render();
    noteThreadSettled(SESSION);
    tick(4);
    expect(shownOfT()).toBe(T.length);
    const was = blockOfT();

    // The next tool call lands: T is work now, in the live region.
    seed([...before, { type: "tool_use", id: "t2", name: "Read", input: { file_path: "b.ts" } }] as NormalizedBlock[], ["t1"]);
    render();
    // It did move: another node holds it now (a remount, not a prop change)…
    expect(blockOfT()).not.toBe(was);
    expect(was?.isConnected).toBe(false);
    // …and it is whole, on every frame that follows.
    expect(shownOfT()).toBe(T.length);
    for (let i = 0; i < 20; i++) {
      tick();
      expect(shownOfT()).toBe(T.length);
    }
  });
  it("stays whole when it arrived live and had finished typing", () => {
    const before = [
      { type: "text", text: FIRST },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
    ] as NormalizedBlock[];
    seed(before, ["t1"]);
    noteThreadMount(SESSION);
    render();
    noteThreadSettled(SESSION);
    // T lands whole, live: it types out.
    const withT = [...before, { type: "text", text: T }] as NormalizedBlock[];
    seed(withT, ["t1"]);
    render();
    expect(shownOfT()).toBeLessThan(T.length);
    tick(120);
    expect(shownOfT()).toBe(T.length);
    const was = blockOfT();

    seed([...withT, { type: "tool_use", id: "t2", name: "Read", input: { file_path: "b.ts" } }] as NormalizedBlock[], ["t1"]);
    render();
    expect(blockOfT()).not.toBe(was);
    for (let i = 0; i < 20; i++) {
      expect(shownOfT()).toBe(T.length);
      tick();
    }
  });

  it("carries on typing from where it was when it moves mid-reveal", () => {
    const before = [
      { type: "text", text: FIRST },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
    ] as NormalizedBlock[];
    seed(before, ["t1"]);
    noteThreadMount(SESSION);
    render();
    noteThreadSettled(SESSION);
    const withT = [...before, { type: "text", text: T }] as NormalizedBlock[];
    seed(withT, ["t1"]);
    render();
    tick(6);
    const got = shownOfT();
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThan(T.length);
    const was = blockOfT();

    seed([...withT, { type: "tool_use", id: "t2", name: "Read", input: { file_path: "b.ts" } }] as NormalizedBlock[], ["t1"]);
    render();
    expect(blockOfT()).not.toBe(was);
    const now = shownOfT();
    expect(now).toBeGreaterThanOrEqual(got); // neither starts over…
    expect(now).toBeLessThan(T.length); // …nor jumps to the end
    let last = now;
    for (let i = 0; i < 120; i++) {
      tick();
      const n = shownOfT();
      expect(n).toBeGreaterThanOrEqual(last); // only ever grows
      last = n;
    }
    expect(last).toBe(T.length);
  });
});

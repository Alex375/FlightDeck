// The workflow card in the Soft and Instrument layouts (the "dossier"). Unlike Classic, whose
// header always carries the run's tally, the dossier stays quiet about a run that went well —
// so it must never be quiet about one that did not:
//   - a run that SETTLED with failed agents, agents that left no result, an unreadable journal or
//     a resume that took it over keeps its tally on screen, toned — and failed agents make the
//     band read as failed, never a green "Done";
//   - a journal that can no longer be read mid-run is never drawn as live: its unfinished agents
//     are stale (dimmed), and "progress unavailable" is said in the open, not in a tooltip.
// The decision is pure (`workflowDossierView`); the render test pins that the card shows it.
// Same createElement + react-dom/client harness as the other thread tests.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BackgroundTask, WorkflowJournal, WorkflowJournalAgent } from "../../ipc/client";
import { useBackgroundTasksStore } from "../../store/backgroundTasksStore";
import { useConversationStore } from "../../store/conversationStore";
import { useConversationsStore } from "../../store/conversationsStore";
import {
  EMPTY_JOURNAL,
  JOURNAL_UNAVAILABLE,
  toJournalView,
  useWorkflowJournalStore,
  type WfJournalView,
} from "../../store/workflowJournal";
import { ThreadLayoutContext } from "./stepTimingViews";
import { SUPERSEDED_TALLY, WorkflowCard, workflowDossierView } from "./WorkflowCard";

function agent(i: number, o: Partial<WorkflowJournalAgent> = {}): WorkflowJournalAgent {
  return {
    key: `k${i}`,
    agentId: `a${i}`,
    label: `review:${i}`,
    phase: "Review",
    done: false,
    failed: false,
    lastStarted: i,
    ...o,
  };
}

/** A journal of `n` agents: the first `done` settled, `failed` of those by failing. */
function journal(n: number, done: number, failed = 0): WorkflowJournal {
  const agents = Array.from({ length: n }, (_, i) =>
    agent(i, { done: i < done, failed: i < failed }),
  );
  return { started: n, done, failed, agents, namesAgents: true } as WorkflowJournal;
}

const view = (j: WorkflowJournal, error: string | null = null): WfJournalView => ({
  ...toJournalView(j),
  error,
});

describe("workflowDossierView — a settled run", () => {
  it("a clean run stays just its band: Done, no line", () => {
    const v = workflowDossierView({ journal: view(journal(12, 12)), running: false, status: "completed", superseded: false });
    expect(v.state).toBe("done");
    expect(v.note).toBeNull();
    expect(v.squares).toEqual([]);
  });

  it("failed agents: the band reads as failed and the tally names them, error-toned", () => {
    const v = workflowDossierView({ journal: view(journal(12, 12, 2)), running: false, status: "completed", superseded: false });
    expect(v.state).toBe("err");
    expect(v.note).toEqual({ text: "10/12 done · 2 failed", tone: "err" });
  });

  it("failed agents with no task in memory (after a restart) still read as failed", () => {
    const v = workflowDossierView({ journal: view(journal(4, 4, 1)), running: false, status: null, superseded: false });
    expect(v.state).toBe("err");
    expect(v.note?.tone).toBe("err");
  });

  it("a stopped run keeps its Stopped state; its failures are still said", () => {
    const v = workflowDossierView({ journal: view(journal(4, 4, 1)), running: false, status: "stopped", superseded: false });
    expect(v.state).toBe("stop");
    expect(v.note).toEqual({ text: "3/4 done · 1 failed", tone: "err" });
  });

  it("agents the CLI never closed: Done, but the tally says they left no result (warning)", () => {
    const v = workflowDossierView({ journal: view(journal(38, 0)), running: false, status: "completed", superseded: false });
    expect(v.state).toBe("done");
    expect(v.note).toEqual({ text: "0/38 done · 38 no result", tone: "warn" });
  });

  it("a journal that could not be read: progress unavailable, error-toned", () => {
    const v = workflowDossierView({
      journal: view(journal(12, 12, 2), "EACCES"),
      running: false,
      status: "completed",
      superseded: false,
    });
    expect(v.note).toEqual({ text: JOURNAL_UNAVAILABLE, tone: "err" });
    // Its numbers are stale: they do not decide the state.
    expect(v.state).toBe("done");
  });

  it("a run a resume took over: says where it went (warning), never another execution's failures", () => {
    const v = workflowDossierView({ journal: view(journal(6, 3, 2)), running: false, status: "completed", superseded: true });
    expect(v.note).toEqual({ text: SUPERSEDED_TALLY, tone: "warn" });
    expect(v.state).toBe("done");
  });

  it("nothing to say before the run had an agent", () => {
    const v = workflowDossierView({ journal: EMPTY_JOURNAL, running: false, status: "completed", superseded: false });
    expect(v.note).toBeNull();
  });
});

describe("workflowDossierView — a running run", () => {
  it("draws one square per agent (done / running / failed, then queued); no line", () => {
    const j = { ...view(journal(3, 2, 1)), queued: 2 };
    const v = workflowDossierView({ journal: j, running: true, status: "running", superseded: false });
    expect(v.state).toBe("run");
    expect(v.squares.map((s) => s.state)).toEqual(["err", "done", "run", "queued", "queued"]);
    expect(v.stale).toBe(false);
    expect(v.note).toBeNull();
  });

  it("an unreadable journal: no agent drawn as running, the grid is stale, the error said in the open", () => {
    const v = workflowDossierView({
      journal: { ...view(journal(8, 3), "journal rotated"), queued: 2 },
      running: true,
      status: "running",
      superseded: false,
    });
    expect(v.squares.some((s) => s.state === "run")).toBe(false);
    expect(v.squares.filter((s) => s.state === "stale")).toHaveLength(5);
    // A frozen readout has no live queue either.
    expect(v.squares.some((s) => s.state === "queued")).toBe(false);
    expect(v.stale).toBe(true);
    expect(v.note).toEqual({ text: JOURNAL_UNAVAILABLE, tone: "err" });
  });

  it("an unreadable journal that never listed an agent still says so", () => {
    const v = workflowDossierView({
      journal: { ...EMPTY_JOURNAL, error: "EACCES" },
      running: true,
      status: "running",
      superseded: false,
    });
    expect(v.squares).toEqual([]);
    expect(v.note).toEqual({ text: JOURNAL_UNAVAILABLE, tone: "err" });
  });

  it("agents counted but none listed: the plain tally stands in for the grid", () => {
    const j = { ...view(journal(0, 0)), started: 3, done: 1, delivered: 1, running: 2 };
    const v = workflowDossierView({ journal: j, running: true, status: "running", superseded: false });
    expect(v.squares).toEqual([]);
    expect(v.note).toEqual({ text: "2 running · 1/3 done", tone: null });
  });
});

// ── The card itself ──────────────────────────────────────────────────────────────────────────

const CONV = "wf-dossier-conv";
const TOOL = "toolu_wf_1";
const RUN = "wf_run42";

let container: HTMLDivElement;
let root: Root;
const qc = new QueryClient();

function task(status: BackgroundTask["status"]): BackgroundTask {
  return {
    task_id: "t1",
    kind: "workflow",
    tool_use_id: TOOL,
    label: "Review the daemon",
    status,
    progress: null,
  } as unknown as BackgroundTask;
}

function seed(status: BackgroundTask["status"]) {
  useConversationsStore.setState({
    conversations: [{ id: CONV, kind: "claude", sessionId: "sess-1" } as unknown as ReturnType<
      typeof useConversationsStore.getState
    >["conversations"][number]],
  });
  useConversationStore.setState({
    sessions: {
      [CONV]: {
        toolResults: {
          [TOOL]: { content: `Workflow launched in background. Task ID: t1\nrun_id: ${RUN}`, isError: false },
        },
      },
    } as unknown as ReturnType<typeof useConversationStore.getState>["sessions"],
  });
  useBackgroundTasksStore.setState({ sessions: { [CONV]: { t1: task(status) } } });
}

function render() {
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          ThreadLayoutContext.Provider,
          { value: "soft" },
          createElement(WorkflowCard, { session: CONV, toolUseId: TOOL, input: { description: "Review the daemon" } }),
        ),
      ),
    );
  });
}

const card = () => container.querySelector<HTMLElement>(".cv-dossier");
const line = () => container.querySelector<HTMLElement>(".cv-dossier-now");

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useConversationsStore.setState({ conversations: [] });
  useConversationStore.setState({ sessions: {} });
  useBackgroundTasksStore.setState({ sessions: {} });
  useWorkflowJournalStore.getState().clear();
});

describe("WorkflowCard (dossier layouts)", () => {
  it("a completed run with failed agents shows Failed and its tally, error-toned", () => {
    seed("completed");
    useWorkflowJournalStore.getState().apply(CONV, RUN, journal(12, 12, 2));
    render();
    expect(card()?.dataset.state).toBe("err");
    expect(card()?.querySelector(".cv-dossier-state")?.textContent).toBe("Failed");
    expect(line()?.textContent).toBe("10/12 done · 2 failed");
    expect(line()?.dataset.tone).toBe("err");
  });

  it("a clean completed run shows only its band", () => {
    seed("completed");
    useWorkflowJournalStore.getState().apply(CONV, RUN, journal(12, 12));
    render();
    expect(card()?.dataset.state).toBe("done");
    expect(card()?.querySelector(".cv-dossier-state")?.textContent).toBe("Done");
    expect(line()).toBeNull();
    expect(container.querySelector(".cv-dossier-agents")).toBeNull();
  });

  it("a running run whose journal became unreadable: stale grid, no running square, the error visible", () => {
    seed("running");
    useWorkflowJournalStore.getState().apply(CONV, RUN, journal(8, 3));
    useWorkflowJournalStore.getState().markError(CONV, RUN, "journal rotated");
    render();
    const grid = container.querySelector<HTMLElement>(".cv-dossier-agents");
    expect(grid?.dataset.stale).toBe("");
    expect(grid?.querySelector('i[data-s="run"]')).toBeNull();
    expect(line()?.textContent).toBe(JOURNAL_UNAVAILABLE);
    expect(line()?.dataset.tone).toBe("err");
  });

  it("a healthy running run: the grid, live, and no line", () => {
    seed("running");
    useWorkflowJournalStore.getState().apply(CONV, RUN, journal(8, 3));
    render();
    const grid = container.querySelector<HTMLElement>(".cv-dossier-agents");
    expect(grid?.dataset.stale).toBeUndefined();
    expect(grid?.querySelectorAll('i[data-s="run"]')).toHaveLength(5);
    expect(line()).toBeNull();
  });
});

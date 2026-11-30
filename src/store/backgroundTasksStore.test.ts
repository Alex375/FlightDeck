import { describe, it, expect, beforeEach } from "vitest";
import type { BackgroundTask } from "../ipc/client";
import {
  backgroundWorkSinceFor,
  isBackgroundActivity,
  runningCountFor,
  orderBashTasks,
  orderMcpTasks,
  orderMonitorTasks,
  orderWorkflowTasks,
  runningCountsByConv,
  runningBashCountsByConv,
  launchTask,
  useBackgroundTasksStore,
} from "./backgroundTasksStore";

function task(over: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    task_id: "tk1",
    kind: "agent",
    tool_use_id: "toolu_1",
    label: "do the thing",
    command: null,
    subagent_type: "Explore",
    model: "claude-haiku-4-5",
    agent_id: "aa11",
    status: "running",
    progress: null,
    tokens: null,
    tool_uses: null,
    duration_ms: null,
    summary: null,
    output_file: null,
    woken_by: null,
    backgrounded: null,
    ambient: false,
    owned_by_subagent: false,
    time_limit_ms: null,
    deadline_at_ms: null,
    stop_cause: null,
    ...over,
  };
}

describe("backgroundTasksStore", () => {
  beforeEach(() => useBackgroundTasksStore.getState().clear());

  it("applyTask registers a task under its conversation, keyed by task_id", () => {
    useBackgroundTasksStore.getState().applyTask("conv-a", task());
    expect(useBackgroundTasksStore.getState().sessions["conv-a"]["tk1"].status).toBe("running");
  });

  it("applyTask replaces by task_id (snapshots are cumulative, not patches)", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task());
    applyTask("conv-a", task({ status: "completed", tokens: 1200, duration_ms: 4321 }));
    const t = useBackgroundTasksStore.getState().sessions["conv-a"]["tk1"];
    expect(t.status).toBe("completed");
    expect(t.tokens).toBe(1200);
    expect(t.duration_ms).toBe(4321);
  });

  // A task first met in a remote reattach REPLAY started at some moment this Mac never saw:
  // its "working since" is unknown, never the replay's own moment — and a later live
  // snapshot of the same task does not stamp it either.
  it("a task first seen in a replay gets no start stamp, now or later", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task(), { replay: true });
    applyTask("conv-a", task({ progress: "half way" }));
    const { sessions, firstSeen } = useBackgroundTasksStore.getState();
    expect(firstSeen["conv-a"]["tk1"]).toBeNull();
    expect(backgroundWorkSinceFor(sessions, firstSeen, "conv-a")).toBeNull();
  });

  it("a task seen live first keeps its stamp when a later replay re-delivers it", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task());
    const stamped = useBackgroundTasksStore.getState().firstSeen["conv-a"]["tk1"];
    expect(stamped).toBeTypeOf("number");
    applyTask("conv-a", task({ progress: "replayed tick" }), { replay: true });
    expect(useBackgroundTasksStore.getState().firstSeen["conv-a"]["tk1"]).toBe(stamped);
  });

  // The stream's own date of the task's start (`started_at_ms`, its ack line's timestamp)
  // anchors "working since" — exact even for a task first met in a replay, minutes late.
  it("anchors the start on the stream's own date, replayed or live", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task(), { replay: true });
    expect(useBackgroundTasksStore.getState().firstSeen["conv-a"]["tk1"]).toBeNull();
    // The ack line comes in (still in the replay): its date, 25 minutes back.
    const dated = Date.now() - 25 * 60_000;
    applyTask("conv-a", task({ started_at_ms: dated }), { replay: true });
    const { sessions, firstSeen } = useBackgroundTasksStore.getState();
    expect(firstSeen["conv-a"]["tk1"]).toBe(dated);
    expect(backgroundWorkSinceFor(sessions, firstSeen, "conv-a")).toBe(dated);
    // A live stamp is corrected by the stream's EARLIER date, never moved later.
    applyTask("conv-a", task({ task_id: "tk2" }));
    applyTask("conv-a", task({ task_id: "tk2", started_at_ms: dated }));
    expect(useBackgroundTasksStore.getState().firstSeen["conv-a"]["tk2"]).toBe(dated);
    applyTask("conv-a", task({ task_id: "tk3", started_at_ms: dated }));
    applyTask("conv-a", task({ task_id: "tk3", started_at_ms: dated + 5_000, progress: "x" }));
    expect(useBackgroundTasksStore.getState().firstSeen["conv-a"]["tk3"]).toBe(dated);
  });

  // Every field counts for the "same snapshot" test: a snapshot moving ONLY the deadline (a
  // limit settled late, a replayed command re-anchored on its own line) or the stop cause was
  // dropped as a duplicate, leaving the time-left chip on the old figure.
  it("applies a snapshot that differs only in its deadline, limit, stop cause or start", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    const bash = task({ kind: "bash", time_limit_ms: 1_800_000, deadline_at_ms: 1_000 });
    applyTask("conv-a", bash);
    for (const over of [
      { deadline_at_ms: 2_000 },
      { time_limit_ms: 2_700_000, deadline_at_ms: 2_000 },
      { time_limit_ms: 2_700_000, deadline_at_ms: 2_000, status: "stopped" as const },
      { time_limit_ms: 2_700_000, deadline_at_ms: 2_000, status: "stopped" as const, stop_cause: "deadline" as const },
      {
        time_limit_ms: 2_700_000,
        deadline_at_ms: 2_000,
        status: "stopped" as const,
        stop_cause: "deadline" as const,
        started_at_ms: 500,
      },
    ]) {
      const next = { ...bash, ...over };
      applyTask("conv-a", next);
      expect(useBackgroundTasksStore.getState().sessions["conv-a"]["tk1"]).toEqual(next);
    }
  });

  it("is idempotent on an identical re-delivery (no state churn)", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task());
    const before = useBackgroundTasksStore.getState().sessions;
    applyTask("conv-a", task()); // same snapshot (Tauri delivers at-least-once)
    expect(useBackgroundTasksStore.getState().sessions).toBe(before); // same reference
  });

  // Task 9ab0edf7 (review): a snapshot differing ONLY by the wake flag (a running task the
  // wire then confirms as woken by the main thread) must reach the AgentBar.
  it("a woken_by change is NOT deduped", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task({ woken_by: null }));
    applyTask("conv-a", task({ woken_by: "tu-send" }));
    expect(useBackgroundTasksStore.getState().sessions["conv-a"]["tk1"].woken_by).toBe("tu-send");
  });

  it("a model change is NOT deduped (the sub-agent's model must reach the UI)", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task({ model: null }));
    const before = useBackgroundTasksStore.getState().sessions;
    applyTask("conv-a", task({ model: "claude-haiku-4-5" }));
    expect(useBackgroundTasksStore.getState().sessions).not.toBe(before); // re-rendered
    expect(useBackgroundTasksStore.getState().sessions["conv-a"]["tk1"].model).toBe(
      "claude-haiku-4-5",
    );
  });

  it("keeps tasks of different conversations isolated", () => {
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task({ task_id: "tk1" }));
    applyTask("conv-b", task({ task_id: "tk2" }));
    expect(Object.keys(useBackgroundTasksStore.getState().sessions["conv-a"])).toEqual(["tk1"]);
    expect(Object.keys(useBackgroundTasksStore.getState().sessions["conv-b"])).toEqual(["tk2"]);
  });

  it("dropSession forgets one conversation's tasks only", () => {
    const { applyTask, dropSession } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task());
    applyTask("conv-b", task({ task_id: "tk2" }));
    dropSession("conv-a");
    expect(useBackgroundTasksStore.getState().sessions["conv-a"]).toBeUndefined();
    expect(useBackgroundTasksStore.getState().sessions["conv-b"]).toBeDefined();
  });

  it("endSession flips still-running tasks to stopped (leaves finished ones)", () => {
    const { applyTask, endSession } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task({ task_id: "r", status: "running" }));
    applyTask("conv-a", task({ task_id: "d", status: "completed" }));
    endSession("conv-a");
    const tasks = useBackgroundTasksStore.getState().sessions["conv-a"];
    expect(tasks["r"].status).toBe("stopped");
    expect(tasks["d"].status).toBe("completed"); // untouched
  });

  it("clear wipes everything", () => {
    useBackgroundTasksStore.getState().applyTask("conv-a", task());
    useBackgroundTasksStore.getState().clear();
    expect(useBackgroundTasksStore.getState().sessions).toEqual({});
  });
});

describe("orderBashTasks", () => {
  const map = (...ts: BackgroundTask[]): Record<string, BackgroundTask> =>
    Object.fromEntries(ts.map((t) => [t.task_id, t]));

  it("keeps only RUNNING bash (drops agent/monitor/workflow AND finished bash)", () => {
    const got = orderBashTasks(
      map(
        task({ task_id: "a", kind: "agent", status: "running" }),
        task({ task_id: "b", kind: "bash", status: "running" }),
        task({ task_id: "m", kind: "monitor", status: "running" }),
        task({ task_id: "w", kind: "workflow", status: "running" }),
        task({ task_id: "done", kind: "bash", status: "completed" }),
        task({ task_id: "stopped", kind: "bash", status: "stopped" }),
        task({ task_id: "failed", kind: "bash", status: "failed" }),
      ),
    );
    expect(got.map((t) => t.task_id)).toEqual(["b"]);
  });

  it("orders running bash by task_id", () => {
    const got = orderBashTasks(
      map(
        task({ task_id: "tk_3", kind: "bash", status: "running" }),
        task({ task_id: "tk_1", kind: "bash", status: "running" }),
        task({ task_id: "tk_2", kind: "bash", status: "running" }),
      ),
    );
    expect(got.map((t) => t.task_id)).toEqual(["tk_1", "tk_2", "tk_3"]);
  });

  it("is empty when there is no RUNNING bash (none, or only finished)", () => {
    expect(orderBashTasks({})).toEqual([]);
    expect(
      orderBashTasks(
        map(
          task({ task_id: "a", kind: "agent", status: "running" }),
          task({ task_id: "d", kind: "bash", status: "completed" }),
        ),
      ),
    ).toEqual([]);
  });
});

describe("orderMcpTasks", () => {
  const map = (...ts: BackgroundTask[]): Record<string, BackgroundTask> =>
    Object.fromEntries(ts.map((t) => [t.task_id, t]));

  it("keeps only RUNNING background MCP calls, ordered by task id", () => {
    const got = orderMcpTasks(
      map(
        task({ task_id: "z", kind: "mcp", status: "running", label: "probe/slow_job" }),
        task({ task_id: "b", kind: "bash", status: "running" }),
        task({ task_id: "m", kind: "monitor", status: "running" }),
        task({ task_id: "done", kind: "mcp", status: "completed" }),
        task({ task_id: "stopped", kind: "mcp", status: "stopped" }),
        task({ task_id: "a", kind: "mcp", status: "running", label: "docs/export" }),
      ),
    );
    expect(got.map((t) => t.task_id)).toEqual(["a", "z"]);
  });

  it("leaves out a call that is still in the foreground", () => {
    const got = orderMcpTasks(map(task({ task_id: "fg", kind: "mcp", status: "running", backgrounded: false })));
    expect(got).toEqual([]);
  });
});

describe("orderMonitorTasks", () => {
  const map = (...ts: BackgroundTask[]): Record<string, BackgroundTask> =>
    Object.fromEntries(ts.map((t) => [t.task_id, t]));

  it("keeps only RUNNING monitor (drops agent/bash/workflow AND finished monitor)", () => {
    const got = orderMonitorTasks(
      map(
        task({ task_id: "a", kind: "agent", status: "running" }),
        task({ task_id: "b", kind: "bash", status: "running" }),
        task({ task_id: "m", kind: "monitor", status: "running" }),
        task({ task_id: "w", kind: "workflow", status: "running" }),
        task({ task_id: "done", kind: "monitor", status: "completed" }),
        task({ task_id: "stopped", kind: "monitor", status: "stopped" }),
        task({ task_id: "failed", kind: "monitor", status: "failed" }),
      ),
    );
    expect(got.map((t) => t.task_id)).toEqual(["m"]);
  });

  it("orders running monitors by task_id", () => {
    const got = orderMonitorTasks(
      map(
        task({ task_id: "tk_3", kind: "monitor", status: "running" }),
        task({ task_id: "tk_1", kind: "monitor", status: "running" }),
        task({ task_id: "tk_2", kind: "monitor", status: "running" }),
      ),
    );
    expect(got.map((t) => t.task_id)).toEqual(["tk_1", "tk_2", "tk_3"]);
  });

  it("is empty when there is no RUNNING monitor (none, or only finished)", () => {
    expect(orderMonitorTasks({})).toEqual([]);
    expect(
      orderMonitorTasks(
        map(
          task({ task_id: "b", kind: "bash", status: "running" }),
          task({ task_id: "d", kind: "monitor", status: "completed" }),
        ),
      ),
    ).toEqual([]);
  });
});

describe("orderWorkflowTasks", () => {
  const map = (...ts: BackgroundTask[]): Record<string, BackgroundTask> =>
    Object.fromEntries(ts.map((t) => [t.task_id, t]));

  it("keeps only RUNNING workflow (drops other kinds AND finished workflow)", () => {
    const got = orderWorkflowTasks(
      map(
        task({ task_id: "a", kind: "agent", status: "running" }),
        task({ task_id: "b", kind: "bash", status: "running" }),
        task({ task_id: "m", kind: "monitor", status: "running" }),
        task({ task_id: "w", kind: "workflow", status: "running" }),
        task({ task_id: "done", kind: "workflow", status: "completed" }),
        task({ task_id: "stopped", kind: "workflow", status: "stopped" }),
        task({ task_id: "failed", kind: "workflow", status: "failed" }),
      ),
    );
    expect(got.map((t) => t.task_id)).toEqual(["w"]);
  });

  it("orders running workflows by task_id", () => {
    const got = orderWorkflowTasks(
      map(
        task({ task_id: "tk_3", kind: "workflow", status: "running" }),
        task({ task_id: "tk_1", kind: "workflow", status: "running" }),
        task({ task_id: "tk_2", kind: "workflow", status: "running" }),
      ),
    );
    expect(got.map((t) => t.task_id)).toEqual(["tk_1", "tk_2", "tk_3"]);
  });

  it("is empty when there is no RUNNING workflow (none, or only finished)", () => {
    expect(orderWorkflowTasks({})).toEqual([]);
    expect(
      orderWorkflowTasks(
        map(
          task({ task_id: "a", kind: "agent", status: "running" }),
          task({ task_id: "d", kind: "workflow", status: "completed" }),
        ),
      ),
    ).toEqual([]);
  });
});

describe("runningCountsByConv / runningBashCountsByConv", () => {
  const map = (...ts: BackgroundTask[]): Record<string, BackgroundTask> =>
    Object.fromEntries(ts.map((t) => [t.task_id, t]));

  it("counts ALL running kinds (total) and only running bash (subset), omitting zeros", () => {
    const sessions = {
      // Bash-only conv: total 2, bash 2 → the setting's target case (total === bash).
      "conv-a": map(
        task({ task_id: "a1", kind: "bash", status: "running" }),
        task({ task_id: "a2", kind: "bash", status: "running" }),
        task({ task_id: "a3", kind: "bash", status: "completed" }), // finished, not counted
      ),
      // Mixed conv: total 2 (1 bash + 1 workflow), bash 1 → NOT bash-only.
      "conv-b": map(
        task({ task_id: "b1", kind: "bash", status: "running" }),
        task({ task_id: "b2", kind: "workflow", status: "running" }),
      ),
      // Non-bash conv: total 1 (a sub-agent), bash 0.
      "conv-c": map(task({ task_id: "c1", kind: "agent", status: "running" })),
      // Idle conv: nothing running → omitted from BOTH maps.
      "conv-d": map(task({ task_id: "d1", kind: "bash", status: "completed" })),
    };

    expect(runningCountsByConv(sessions)).toEqual({ "conv-a": 2, "conv-b": 2, "conv-c": 1 });
    expect(runningBashCountsByConv(sessions)).toEqual({ "conv-a": 2, "conv-b": 1 });
    // conv-c (non-bash) and conv-d (idle) are absent from the bash map.
    expect(runningBashCountsByConv(sessions)["conv-c"]).toBeUndefined();
    expect(runningBashCountsByConv(sessions)["conv-d"]).toBeUndefined();
  });

  it("Monitor is local_bash on the wire but kind:'monitor' → NOT counted as a bash command", () => {
    const sessions = {
      "conv-a": map(task({ task_id: "m", kind: "monitor", status: "running" })),
    };
    expect(runningCountsByConv(sessions)).toEqual({ "conv-a": 1 });
    expect(runningBashCountsByConv(sessions)).toEqual({}); // monitor is not bash
  });

  it("both are empty objects when nothing runs anywhere", () => {
    expect(runningCountsByConv({})).toEqual({});
    expect(runningBashCountsByConv({})).toEqual({});
  });
});

// Task 9ab0edf7 (round 3): the task an Agent launch card / fold atom stands for.
describe("launchTask", () => {
  const woken = task({ task_id: "agentA", tool_use_id: "tu-send", agent_id: "agentA", woken_by: "tu-send" });

  it("is the task keyed on the launch id when there is one", () => {
    const own = task({ task_id: "x", tool_use_id: "tu-launch" });
    expect(launchTask({ x: own, agentA: woken }, "tu-launch", "agentA")).toBe(own);
  });

  it("falls back to the woken task of the agent this launch gave its OWN id to", () => {
    expect(launchTask({ agentA: woken }, "tu-launch", "agentA")).toBe(woken);
  });

  it("never adopts another agent's task, nor a task that is not a wake", () => {
    expect(launchTask({ agentA: woken }, "tu-launch", "agentB")).toBeUndefined();
    expect(launchTask({ agentA: woken }, "tu-launch", null)).toBeUndefined();
    const plain = task({ task_id: "agentA", tool_use_id: "tu-elsewhere", agent_id: "agentA" });
    expect(launchTask({ agentA: plain }, "tu-launch", "agentA")).toBeUndefined();
    expect(launchTask(undefined, "tu-launch", "agentA")).toBeUndefined();
  });
});

// REGRESSION (CRM 5f971fbe): the CLI registers a task for FOREGROUND work too (a foreground
// sub-agent, a foreground Bash past ~2 s — on the main thread or inside a sub-agent) and for
// housekeeping (`ambient`). Neither is background work: counted, they showed phantom "Bash"
// rows and could hold a finished conversation green with no "done" notification.
describe("isBackgroundActivity — foreground and ambient tasks are not background work", () => {
  const map = (...ts: BackgroundTask[]): Record<string, BackgroundTask> =>
    Object.fromEntries(ts.map((t) => [t.task_id, t]));
  const sessions = {
    "conv-a": map(
      task({ task_id: "fg", kind: "bash", backgrounded: false }),
      task({ task_id: "sub-fg", kind: "bash", backgrounded: false, owned_by_subagent: true }),
      task({ task_id: "dream", kind: "other", ambient: true }),
      task({ task_id: "fg-agent", kind: "agent", backgrounded: false }),
    ),
  };

  it("keeps them out of every count, bar and the 'working since' clock", () => {
    expect(runningCountsByConv(sessions)).toEqual({});
    expect(runningBashCountsByConv(sessions)).toEqual({});
    expect(runningCountFor(sessions, "conv-a")).toBe(0);
    expect(orderBashTasks(sessions["conv-a"])).toEqual([]);
    expect(
      backgroundWorkSinceFor(sessions, { "conv-a": { fg: 1, "sub-fg": 2, dream: 3 } }, "conv-a"),
    ).toBeNull();
  });

  it("counts real background work, moved-to-background tasks and tasks the CLI said nothing about", () => {
    expect(isBackgroundActivity(task({ backgrounded: true }))).toBe(true);
    // A Workflow / an older CLI carries no flag: background, as before the flag existed.
    expect(isBackgroundActivity(task({ backgrounded: null }))).toBe(true);
    // A sub-agent's own background Bash is still this session's background work.
    expect(
      isBackgroundActivity(task({ kind: "bash", backgrounded: true, owned_by_subagent: true })),
    ).toBe(true);
    expect(isBackgroundActivity(task({ backgrounded: true, status: "completed" }))).toBe(false);
  });

  it("a flag change (moved to the background, ambient flip) is not deduped away", () => {
    useBackgroundTasksStore.getState().clear();
    const { applyTask } = useBackgroundTasksStore.getState();
    applyTask("conv-a", task({ backgrounded: false }));
    applyTask("conv-a", task({ backgrounded: true }));
    expect(useBackgroundTasksStore.getState().sessions["conv-a"]["tk1"].backgrounded).toBe(true);
    applyTask("conv-a", task({ backgrounded: true, ambient: true }));
    expect(useBackgroundTasksStore.getState().sessions["conv-a"]["tk1"].ambient).toBe(true);
  });
});

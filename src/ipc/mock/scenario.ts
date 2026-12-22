// Scripted fixture timeline for the browser mock (dev / Playwright).
//
// It replays a realistic Claude Code turn over the same event shapes the Rust core
// emits, so the conversation UI can be developed and screenshotted with zero backend:
//   send → busy → stream text → tool_use(Read, Grep, Glob) → tool_results → stream
//        text + code → tool_use(Edit) → PERMISSION (pause) → [answer] → tool_result
//        → final → turn_result → idle
// The first message runs three consecutive tools so the grouped "Ran N steps"
// section (ToolSection) is exercised by the mock, not just a single-step run.
//
// Token-by-token deltas with small delays so Playwright can capture mid-stream.

import type {
  BackgroundTask,
  ConversationItem,
  JsonValue,
  NormalizedBlock,
  PermissionDecision,
  PermissionRequestPayload,
  SessionStatePayload,
  SessionUsage,
  TokenUsage,
  WorkflowJournal,
  WorkflowProgress,
  WorkflowRun,
} from "../client";
import { buildAgentMessageEnvelope } from "../../features/conversation/agentMessage";

export interface ScenarioEmit {
  state: (s: SessionStatePayload) => void;
  item: (i: ConversationItem) => void;
  permission: (p: PermissionRequestPayload) => void;
  /** Background-task lifecycle snapshot (optional — only the bg demo emits these). */
  task?: (t: BackgroundTask) => void;
  /** A workflow run's per-agent stream snapshot (optional — only the workflow demo emits it). */
  workflowProgress?: (p: WorkflowProgress) => void;
}

/** The workflow demo's stream snapshot: the script's two phases, and its agents at `states`
 *  (`[label, phase, state, agentId?]`) — the real wire shape (`task_progress.workflow_progress`),
 *  timestamps included: `t0` is when the run started (fixed for the run, so every snapshot agrees),
 *  each agent queues a beat after the previous one and a later one spawns later. */
function demoWorkflowProgress(
  t0: number,
  states: [string, string, string, string?][],
  settled = false,
): WorkflowProgress {
  const phases = ["Research", "Verify"];
  return {
    task_id: "tk_wf",
    tool_use_id: "toolu_wf",
    declared_phases: [
      { title: "Research", detail: "one reviewer per dimension" },
      { title: "Verify", detail: "adversarially confirm each finding" },
    ],
    entries: [
      ...phases.map((title, i) => ({ type: "workflow_phase", index: i + 1, title })),
      ...states.map(([label, phase, state, agentId], i) => ({
        type: "workflow_agent",
        index: i + 1,
        label,
        phaseIndex: phases.indexOf(phase) + 1,
        phaseTitle: phase,
        state,
        model: "claude-opus-5-5",
        promptPreview: `Review the diff for ${label.replace(/^r-/, "")} issues.`,
        queuedAt: t0 + i * 5,
        ...(agentId ? { agentId, startedAt: t0 + i * 700, attempt: 1, lastProgressAt: Date.now() } : {}),
        ...(state === "done" ? { tokens: 41200, toolCalls: 9, durationMs: 48000, resultPreview: "2 findings." } : {}),
        ...(state === "start" && agentId ? { lastToolName: "Grep", lastToolSummary: "unwrap()" } : {}),
      })),
    ],
    elapsed_ms: Date.now() - t0,
    tokens: settled ? 164800 : null,
    tool_uses: settled ? 36 : null,
    settled,
  };
}

/** Build a full BackgroundTask from a partial (mock convenience). */
function taskOf(p: Partial<BackgroundTask> & { task_id: string }): BackgroundTask {
  return {
    kind: "agent",
    tool_use_id: null,
    label: null,
    command: null,
    subagent_type: null,
    model: null,
    agent_id: null,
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
    ...p,
  };
}

/** A background command's time limit (claude 2.1.285+) as the core stamps it — the default
 *  30 min — with `leftMs` of it remaining right now. */
function deadlineIn(leftMs: number): Pick<BackgroundTask, "time_limit_ms" | "deadline_at_ms"> {
  return { time_limit_ms: 30 * 60_000, deadline_at_ms: Date.now() + leftMs };
}

/** A finished sub-agent transcript — what `load_subagent_transcript` returns. Used by
 *  the browser mock so the transcript popover renders real-shaped content in dev. */
export const DEMO_SUBAGENT_TRANSCRIPT: ConversationItem[] = [
  {
    kind: "user_message",
    id: "su1",
    parent_tool_use_id: null,
    text: "Explore the supervisor module and map its structure: the protocol types, the assembler, and how background tasks flow through it. Return a concise structured map.",
    replay: false,
  },
  {
    kind: "assistant_message",
    id: "sa1",
    parent_tool_use_id: null,
    blocks: [
      { type: "thinking", text: "Let me list the supervisor directory first, then read the key files to map the data flow." },
      { type: "text", text: "I'll start by listing the `supervisor/` module, then read the key files." },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -1 src-tauri/src/supervisor", description: "list module" } },
    ],
  },
  {
    kind: "tool_result",
    tool_use_id: "t1",
    is_error: false,
    parent_tool_use_id: null,
    content: "assembler.rs\ncontrol.rs\nhistory.rs\nmodel.rs\nprotocol.rs\nsession.rs\nsubagents.rs\ntransport.rs",
  },
  {
    kind: "assistant_message",
    id: "sa2",
    parent_tool_use_id: null,
    blocks: [
      {
        type: "text",
        text: "Here's the module map:\n\n- **protocol.rs** — serde types for the stream-json wire\n- **assembler.rs** — normalization + background-task registry\n- **session.rs** — tokio actor per session\n- **subagents.rs** — disk readers (sub-agent transcript, workflow manifest)\n\nBackground-task flow: `task_started → task_progress → task_updated → task_notification`, each event re-emitted as a full `BackgroundTask`.",
      },
    ],
  },
];

/** A finished MULTI-TURN conversation — what `load_session_history` returns for the History
 *  panel's demo rows. Distinct from the sub-agent transcript above, which has a single
 *  opening turn by design: a real conversation is a back-and-forth, and the preview has to
 *  exercise that (several human messages in a row is what the message minimap maps). */
export const DEMO_HISTORY_TRANSCRIPT: ConversationItem[] = [
  ...DEMO_SUBAGENT_TRANSCRIPT,
  {
    kind: "user_message",
    id: "hu2",
    parent_tool_use_id: null,
    text: "Good. Now walk me through how a background task reaches the UI — I want to know which layer decides a task is finished.",
    replay: false,
  },
  {
    kind: "assistant_message",
    id: "ha2",
    parent_tool_use_id: null,
    blocks: [
      {
        type: "text",
        text: "The assembler owns that call. `task_notification` is the terminal event; the front never infers completion from a `tool_result` arriving, because the two can land out of order.",
      },
    ],
  },
  {
    kind: "user_message",
    id: "hu3",
    parent_tool_use_id: null,
    text: "/compact",
    replay: false,
  },
  {
    kind: "assistant_message",
    id: "ha3",
    parent_tool_use_id: null,
    blocks: [{ type: "text", text: "Conversation compacted." }],
  },
  {
    kind: "user_message",
    id: "hu4",
    parent_tool_use_id: null,
    text: "Last thing: add a regression test for the out-of-order case, then summarise what changed.",
    replay: false,
  },
  {
    kind: "assistant_message",
    id: "ha4",
    parent_tool_use_id: null,
    blocks: [
      { type: "text", text: "Added — the test drives a `tool_result` BEFORE its notification and asserts the card stays live." },
    ],
  },
];

/** A canned workflow-run manifest — what `load_workflow_run` returns — so the
 *  <WorkflowDetail> 3-panel view (phases → agents → transcript) renders real-shaped content
 *  in dev. Mirrors the on-disk `workflows/wf_<id>.json` shape (camelCase, raw
 *  workflowProgress entries). Two phases: Research (one agent done, one running) and Verify
 *  (one queued). */
export const DEMO_WORKFLOW_RUN: WorkflowRun = {
  runId: "wf_demo123",
  taskId: "tk_wf",
  // The mock returns this only once the run is DONE (the manifest is end-only), so completed.
  status: "completed",
  workflowName: "review-changes",
  defaultModel: "claude-opus-4-8",
  durationMs: 18420,
  agentCount: 3,
  totalTokens: 64210,
  totalToolCalls: 27,
  summary: null,
  phases: [
    { title: "Research", detail: "explore the diff across dimensions" },
    { title: "Verify", detail: "adversarially confirm each finding" },
  ],
  workflowProgress: [
    { type: "workflow_phase", index: 1, title: "Research" },
    {
      type: "workflow_agent",
      index: 1,
      label: "r-correctness",
      phaseTitle: "Research",
      phaseIndex: 1,
      agentId: "demoagent_fg",
      agentType: "general-purpose",
      model: "claude-opus-4-8",
      state: "done",
      tokens: 31840,
      toolCalls: 14,
      durationMs: 9120,
      promptPreview:
        "Review the changed files for correctness bugs: off-by-one, null handling, race conditions. Return structured findings.",
      resultPreview:
        "2 findings: (1) unguarded array access in parseWorkflow when workflowProgress is null; (2) poll interval not cleared on unmount.",
    },
    {
      type: "workflow_agent",
      index: 2,
      label: "r-perf",
      phaseTitle: "Research",
      phaseIndex: 1,
      agentId: "demoagent_bg",
      agentType: "general-purpose",
      model: "claude-opus-4-8",
      state: "done",
      tokens: 12480,
      toolCalls: 6,
      durationMs: 7340,
      promptPreview: "Review the changed files for performance regressions and needless re-renders.",
      resultPreview: "No regression: the new memo keys are stable and the poll is cleared on unmount.",
    },
    { type: "workflow_phase", index: 2, title: "Verify" },
    {
      type: "workflow_agent",
      index: 3,
      label: "v-correctness",
      phaseTitle: "Verify",
      phaseIndex: 2,
      agentId: "demoagent_v",
      agentType: "general-purpose",
      model: "claude-haiku-4-5",
      state: "done",
      tokens: 19890,
      toolCalls: 7,
      durationMs: 1960,
      promptPreview: "Adversarially verify each correctness finding — try to refute it.",
      resultPreview: "Both findings confirmed against the code.",
    },
  ],
  result: null,
};

/** The demo run's live journal — what the Rust watcher pushes mid-run. Kept consistent with
 *  the manifest above (same agent ids) so the live overview and the post-run report describe
 *  the same three agents: r-correctness done, r-perf in flight, v-correctness queued (a queued
 *  agent has NOT been spawned, so the journal — which only knows spawns — doesn't list it).
 *  Shaped like a claude ≥ 2.1.272 journal: each agent carries its script label + phase. */
export function demoWorkflowJournal(): WorkflowJournal {
  const agent = (agentId: string, label: string, phase: string, done: boolean, lastStarted: number) => ({
    key: `v2:${agentId}`,
    agentId,
    label,
    phase,
    done,
    failed: false,
    lastStarted,
  });
  return isDemoWorkflowDone()
    ? {
        started: 3,
        done: 3,
        failed: 0,
        namesAgents: true,
        agents: [
          agent("demoagent_fg", "r-correctness", "Research", true, 1),
          agent("demoagent_bg", "r-perf", "Research", true, 2),
          agent("demoagent_v", "v-correctness", "Verify", true, 4),
        ],
      }
    : {
        started: 2,
        done: 1,
        failed: 0,
        namesAgents: true,
        agents: [
          agent("demoagent_fg", "r-correctness", "Research", true, 1),
          agent("demoagent_bg", "r-perf", "Research", false, 2),
        ],
      };
}

// Demo-only flag: the dynamic workflow's manifest exists ONLY once the run is done (mirrors
// reality — the CLI writes it at the end). While false, the mock's `load_workflow_run` returns
// null so the modal shows its LIVE overview; once true it returns the rich manifest. Flipped
// by the workflow demo's completion step.
let demoWorkflowDone = false;
export function isDemoWorkflowDone(): boolean {
  return demoWorkflowDone;
}

/** Canned output for the background-shell demo, returned by the mock's
 *  `read_task_output` so the <BashOutputPopover> renders real-shaped logs in dev. */
const BASH_OUTPUTS: Record<string, string> = {
  tk_dev:
    "VITE v5.4.2  ready in 412 ms\n\n  ➜  Local:   http://localhost:1420/\n  ➜  Network: use --host to expose\n  ➜  press h + enter to show help\n\n[12:04:18] hmr update /src/App.tsx\n[12:04:31] hmr update /src/ui/conductor-conversation.css\n",
  tk_build:
    "vite v5.4.2 building for production...\n✓ 1240 modules transformed.\ndist/index.html                   0.46 kB │ gzip:  0.30 kB\ndist/assets/index-a1b2c3.css     38.91 kB │ gzip:  7.12 kB\ndist/assets/index-d4e5f6.js     284.10 kB │ gzip: 92.34 kB\n✓ built in 9.40s\n",
};

/** Canned event stream for the Monitor demo, returned by the mock's `read_task_output`
 *  so the <MonitorBar>'s <TaskOutputPopover> tails real-shaped events in dev. One line
 *  per event — the append-only shape the `Monitor` tool writes to `tasks/<id>.output`. */
const MONITOR_OUTPUTS: Record<string, string> = {
  tk_mon:
    "[12:04:18] GET /api/health 200 4ms\n[12:04:19] GET /api/tasks 200 22ms\n[12:04:21] POST /api/login 401 8ms\n[12:04:23] GET /api/tasks 200 19ms\n[12:04:26] WARN slow query (842ms) tasks.list\n[12:04:28] GET /api/health 200 3ms\n",
  tk_mon2:
    "▶ build started\n✓ typecheck passed\n✓ 1240 modules transformed\n✓ built in 9.40s\n■ stream ended\n",
};

/** The mock side of `read_task_output` — canned logs keyed by the demo task ids
 *  (background shell commands AND Monitor watches share the on-disk output sink). */
export function mockTaskOutput(taskId: string): string | null {
  return BASH_OUTPUTS[taskId] ?? MONITOR_OUTPUTS[taskId] ?? null;
}

const MODEL = "claude-opus-4-8[1m]";
export const MOCK_SESSION_ID = "01HVMOCK-S3SSION-ID";

// Visual-verification override for the context ring's pre-first-turn states, which the
// mock cannot otherwise reach (it seeds a fully-known window): `?ctx=none` = nothing
// reported yet (a conversation that never ran), `?ctx=nowindow` = tokens known but the
// window not — a first turn in flight, or a conversation just reloaded from its
// transcript (which carries no window). Baked into `baseState` so every emission
// inherits it.
const CTX_DEMO =
  typeof location !== "undefined" ? new URLSearchParams(location.search).get("ctx") : null;

/** The capture fixture's last root call, broken down (see `context_usage`). */
const DEMO_CONTEXT_USAGE: TokenUsage = { input: 5069, cache_creation: 9061, cache_read: 15626, output: 812 };

/** Demo turns ended so far, and what their main loop consumed (see demoSessionUsage). */
let demoTurns = 0;
let demoMainSpend: TokenUsage = { input: 0, cache_creation: 0, cache_read: 0, output: 0 };

/** What a demo turn consumed — scaled from the fixture, so totals across turns stay plausible.
 *  Each call also adds the turn to the demo session's running spend (see demoSessionUsage):
 *  every scripted `turn_result` is built through here, so the idle state that follows it
 *  carries the grown total, exactly as the CLI's cumulative `modelUsage` rides the state
 *  pushed after each `result`. */
function demoTurnUsage(scale: number): TokenUsage {
  const u = {
    input: Math.round(5069 * scale),
    cache_creation: Math.round(9061 * scale * 0.4),
    cache_read: Math.round(15626 * scale * 2.2),
    output: Math.round(812 * scale),
  };
  demoTurns += 1;
  demoMainSpend = {
    input: demoMainSpend.input + u.input,
    cache_creation: demoMainSpend.cache_creation + u.cache_creation,
    cache_read: demoMainSpend.cache_read + u.cache_read,
    output: demoMainSpend.output + u.output,
  };
  return u;
}

/**
 * The demo session's cumulative, all-agent spend — the mock twin of `result.modelUsage`: the
 * main loop's turns plus what sub-agents and helper calls spent on top (a real session's total
 * is well above its main loop's, hence the multiplier), a helper Haiku among the models. `null`
 * before the first demo turn ends, like a fresh session. `?ctx=nowindow` (a reloaded
 * conversation) seeds it from "disk" instead: see {@link demoSessionUsageSeed}.
 */
function demoSessionUsage(): SessionUsage | null {
  if (demoTurns === 0) return null;
  const scale = (n: number) => Math.round(n * 2.6);
  const opus: TokenUsage = {
    input: scale(demoMainSpend.input),
    cache_creation: scale(demoMainSpend.cache_creation),
    cache_read: scale(demoMainSpend.cache_read) * 9,
    output: scale(demoMainSpend.output),
  };
  const haiku: TokenUsage = { input: 514 * demoTurns, cache_creation: 0, cache_read: 0, output: 11 * demoTurns };
  return {
    total: {
      input: opus.input + haiku.input,
      cache_creation: opus.cache_creation,
      cache_read: opus.cache_read,
      output: opus.output + haiku.output,
    },
    cost_usd: 0.12 * demoTurns + 0.4,
    per_model: [
      { model: MODEL, usage: opus, cost_usd: 0.12 * demoTurns + 0.4 },
      { model: "claude-haiku-4-5-20251001", usage: haiku, cost_usd: 0.0006 * demoTurns },
    ],
  };
}

const baseState: SessionStatePayload = {
  busy: false,
  session_id: MOCK_SESSION_ID,
  cwd: null,
  model: MODEL,
  permission_mode: "auto",
  output_style: null,
  effort: "xhigh",
  ultracode: false,
  ultracode_available: null,
  activity: null,
  awaiting_permission: false,
    retry: null,
  link: null,
  ended: false,
  context_tokens: CTX_DEMO === "none" ? null : 29756,
  // The same fill, broken down as the real CLI reports it (the capture fixture's numbers:
  // 5069 + 9061 + 15626 = 29756) — so the telemetry deck's token bar has something real-shaped.
  context_usage: CTX_DEMO === "none" ? null : DEMO_CONTEXT_USAGE,
  context_window: CTX_DEMO === "none" || CTX_DEMO === "nowindow" ? null : 1000000,
  rate_limit: {
    status: "allowed",
    resets_at: Math.floor(Date.now() / 1000) + 2 * 3600 + 14 * 60,
    limit_type: "five_hour",
    using_overage: false,
  },
};

export const idleState = (): SessionStatePayload => ({ ...baseState, session_usage: demoSessionUsage() });

/** What the mock seeds from "the transcript's last cost-state line" on load. Default: nothing
 *  (the demo has no transcript). `?ctx=nowindow` reproduces a RELOADED conversation, which
 *  shows the spend recorded at its last close until the next turn ends. */
export const demoSessionUsageSeed = (): SessionUsage | null =>
  CTX_DEMO === "nowindow"
    ? {
        total: { input: 48_210, cache_creation: 2_914_300, cache_read: 55_120_400, output: 412_900 },
        cost_usd: 38.42,
        per_model: [],
      }
    : null;

/** What the mock seeds from "the transcript" on load. Default: nothing (the demo has no
 *  transcript). `?ctx=nowindow` reproduces a RELOADED conversation — the transcript
 *  carries the token count but never the window, so the ring must stay openable with no
 *  percentage until the next turn ends. */
export const demoContextFill = (): {
  context_tokens: number | null;
  context_window: number | null;
  context_usage: TokenUsage | null;
} => ({
  context_tokens: CTX_DEMO === "nowindow" ? 29756 : null,
  context_window: null,
  context_usage: CTX_DEMO === "nowindow" ? DEMO_CONTEXT_USAGE : null,
});

// ---- Fixture content -------------------------------------------------------

const M1_TEXT =
  "I'll inspect `src/App.tsx` to understand the streaming bug, then propose a fix.\n\n";

const READ_RESULT = `  9  useEffect(() => {
 10    // subscribes but never cleans up -> listener leak
 11    events.sessionMessageEvent.listen((e) => apply(e.payload));
 12  }, []);`;

const M2_TEXT = `The problem: the \`useEffect\` subscribes to the event but never **unsubscribes** on unmount, which leaks a listener on every mount. Here's the fix:

\`\`\`tsx
useEffect(() => {
  const un = events.sessionMessageEvent.listen((e) => apply(e.payload));
  return () => { un.then((f) => f()); };
}, [session]);
\`\`\`

I'll apply the change.`;

const EDIT_OLD = `  useEffect(() => {
    events.sessionMessageEvent.listen((e) => apply(e.payload));
  }, []);`;

const EDIT_NEW = `  useEffect(() => {
    const un = events.sessionMessageEvent.listen((e) => apply(e.payload));
    return () => { un.then((f) => f()); };
  }, [session]);`;

const EDIT_INPUT = {
  file_path: "src/App.tsx",
  old_string: EDIT_OLD,
  new_string: EDIT_NEW,
};

const M3_ALLOW =
  "Fixed ✓ The subscription is now cleaned up on unmount — no more listener leak. Want me to run the tests?";

const M3_DENY =
  "Got it, I won't apply the change. Let me know if you'd prefer a different approach.";

const PERMISSION: PermissionRequestPayload = {
  request_id: "perm_edit_1",
  tool_name: "Edit",
  tool_use_id: "toolu_edit",
  input: EDIT_INPUT,
  title: "Edit src/App.tsx",
  description: "Apply the subscription-cleanup fix",
  suggestions: [],
  blocked_path: null,
  decision_reason: null,
  agent_id: null,
};

const Q_INTRO =
  "Before coding the authentication, I need your input on two things:\n\n";

const QUESTION: PermissionRequestPayload = {
  request_id: "ask_q_1",
  tool_name: "AskUserQuestion",
  tool_use_id: "toolu_ask",
  input: {
    questions: [
      {
        header: "Approach",
        question: "Which authentication approach do you prefer?",
        multiSelect: false,
        options: [
          { label: "JWT (stateless)", description: "Signed tokens, no server state, easy to scale." },
          { label: "Server sessions", description: "Cookie + server-side store, easy revocation." },
          { label: "Delegated OAuth", description: "Google / GitHub, no passwords to manage." },
        ],
      },
      {
        header: "Storage",
        question: "Where to store the token on the client?",
        multiSelect: false,
        options: [
          { label: "Cookie httpOnly", description: "Inaccessible to JS, recommended." },
          { label: "localStorage", description: "Simple, but exposed to XSS." },
        ],
      },
      {
        header: "Extras",
        question: "Which protections do you want to enable? (multiple choices allowed)",
        multiSelect: true,
        options: [
          { label: "Rate limiting", description: "Limit login attempts." },
          { label: "2FA", description: "Two-factor authentication (TOTP)." },
          { label: "Refresh tokens", description: "Silent session renewal." },
        ],
      },
    ],
  },
  title: "Claude is asking you a question",
  description: "Your choice guides the rest of the implementation.",
  suggestions: [],
  blocked_path: null,
  decision_reason: null,
  agent_id: null,
};

/** MCP elicitations (`?demo=elicitation` / `?demo=elicitationurl`): an MCP server stops
 *  mid tool call to ask for a form or a browser step. Same shape as the Rust session's
 *  payload (`tool_name` = the reserved `McpElicitation`, details in `input`). */
const ELICITATION_FORM: PermissionRequestPayload = {
  request_id: "elicit_1",
  tool_name: "McpElicitation",
  tool_use_id: "",
  input: {
    server_name: "deploy",
    display_name: "Deploy",
    message: "Where should this build go? Production needs a reason for the change log.",
    mode: "form",
    url: null,
    elicitation_id: null,
    requested_schema: {
      type: "object",
      properties: {
        env: {
          type: "string",
          title: "Environment",
          oneOf: [
            { const: "staging", title: "Staging" },
            { const: "production", title: "Production" },
          ],
        },
        reason: { type: "string", title: "Reason", description: "Shown in the change log.", minLength: 3 },
        replicas: { type: "integer", title: "Replicas", minimum: 1, maximum: 10, default: 2 },
        notify: { type: "boolean", title: "Notify the team on Slack", default: true },
        regions: {
          type: "array",
          title: "Regions",
          items: { type: "string", enum: ["eu-west", "us-east", "ap-south"] },
        },
      },
      required: ["env", "reason"],
    },
  },
  title: null,
  description: "Where should this build go? Production needs a reason for the change log.",
  suggestions: null,
  blocked_path: null,
  decision_reason: null,
  agent_id: null,
};

const ELICITATION_URL: PermissionRequestPayload = {
  ...ELICITATION_FORM,
  request_id: "elicit_url_1",
  input: {
    server_name: "github",
    display_name: "GitHub",
    message: "Sign in to GitHub to let the server open the pull request on your behalf.",
    mode: "url",
    url: "https://github.com/login/oauth/authorize?client_id=demo&state=f1d3ck",
    elicitation_id: "el-demo-1",
    requested_schema: null,
  },
  title: "Connect your GitHub account",
  description: "Sign in to GitHub to let the server open the pull request on your behalf.",
};

// ---- Driver ----------------------------------------------------------------

/**
 * Drives one scripted turn. `start()` runs up to the permission prompt and pauses;
 * `resolvePermission()` resumes with the continuation matching the decision.
 */
export class ScenarioDriver {
  private timers: ReturnType<typeof setTimeout>[] = [];
  private clock = 0;
  private awaiting = false;
  private mode: "edit" | "question" | "elicitation" = "edit";
  private pendingId: string | null = null;
  /** Background tasks emitted by the shell / monitor demos, so `stopTask` can re-emit a
   *  known one as stopped (mirroring the core's `stop_task` → `task_*` flow). */
  private bgTasks = new Map<string, BackgroundTask>();

  constructor(
    private emit: ScenarioEmit,
    private busyState: SessionStatePayload = { ...baseState, busy: true, activity: "thinking" },
  ) {}

  /** Schedule `fn` `deltaMs` after the previous scheduled step. */
  private step(deltaMs: number, fn: () => void) {
    this.clock += deltaMs;
    this.timers.push(setTimeout(fn, this.clock));
  }

  private streamText(messageId: string, text: string, chunk = 3, perChunkMs = 26) {
    for (let i = 0; i < text.length; i += chunk) {
      const piece = text.slice(i, i + chunk);
      this.step(perChunkMs, () =>
        this.emit.item({ kind: "text_delta", message_id: messageId, text: piece }),
      );
    }
  }

  start() {
    this.reset();
    this.mode = "edit";
    this.pendingId = PERMISSION.request_id;
    this.emit.state({ ...this.busyState });

    // --- m1: intro + Read tool ---
    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    this.streamText("m1", M1_TEXT);
    this.step(180, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: M1_TEXT },
          { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "src/App.tsx" } },
          { type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "useState", path: "src" } },
          { type: "tool_use", id: "toolu_glob", name: "Glob", input: { pattern: "**/*.tsx" } },
        ],
      }),
    );
    this.step(520, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_read",
        content: READ_RESULT,
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(140, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_grep",
        content: "src/App.tsx:12: const [count, setCount] = useState(0)\nsrc/Counter.tsx:4: const [n] = useState(0)",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(140, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_glob",
        content: "src/App.tsx\nsrc/Counter.tsx\nsrc/main.tsx",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );

    // --- m2: diagnosis + code + Edit tool ---
    this.step(300, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    this.streamText("m2", M2_TEXT, 3, 20);
    this.step(180, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: M2_TEXT },
          { type: "tool_use", id: "toolu_edit", name: "Edit", input: EDIT_INPUT },
        ],
      }),
    );

    // --- permission prompt, then PAUSE ---
    this.step(360, () => {
      this.awaiting = true;
      this.emit.permission(PERMISSION);
      this.emit.state({ ...baseState, busy: true, activity: null, awaiting_permission: true });
    });
  }

  /** MCP elicitation demo: the agent calls an MCP tool, whose server stops to ask the
   *  user for a form (`url` false) or a browser sign-in (`url` true). */
  startElicitation(url: boolean) {
    this.reset();
    this.mode = "elicitation";
    const req = url ? ELICITATION_URL : ELICITATION_FORM;
    this.pendingId = req.request_id;
    this.emit.state({ ...this.busyState });
    const intro = url
      ? "I'll open the pull request through the GitHub MCP server.\n\n"
      : "I'll ship this build with the deploy MCP server.\n\n";
    const tool = url ? "mcp__github__create_pull_request" : "mcp__deploy__deploy";
    this.step(240, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    this.streamText("m1", intro);
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: intro },
          { type: "tool_use", id: "toolu_mcp", name: tool, input: url ? { title: "Fix login" } : { build: "1.4.2" } },
        ],
      }),
    );
    this.step(320, () => {
      this.awaiting = true;
      this.emit.permission(req);
      this.emit.state({ ...baseState, busy: true, activity: null, awaiting_permission: true });
    });
  }

  /** Scripted AskUserQuestion flow: short intro, then a questionnaire prompt. */
  startQuestion() {
    this.reset();
    this.mode = "question";
    this.pendingId = QUESTION.request_id;
    this.emit.state({ ...this.busyState });

    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    this.streamText("m1", Q_INTRO);
    this.step(180, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [{ type: "text", text: Q_INTRO }],
      }),
    );
    this.step(320, () => {
      this.awaiting = true;
      this.emit.permission(QUESTION);
      this.emit.state({ ...baseState, busy: true, activity: null, awaiting_permission: true });
    });
  }

  /**
   * Background-tools demo (`?demo=background`): one FOREGROUND sub-agent (streams
   * inline, finishes) then one BACKGROUND sub-agent that keeps running after the turn
   * ends — so the inline card, the pinned AgentBar, the "backgrounding" status colour
   * and (via load_subagent_transcript) the transcript popover all render in dev.
   */
  startBackground() {
    this.reset();
    this.emit.state({ ...this.busyState });

    // --- foreground sub-agent: streams inline, then completes ---
    this.step(220, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "I'm running a security audit via a sub-agent.\n\n";
    this.streamText("m1", t1);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          {
            type: "tool_use",
            id: "toolu_fg",
            name: "Agent",
            input: {
              description: "Security audit",
              subagent_type: "security",
              prompt:
                "Audit the security of the auth module and list the findings, sorted by severity (high / medium / low), with a proposed fix for each.",
            },
          },
        ],
      }),
    );
    this.step(60, () =>
      this.emit.task?.(
        taskOf({ task_id: "tk_fg", tool_use_id: "toolu_fg", label: "Security audit", subagent_type: "security", model: "claude-haiku-4-5", status: "running" }),
      ),
    );
    // live sub-thread content (scoped under toolu_fg)
    this.step(240, () =>
      this.emit.item({ kind: "message_started", id: "sa_fg", role: "assistant", parent_tool_use_id: "toolu_fg" }),
    );
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "sa_fg",
        parent_tool_use_id: "toolu_fg",
        blocks: [
          {
            type: "text",
            text: "3 findings: (1) no rate-limit on `/login` [high], (2) tokens in localStorage [medium], (3) no refresh-token rotation [medium].",
          },
        ],
      }),
    );
    this.step(200, () =>
      this.emit.task?.(
        taskOf({ task_id: "tk_fg", tool_use_id: "toolu_fg", label: "Security audit", subagent_type: "security", model: "claude-haiku-4-5", status: "completed", agent_id: "demoagent_fg", tokens: 18400, tool_uses: 7, duration_ms: 21000 }),
      ),
    );
    this.step(120, () =>
      this.emit.item({ kind: "tool_result", tool_use_id: "toolu_fg", content: "3 findings reported (1 high, 2 medium).", is_error: false, parent_tool_use_id: null }),
    );

    // --- background sub-agent: launched detached, stays running past the turn ---
    this.step(280, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    const t2 = "Now I'm launching a code explorer in the background. I'll let you know when it's done — you can keep talking to me in the meantime.";
    this.streamText("m2", t2, 3, 18);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t2 },
          {
            type: "tool_use",
            id: "toolu_bg",
            name: "Agent",
            input: {
              description: "Explore the code",
              subagent_type: "Explore",
              run_in_background: true,
              prompt: "Explore the supervisor module and map its structure: protocol types, the assembler, and how background tasks flow.",
            },
          },
        ],
      }),
    );
    this.step(120, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_bg",
        content:
          "Async agent launched successfully.\nagentId: demoagent_bg\noutput_file: /Users/dev/.claude/projects/x/subagents/agent-demoagent_bg.jsonl",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(60, () =>
      this.emit.task?.(
        taskOf({ task_id: "tk_bg", tool_use_id: "toolu_bg", label: "Explore the code", subagent_type: "Explore", model: "claude-sonnet-4-6", status: "running" }),
      ),
    );
    this.step(220, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.021, num_turns: 2, duration_ms: 26000, duration_api_ms: 18600, ttft_ms: 900, usage: demoTurnUsage(2) }),
    );
    // Idle main loop, but tk_bg keeps running → conversation goes "backgrounding".
    this.step(40, () => this.emit.state(idleState()));
    // …then the background agent finishes a few seconds later: it drops out of the
    // AgentBar / FlightDeck badge, and the conversation falls back from "backgrounding"
    // to idle. (Exercises the disappear-on-complete behaviour in dev.)
    this.step(14000, () =>
      this.emit.task?.(
        taskOf({ task_id: "tk_bg", tool_use_id: "toolu_bg", label: "Explore the code", subagent_type: "Explore", model: "claude-sonnet-4-6", status: "completed", agent_id: "demoagent_bg", tokens: 42000, tool_uses: 15, duration_ms: 38000 }),
      ),
    );
  }

  /** Record + emit a background task snapshot (so `stopTask` can find it later). */
  private emitTask(t: BackgroundTask) {
    this.bgTasks.set(t.task_id, t);
    this.emit.task?.(t);
  }

  /**
   * Background-shell demo (`?demo=shell`): a FOREGROUND command (in flight while busy →
   * the bottom "$ command…" indicator, registre 1), then TWO `run_in_background`
   * commands — a dev server that keeps running (Stop button + live output tail) and a
   * build that completes a few seconds later (finished row with duration + exit code).
   * Exercises the pinned <BashBar>, the <BashOutputPopover> and stop_task end to end.
   */
  startShell() {
    this.reset();
    this.bgTasks.clear();
    this.emit.state({ ...this.busyState });

    // --- foreground command: stays in flight a moment → "$ pnpm test…" at the bottom ---
    this.step(220, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "I'm running the test suite, then a few background commands.\n\n";
    this.streamText("m1", t1);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          { type: "tool_use", id: "toolu_fg", name: "Bash", input: { command: "pnpm test -- --run", description: "run the test suite" } },
        ],
      }),
    );
    // Held in flight (no result) so the working indicator shows the live command.
    this.step(2200, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_fg",
        content: "Test Files  12 passed (12)\nTests  148 passed (148)\nDuration  3.41s",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );

    // --- background #1: a dev server that KEEPS running (Stop button + live tail) ---
    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    const t2 = "I'm starting the dev server in the background — you can keep talking to me in the meantime.";
    this.streamText("m2", t2, 3, 18);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t2 },
          { type: "tool_use", id: "toolu_dev", name: "Bash", input: { command: "pnpm dev", description: "start dev server", run_in_background: true } },
        ],
      }),
    );
    this.step(120, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_dev",
        content:
          "Command running in background with ID: tk_dev. Output is being written to: /Users/dev/.claude/projects/x/tasks/tk_dev.output. You will be notified when it completes.",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(60, () =>
      this.emitTask(taskOf({ task_id: "tk_dev", kind: "bash", tool_use_id: "toolu_dev", label: "pnpm dev", command: "pnpm dev --host", status: "running", output_file: "tasks/tk_dev.output", ...deadlineIn(26 * 60_000) })),
    );

    // --- background #2: a build that COMPLETES a few seconds later ---
    this.step(220, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2b",
        parent_tool_use_id: null,
        blocks: [
          { type: "tool_use", id: "toolu_build", name: "Bash", input: { command: "pnpm build", description: "production build", run_in_background: true } },
        ],
      }),
    );
    this.step(60, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_build",
        content:
          "Command running in background with ID: tk_build. Output is being written to: /Users/dev/.claude/projects/x/tasks/tk_build.output.",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(60, () =>
      this.emitTask(taskOf({ task_id: "tk_build", kind: "bash", tool_use_id: "toolu_build", label: "production build", command: "pnpm build", status: "running", output_file: "tasks/tk_build.output", ...deadlineIn(30 * 60_000) })),
    );

    // --- background #3: a test watcher launched earlier, about to hit its time limit ---
    this.step(60, () =>
      this.emitTask(taskOf({ task_id: "tk_watch", kind: "bash", tool_use_id: "toolu_watch", label: "test watcher", command: "pnpm vitest --watch", status: "running", backgrounded: true, output_file: "tasks/tk_watch.output", ...deadlineIn(4 * 60_000) })),
    );

    this.step(220, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.014, num_turns: 2, duration_ms: 8200, duration_api_ms: 6100, ttft_ms: 700, usage: demoTurnUsage(2) }),
    );
    // Idle main loop, but the two bg commands keep running → conversation "backgrounding".
    this.step(40, () => this.emit.state(idleState()));
    // …the watcher reaches its limit: the CLI's bare `stopped` edge, then the notification
    // that names the cause → the thread's "Background command stopped — reached its 30 min
    // time limit" line.
    const watchStopped = taskOf({ task_id: "tk_watch", kind: "bash", tool_use_id: "toolu_watch", label: "test watcher", command: "pnpm vitest --watch", status: "stopped", backgrounded: true, output_file: "tasks/tk_watch.output", time_limit_ms: 30 * 60_000 });
    this.step(3000, () => this.emitTask(watchStopped));
    this.step(10, () =>
      this.emitTask({
        ...watchStopped,
        stop_cause: "deadline",
        summary: 'Background command "test watcher" was stopped after reaching its background time limit',
      }),
    );
    // …the build finishes a few seconds later: its row flips to completed (duration + exit).
    this.step(6000, () =>
      this.emitTask(
        taskOf({
          task_id: "tk_build",
          kind: "bash",
          tool_use_id: "toolu_build",
          label: "production build",
          command: "pnpm build",
          status: "completed",
          duration_ms: 9400,
          summary: 'Background command "pnpm build" completed (exit code 0)',
          output_file: "tasks/tk_build.output",
        }),
      ),
    );
  }

  /**
   * `?demo=wake` — ONE response spread over three CLI turns, the shape of a build-and-test run:
   * the agent starts the tests in the background and ends its turn ("Rust tests running."), the
   * CLI wakes it with a `<task-notification>` when they finish, it starts the final build the same
   * way, and is woken once more to conclude. Under clean output it must read as one fold with only
   * the last message in clear — not a fold, a "final" message, a fold, another "final"…
   */
  startWake() {
    this.reset();
    this.emit.state({ ...this.busyState });
    const msg = (id: string, blocks: NormalizedBlock[]) => {
      this.step(160, () =>
        this.emit.item({ kind: "message_started", id, role: "assistant", parent_tool_use_id: null }),
      );
      this.step(220, () => this.emit.item({ kind: "assistant_message", id, parent_tool_use_id: null, blocks }));
    };
    const result = (id: string, content: string) =>
      this.step(260, () =>
        this.emit.item({ kind: "tool_result", tool_use_id: id, content, is_error: false, parent_tool_use_id: null }),
      );
    const bash = (id: string, command: string, description: string, background = false): NormalizedBlock => ({
      type: "tool_use",
      id,
      name: "Bash",
      input: background ? { command, description, run_in_background: true } : { command, description },
    });
    const turnEnd = (ms: number) => {
      this.step(200, () =>
        this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.01, num_turns: 3, duration_ms: ms, duration_api_ms: ms / 2, ttft_ms: 700, usage: demoTurnUsage(3) }),
      );
      this.step(40, () => this.emit.state(idleState()));
    };
    const wake = (n: number, task: string, tool: string, summary: string) => {
      this.step(400, () => this.emit.state({ ...this.busyState }));
      this.step(10, () =>
        this.emit.item({
          kind: "user_message",
          id: `wake_${n}`,
          text: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<output-file>/tmp/claude/tasks/${task}.output</output-file>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>`,
          parent_tool_use_id: null,
          replay: true,
        }),
      );
    };

    // --- turn 1: the fix, a check, then the tests in the background ---
    msg("w1", [
      { type: "text", text: "Root cause confirmed. Writing the final fix and removing the instrumentation." },
      { type: "tool_use", id: "toolu_w1", name: "Write", input: { file_path: "/repo/src-tauri/src/display_sync/mod.rs", content: "// fix" } },
      { type: "tool_use", id: "toolu_e1", name: "Edit", input: { file_path: "/repo/src-tauri/src/lib.rs", old_string: "a", new_string: "b" } },
      bash("toolu_chk", "cargo check", "Check the crate compiles"),
    ]);
    result("toolu_w1", "File created successfully.");
    result("toolu_e1", "The file has been updated successfully.");
    result("toolu_chk", "Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.17s");
    msg("w2", [
      { type: "text", text: "Compiles without warnings. Running the Rust tests, then rebuilding the test app." },
      bash("toolu_tests", "cargo test --lib", "Run the Rust tests", true),
      { type: "text", text: "Rust tests running." },
    ]);
    result("toolu_tests", "Command running in background with ID: btests. Output is being written to: /tmp/claude/tasks/btests.output");
    const tests = { task_id: "btests", kind: "bash" as const, tool_use_id: "toolu_tests", label: "Run the Rust tests", command: "cargo test --lib", output_file: "tasks/btests.output" };
    this.step(40, () => this.emitTask(taskOf({ ...tests, status: "running" })));
    turnEnd(31000);
    this.step(2000, () => this.emitTask(taskOf({ ...tests, status: "completed", duration_ms: 4000 })));

    // --- turn 2, woken by the tests finishing: read them, start the final build ---
    wake(1, "btests", "toolu_tests", 'Background command "Run the Rust tests" completed (exit code 0)');
    msg("w3", [bash("toolu_cat1", "cat /tmp/claude/tasks/btests.output", "Read the test results")]);
    result("toolu_cat1", "test result: ok. 1678 passed; 0 failed; 90 ignored");
    msg("w4", [
      { type: "text", text: "1678 Rust tests pass. Rebuilding the test app with the final fix only." },
      bash("toolu_build", "pnpm tauri build", "Rebuild the test app", true),
      { type: "tool_use", id: "toolu_mem", name: "Write", input: { file_path: "/repo/memory/note.md", content: "note" } },
      { type: "text", text: "Final build running." },
    ]);
    result("toolu_build", "Command running in background with ID: bbuild. Output is being written to: /tmp/claude/tasks/bbuild.output");
    result("toolu_mem", "File created successfully.");
    const build = { task_id: "bbuild", kind: "bash" as const, tool_use_id: "toolu_build", label: "Rebuild the test app", command: "pnpm tauri build", output_file: "tasks/bbuild.output" };
    this.step(40, () => this.emitTask(taskOf({ ...build, status: "running" })));
    turnEnd(12000);
    this.step(2000, () => this.emitTask(taskOf({ ...build, status: "completed", duration_ms: 4000 })));

    // --- turn 3, woken by the build: check it and conclude ---
    wake(2, "bbuild", "toolu_build", 'Background command "Rebuild the test app" completed (exit code 0)');
    msg("w5", [bash("toolu_cat2", "cat /tmp/claude/tasks/bbuild.output", "Read the build output")]);
    result("toolu_cat2", "Finished 2 bundles at: FlightDeck.app, FlightDeck.dmg");
    msg("w6", [
      {
        type: "text",
        text: "The cause is found and the fix is ready.\n\n**Verified:** the 1678 Rust tests pass and the test build launched. Unplug and replug the external display once to confirm.",
      },
    ]);
    turnEnd(9000);
  }

  /**
   * Agent-to-agent messaging demo (`?demo=agentmsg`): a message from another conversation
   * arrives (the received card), then the agent answers through `send_message` — one send
   * delivered, one refused (the failed card). Exercises both cards and their jump chips.
   */
  /**
   * `?demo=tosse` — the TOSSE action cards, in one pass: the LOOKUPS grouped in a run (rose
   * glyph, "Read tasks · 12 tasks"), then a card per write — a task filed, a status moved, a
   * context updated — plus the two states that must never pass for a success: a write the CRM
   * REFUSED, and one still in flight. Mirrors what a real `/pickup` does to the CRM.
   */
  startTosse() {
    this.reset();
    this.emit.state({ ...this.busyState });

    const TASK = {
      id: "6edf5907-048b-4b61-a6fc-b85bc14253c9",
      title: "Style the TOSSE MCP calls in the thread",
      projectId: "ef02be22-fe30-4463-9450-ec3b20746a35",
      type: "Code",
      status: "En cours",
      priority: "Moyenne",
      assignedTo: "Alexandre",
      project: { id: "ef02be22-fe30-4463-9450-ec3b20746a35", name: "Tosse Code" },
    };
    const json = (v: unknown) => [{ type: "text" as const, text: JSON.stringify(v, null, 2) }];
    const tosse = (tool: string) => `mcp__claude_ai_TOSSE__${tool}`;

    this.step(240, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "Picking the task up — let me read the board and the context first.\n\n";
    this.streamText("m1", t1);
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          { type: "tool_use", id: "ts_read1", name: tosse("get_tasks"), input: { project_id: "ef02be22" } },
          { type: "tool_use", id: "ts_read2", name: tosse("get_context_chain"), input: { repository_id: "8c509e62" } },
          { type: "tool_use", id: "ts_read3", name: tosse("list_subtasks"), input: { parent_task_id: TASK.id } },
        ],
      }),
    );
    this.step(420, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "ts_read1",
        // The board as it stood BEFORE the move — including the target task in « À faire ».
        // This sighting is what lets the status card render the arrow: the CRM never sends a
        // previous status back, so the card reads it out of the thread (see priorTaskStatus).
        content: json([
          { id: TASK.id, title: TASK.title, status: "À faire", priority: "Moyenne" },
          ...Array.from({ length: 11 }, (_, i) => ({ id: `t${i}`, title: `Task ${i}`, status: "Backlog" })),
        ]),
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(120, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "ts_read2",
        content: json({ repository: { name: "tosse-code" }, project: { name: "Tosse Code" } }),
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(120, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "ts_read3",
        content: json([]),
        is_error: false,
        parent_tool_use_id: null,
      }),
    );

    this.step(320, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    const t2 = "No blockers. Moving it to **En cours**, filing the follow-up and recording the decision.\n\n";
    this.streamText("m2", t2, 3, 18);
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t2 },
          {
            type: "tool_use",
            id: "ts_status",
            name: tosse("update_task_status"),
            input: { task_id: TASK.id, status: "En cours" },
          },
          {
            type: "tool_use",
            id: "ts_create",
            name: tosse("create_task"),
            input: {
              title: "Write an English README",
              project_id: "ef02be22",
              type: "Rédaction",
              priority: "Basse",
            },
          },
          {
            type: "tool_use",
            id: "ts_ctx",
            name: tosse("update_context"),
            input: { entity_type: "project", entity_id: "ef02be22", context: "…" },
          },
          // Refused by the CRM — must read as a failure, never as a quiet success.
          {
            type: "tool_use",
            id: "ts_fail",
            name: tosse("archive_task"),
            input: { task_id: "00000000-0000-0000-0000-000000000000" },
          },
          // Never answered: the card stays pending while the turn runs.
          {
            type: "tool_use",
            id: "ts_pending",
            name: tosse("update_task"),
            input: { task_id: TASK.id, priority: "Haute", due_date: "2026-10-01" },
          },
        ],
      }),
    );
    this.step(420, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "ts_status",
        content: json(TASK),
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(220, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "ts_create",
        content: json({
          id: "b1d0c0de-1111-2222-3333-444455556666",
          title: "Write an English README",
          type: "Rédaction",
          status: "À faire",
          priority: "Basse",
          assignedTo: "Armand",
          project: { id: "ef02be22", name: "Tosse Code" },
        }),
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(220, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "ts_ctx",
        content: json({ ok: true, entity_type: "project", name: "Tosse Code" }),
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(220, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "ts_fail",
        content: [{ type: "text", text: "Error: no task with id 00000000-0000-0000-0000-000000000000" }],
        is_error: true,
        parent_tool_use_id: null,
      }),
    );
  }

  /**
   * `?demo=flightdeck` — calls to the app's OWN MCP server as step rows: the aircraft mark, a
   * human label naming the target conversation by its live name ("Read "Codex demo""), a count
   * on lookups, the "Flight Deck · N tools" run header, a lone call whose header IS its label,
   * a removed target named from its result, and one call still in flight.
   */
  startFlightdeck() {
    this.reset();
    this.emit.state({ ...this.busyState });
    const json = (v: unknown) => [{ type: "text" as const, text: JSON.stringify(v, null, 2) }];
    const fd = (tool: string) => `mcp__flightdeck__${tool}`;
    const result = (id: string, v: unknown, delay = 160) =>
      this.step(delay, () =>
        this.emit.item({ kind: "tool_result", tool_use_id: id, content: json(v), is_error: false, parent_tool_use_id: null }),
      );

    this.step(240, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "Let me see what the rest of the fleet is up to.\n\n";
    this.streamText("m1", t1);
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          { type: "tool_use", id: "fd_list", name: fd("list_conversations"), input: {} },
          { type: "tool_use", id: "fd_read", name: fd("read_conversation"), input: { conversation_id: "conv-demo-codex", max_turns: 6 } },
          { type: "tool_use", id: "fd_pending", name: fd("get_pending_request"), input: { conversation_id: "conv-demo-codex" } },
          { type: "tool_use", id: "fd_search", name: fd("search_past_conversations"), input: { query: "usage dashboard" } },
        ],
      }),
    );
    result("fd_list", [{ conversation_id: "conv-demo" }, { conversation_id: "conv-demo-codex" }], 380);
    result("fd_read", { conversation_id: "conv-demo-codex", title: "Codex demo", turns: [{}, {}, {}, {}] });
    result("fd_pending", { conversation_id: "conv-demo-codex", requests: [] });
    result("fd_search", { query: "usage dashboard", count: 3, conversations: [{}, {}, {}] });

    this.step(320, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    const t2 = "The Codex one is idle. Bringing it up, raising its effort, and tidying the board.\n\n";
    this.streamText("m2", t2, 3, 18);
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t2 },
          { type: "tool_use", id: "fd_focus", name: fd("focus_conversation"), input: { conversation_id: "conv-demo-codex" } },
          { type: "tool_use", id: "fd_effort", name: fd("set_conversation_effort"), input: { conversation_id: "conv-demo-codex", effort: "high", ultracode: true } },
          { type: "tool_use", id: "fd_remove", name: fd("remove_conversation"), input: { conversation_id: "conv-gone" } },
          { type: "tool_use", id: "fd_rename", name: fd("rename_conversation"), input: { name: "Fleet triage" } },
          { type: "tool_use", id: "fd_file", name: fd("open_file"), input: { path: "src/features/conversation/flightdeckTool.ts", line: 42 } },
        ],
      }),
    );
    result("fd_focus", { conversation_id: "conv-demo-codex", focused: true }, 300);
    result("fd_effort", { conversation_id: "conv-demo-codex", effort: "high", ultracode: true });
    result("fd_remove", { conversation_id: "conv-gone", title: "Old spike", removed: true });
    result("fd_rename", { conversation_id: "conv-demo", title: "Fleet triage" });
    result("fd_file", { conversation_id: "conv-demo", path: "/Users/dev/demo-repo/src/features/conversation/flightdeckTool.ts", line: 42 });

    this.step(320, () =>
      this.emit.item({ kind: "message_started", id: "m3", role: "assistant", parent_tool_use_id: null }),
    );
    const t3 = "Done. Checking its background work, then switching you to the fleet view.\n\n";
    this.streamText("m3", t3, 3, 18);
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m3",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t3 },
          { type: "tool_use", id: "fd_bg", name: fd("list_background_tasks"), input: { conversation_id: "conv-demo-codex" } },
        ],
      }),
    );
    result("fd_bg", { conversation_id: "conv-demo-codex", tasks: [{}, {}] }, 300);
    this.step(200, () =>
      this.emit.item({ kind: "message_started", id: "m4", role: "assistant", parent_tool_use_id: null }),
    );
    this.step(120, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m4",
        parent_tool_use_id: null,
        // Prose first, so the background-tasks call above stays a ONE-step run (its header is
        // its label, target name included). Never answered: the row keeps its spinner and the
        // activity line names it.
        blocks: [
          { type: "text", text: "Two agents still running there.\n\n" },
          { type: "tool_use", id: "fd_view", name: fd("open_view"), input: { view: "flightdeck" } },
        ],
      }),
    );
  }

  /**
   * `?demo=services` — MCP calls to well-known services wearing their logos: a run per
   * message, grouped by product name ("Gmail · 2 tools · Google Calendar · 1 tool"), every
   * mark the registry ships, the server spellings it must read (claude.ai connector, plugin,
   * local `…MCP`), and one unknown server keeping the plug. Ends the turn, so the runs settle
   * collapsed — expand one to see its rows.
   */
  startServices() {
    this.reset();
    this.emit.state({ ...this.busyState });
    const ok = (id: string, delay = 120) =>
      this.step(delay, () =>
        this.emit.item({
          kind: "tool_result",
          tool_use_id: id,
          content: [{ type: "text", text: "ok" }],
          is_error: false,
          parent_tool_use_id: null,
        }),
      );
    const message = (id: string, text: string, calls: [string, string][]) => {
      this.step(240, () =>
        this.emit.item({ kind: "message_started", id, role: "assistant", parent_tool_use_id: null }),
      );
      this.streamText(id, text, 3, 18);
      this.step(160, () =>
        this.emit.item({
          kind: "assistant_message",
          id,
          parent_tool_use_id: null,
          blocks: [
            { type: "text", text },
            ...calls.map(([callId, name]) => ({ type: "tool_use" as const, id: callId, name, input: {} })),
          ],
        }),
      );
      for (const [callId] of calls) ok(callId);
    };
    message("m1", "Checking your inbox and tomorrow's agenda first.\n\n", [
      ["sv_gm1", "mcp__claude_ai_Gmail__search_threads"],
      ["sv_gm2", "mcp__claude_ai_Gmail__get_thread"],
      ["sv_cal", "mcp__claude_ai_Google_Calendar__list_events"],
      ["sv_drv", "mcp__claude_ai_Google_Drive__search_files"],
      ["sv_doc", "mcp__claude_ai_Google_Docs__read_doc"],
      ["sv_sht", "mcp__claude_ai_Google_Sheets__get_values"],
    ]);
    message("m2", "Now the invoices, then a quick check of the staging site.\n\n", [
      ["sv_qto", "mcp__claude_ai_Qonto__list_transactions"],
      ["sv_pw1", "mcp__playwright__browser_navigate"],
      ["sv_pw2", "mcp__playwright__browser_take_screenshot"],
      ["sv_rwy", "mcp__plugin_railway_railway__list_services"],
      ["sv_xcd", "mcp__XcodeBuildMCP__build_sim"],
      ["sv_apl", "mcp__apple-docs__search_apple_docs"],
      ["sv_cld", "mcp__claude_ai_Claude_Docs__read"],
      ["sv_aqa", "mcp__claude_ai_Aqua_Voice__aqua_list_dictations"],
    ]);
    message("m3", "And the rest of the toolbox, plus one server nobody knows.\n\n", [
      ["sv_gh", "mcp__github__create_pull_request"],
      ["sv_ntn", "mcp__claude_ai_Notion__search"],
      ["sv_slk", "mcp__claude_ai_Slack__post_message"],
      ["sv_lin", "mcp__claude_ai_Linear__list_issues"],
      ["sv_fig", "mcp__claude_ai_Figma__get_design_context"],
      ["sv_stp", "mcp__claude_ai_Stripe__list_payments"],
      ["sv_kiw", "mcp__claude_ai_Kiwi_com__search-flight"],
      ["sv_rya", "mcp__claude_ai_Ryanair__search_flights"],
      ["sv_unk", "mcp__acme_internal__do_thing"],
    ]);
    this.step(200, () =>
      this.emit.item({ kind: "message_started", id: "m4", role: "assistant", parent_tool_use_id: null }),
    );
    const t4 = "All set.";
    this.streamText("m4", t4, 3, 18);
    this.step(120, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m4",
        parent_tool_use_id: null,
        blocks: [{ type: "text", text: t4 }],
      }),
    );
    this.step(120, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.012, num_turns: 4, duration_ms: 9400, duration_api_ms: 7100, ttft_ms: 600, usage: demoTurnUsage(4) }),
    );
    this.step(40, () => this.emit.state(idleState()));
  }

  startAgentMessage() {
    this.reset();
    this.emit.state({ ...this.busyState });

    this.step(200, () =>
      this.emit.item({
        kind: "user_message",
        id: "u-agent",
        parent_tool_use_id: null,
        replay: false,
        text: buildAgentMessageEnvelope(
          { conversationId: "conv-demo-codex", title: "Codex demo", repo: "demo-repo", backend: "codex" },
          "msg-demo-in",
          "The API schema changed: `GET /users` now returns `{ items, next }`.\n\nCan you update the client in `src/api/users.ts` and tell me when it's done?",
        ),
      }),
    );
    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "Got it — I'll update the client, then report back to the Codex conversation.\n\n";
    this.streamText("m1", t1);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          {
            type: "tool_use",
            id: "toolu_send_ok",
            name: "mcp__flightdeck__send_message",
            input: {
              conversation_id: "conv-demo-codex",
              text: "Done: `src/api/users.ts` now reads `items` and follows `next` for pagination. Tests pass.",
            },
          },
          {
            type: "tool_use",
            id: "toolu_send_err",
            name: "mcp__flightdeck__send_message",
            input: { conversation_id: "conv-gone", text: "Also pinging the review conversation." },
          },
          {
            type: "tool_use",
            id: "toolu_create",
            name: "mcp__flightdeck__create_conversation",
            input: {
              repo_path: "/Users/dev/demo-repo",
              title: "Review API client",
              first_message: "Review the new pagination in `src/api/users.ts` and flag anything risky.",
            },
          },
        ],
      }),
    );
    this.step(500, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_send_ok",
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { conversation_id: "conv-demo-codex", delivered: true, message_id: "msg-demo-out" },
              null,
              2,
            ),
          },
        ],
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(200, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_send_err",
        content: [{ type: "text", text: "no conversation with id 'conv-gone' (see list_conversations)" }],
        is_error: true,
        parent_tool_use_id: null,
      }),
    );
    this.step(300, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_create",
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { conversation_id: "conv-demo-codex", repo_path: "/Users/dev/demo-repo", backend: "codex", started: true, message_id: "msg-demo-create" },
              null,
              2,
            ),
          },
        ],
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    const t2 = "I've let the Codex conversation know; the review conversation no longer exists.";
    this.streamText("m2", t2, 3, 18);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [{ type: "text", text: t2 }],
      }),
    );
    this.step(200, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.004, num_turns: 2, duration_ms: 3100, duration_api_ms: 2400, ttft_ms: 500, usage: demoTurnUsage(2) }),
    );
    this.step(40, () => this.emit.state(idleState()));
  }

  /**
   * Typed-artifact demo (`?demo=design`): a Claude Design canvas, as the real CLI publishes one —
   * a quickstart, the typed CREATE (`type_url`, no file) and the FILL (`url` + a DATA
   * `file_path` + `files`). Opening it must show the hosted page (the mock host only replays
   * page loads), never the local `canvas.json`.
   */
  startTypedArtifact() {
    this.reset();
    this.emit.state({ ...this.busyState });
    const own = "https://claude.ai/artifact/EB7RRtdoZg1CDk4L3R1Nqg";
    const type = "https://claude.ai/artifact/QKN21svewxgyPb6SYRqWnd";
    const canvas = "/private/tmp/claude-501/demo/scratchpad/sidebar-canvas/project/canvas.json";
    this.step(200, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "I'll lay the three layouts out on a Design canvas.\n\n";
    this.streamText("m1", t1);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          { type: "tool_use", id: "toolu_qs", name: "Artifact", input: { action: "quickstart", intent: "design" } },
          {
            type: "tool_use",
            id: "toolu_create",
            name: "Artifact",
            input: { action: "publish", type_url: type, title: "Flight Deck — sidebar conversation", auto_open: "after_first_write" },
          },
        ],
      }),
    );
    this.step(300, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_qs",
        content: [
          {
            type: "text",
            text: `Quickstart for a design.\n\nThe Artifact type to start from:\n- Design [core] — Design canvas for websites, screens and UI mockups: live artboards laid out on a canvas. — type_url: ${type}`,
          },
        ],
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(300, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_create",
        content: [
          {
            type: "text",
            text: `Created a new Artifact at ${own} (version 1789733111-c4c6) from the Artifact type ${type} (release 1789673869-b48e). The type's files (fixed on it, its page included): "SKILL.md", "artifact-type/app.js", "index.html".`,
          },
        ],
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [
          {
            type: "tool_use",
            id: "toolu_fill",
            name: "Artifact",
            input: {
              action: "publish",
              url: own,
              root: "/private/tmp/claude-501/demo/scratchpad/sidebar-canvas",
              file_path: canvas,
              files: { "project/Main.dc.html": "project/Main.dc.html", "project/A-Onglets.dc.html": "project/A-Onglets.dc.html" },
            },
          },
        ],
      }),
    );
    this.step(400, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_fill",
        content: [
          {
            type: "text",
            text: `Updated the Artifact at ${own} (Version 2) with ${canvas} (and any \`files\` listed). Its page comes from the Artifact type ${type} (release 1789673869-b48e) and can't be changed here.`,
          },
        ],
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m3", role: "assistant", parent_tool_use_id: null }),
    );
    const t3 = "The canvas is up — three layouts side by side, plus the closed-panel variants below.";
    this.streamText("m3", t3, 3, 18);
    this.step(150, () =>
      this.emit.item({ kind: "assistant_message", id: "m3", parent_tool_use_id: null, blocks: [{ type: "text", text: t3 }] }),
    );
    this.step(200, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.004, num_turns: 3, duration_ms: 3100, duration_api_ms: 2400, ttft_ms: 500, usage: demoTurnUsage(3) }),
    );
    this.step(40, () => this.emit.state(idleState()));
  }

  /**
   * Page-artifact demo (`?demo=artifacts`): TWO different artifacts in one conversation, one of
   * them republished twice — the case the side panel's list and its version history exist for.
   *
   * Acks are the CURRENT wire, verbatim: the 2.1.272+ URL shape, the `(Version N)` suffix, the
   * `Icon: "…"` line — and inputs carrying `icon` (a WORD) with NO `favicon`, which is what the
   * binary sends since 2026-09-15. The last publish still uses the legacy `favicon` emoji, so
   * one run shows both halves of the wire resolving to a face side by side. The fourth goes
   * through the `claude-artifacts` MCP server, which replaces the built-in tool (2.1.351+).
   */
  startPageArtifacts() {
    this.reset();
    this.emit.state({ ...this.busyState });
    const dir = "/private/tmp/claude-501/demo/scratchpad";
    const reportUrl = "https://claude.ai/artifact/8cvJy8RumYUbh22HJSWarK";
    const deckUrl = "https://claude.ai/artifact/VscjxCuqtLtw9eKDgNwrPu";
    const publish = (id: string, path: string, input: Record<string, unknown>) =>
      ({ type: "tool_use", id, name: "Artifact", input: { file_path: `${dir}/${path}`, ...input } }) as const;
    const ack = (id: string, path: string, url: string, n: number, icon?: string) =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: id,
        content: [
          {
            type: "text",
            text:
              `Published ${dir}/${path} at ${url} (Version ${n})` +
              (icon ? ` Icon: "${icon}".` : "") +
              "\n\nLive subscription: none — this is a print (-p), cloud, subagent, or teammate session.",
          },
        ],
        is_error: false,
        parent_tool_use_id: null,
      });

    this.step(200, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "I've published the audit report and the launch deck.\n\n";
    this.streamText("m1", t1);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          publish("toolu_r1", "audit-report.html", { icon: "report", description: "Q3 accessibility audit" }),
          publish("toolu_d1", "launch-deck.html", { icon: "plane", description: "Launch readiness" }),
        ],
      }),
    );
    this.step(320, () => ack("toolu_r1", "audit-report.html", reportUrl, 1, "report"));
    this.step(260, () => ack("toolu_d1", "launch-deck.html", deckUrl, 1, "plane"));

    this.step(300, () =>
      this.emit.item({ kind: "message_started", id: "m2", role: "assistant", parent_tool_use_id: null }),
    );
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m2",
        parent_tool_use_id: null,
        blocks: [publish("toolu_r2", "audit-report.html", { icon: "report", label: "contrast pass" })],
      }),
    );
    this.step(320, () => ack("toolu_r2", "audit-report.html", reportUrl, 2));

    this.step(300, () =>
      this.emit.item({ kind: "message_started", id: "m3", role: "assistant", parent_tool_use_id: null }),
    );
    const t3 = "Third pass on the report — the tables now read at 320px.";
    this.streamText("m3", t3, 3, 18);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m3",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t3 },
          // The LEGACY field, on purpose: a conversation can hold both wires at once.
          publish("toolu_r3", "audit-report.html", { favicon: "📑", label: "responsive tables" }),
          {
            type: "tool_use",
            id: "toolu_s1",
            name: "mcp__claude-artifacts__publish_files",
            input: { files: [{ as: "index.html", path: `${dir}/brief/index.html` }], title: "Morning brief", icon: "sun", label: "17 December" },
          },
        ],
      }),
    );
    this.step(320, () => ack("toolu_r3", "audit-report.html", reportUrl, 3));
    // The server's answer: a JSON block, then its note to Claude.
    this.step(260, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_s1",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              contract: "0.0.0", icon: "Sun", own_file_count: 1, read: "owner", seq: 1,
              slug: "0551063e-3a57-4762-83fc-ab3a5e9f557b", title: "Morning brief",
              url: "https://claude.ai/artifact/1f5UryEwDfGqwc1Px6uYX4", version: "1797506836-cb3d",
            }),
          },
          { type: "text", text: "When you tell the user, say you created or updated the artifact." },
        ],
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    // A warning of the CLI's own, as it reads on a resume under another account.
    this.step(120, () =>
      this.emit.item({
        kind: "notice",
        subtype: "cli_notice",
        detail: {
          level: "warning",
          message:
            "Claude can't use thinking from another organization\nClaude's earlier thinking was written while you were signed in to another organization, so Claude can't use it now.",
        },
      }),
    );
    this.step(200, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.006, num_turns: 3, duration_ms: 4200, duration_api_ms: 3300, ttft_ms: 460, usage: demoTurnUsage(3) }),
    );
    this.step(40, () => this.emit.state(idleState()));
  }

  /**
   * Background-monitor demo (`?demo=monitor`): the agent launches the `Monitor` tool —
   * a live watch whose every stdout line is an event (read from disk, NOT the wire). One
   * watch KEEPS streaming (persistent → Stop button + live event tail) and a second one
   * ENDS a few seconds later ("stream ended"). Exercises the pinned <MonitorBar>, its
   * <TaskOutputPopover> event tail, and stop_task end to end.
   */
  startMonitor() {
    this.reset();
    this.bgTasks.clear();
    this.emit.state({ ...this.busyState });

    this.step(220, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "I'm setting up two watches in the background — you can keep talking to me in the meantime.\n\n";
    this.streamText("m1", t1);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          { type: "tool_use", id: "toolu_mon", name: "Monitor", input: { command: "tail -F /var/log/app.log", description: "watch application logs", persistent: true, timeout_ms: 0 } },
        ],
      }),
    );
    this.step(120, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_mon",
        content:
          "Monitor started (task tk_mon, persistent). You will be notified on each event. Keep working…",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(60, () =>
      this.emitTask(taskOf({ task_id: "tk_mon", kind: "monitor", tool_use_id: "toolu_mon", label: "watch application logs", status: "running", output_file: "tasks/tk_mon.output" })),
    );

    // --- second watch: a build monitor that ENDS a few seconds later (stream ended) ---
    this.step(240, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1b",
        parent_tool_use_id: null,
        blocks: [
          { type: "tool_use", id: "toolu_mon2", name: "Monitor", input: { command: "pnpm build --watch", description: "watch the build", persistent: false, timeout_ms: 8000 } },
        ],
      }),
    );
    this.step(60, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_mon2",
        content: "Monitor started (task tk_mon2, timeout 8000ms). You will be notified on each event. Keep working…",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(60, () =>
      this.emitTask(taskOf({ task_id: "tk_mon2", kind: "monitor", tool_use_id: "toolu_mon2", label: "watch the build", status: "running", output_file: "tasks/tk_mon2.output" })),
    );

    this.step(220, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.009, num_turns: 1, duration_ms: 5200, duration_api_ms: 3800, ttft_ms: 600, usage: demoTurnUsage(1) }),
    );
    // Idle main loop, but the watches keep running → conversation "backgrounding".
    this.step(40, () => this.emit.state(idleState()));
    // …the build watch ends a few seconds later: its row drops out of the bar.
    this.step(6000, () =>
      this.emitTask(
        taskOf({
          task_id: "tk_mon2",
          kind: "monitor",
          tool_use_id: "toolu_mon2",
          label: "watch the build",
          status: "completed",
          duration_ms: 6400,
          summary: 'Monitor "watch the build" stream ended',
          output_file: "tasks/tk_mon2.output",
        }),
      ),
    );
  }

  /**
   * Dynamic-workflow demo (`?demo=workflow`): the agent launches the `Workflow` tool — a
   * fleet of sub-agents orchestrated across phases. A Workflow is ALWAYS a background task
   * (it returns immediately with a run id), so it lives in the pinned <WorkflowBar>, NOT
   * inline in the thread. The run keeps going past the turn → its row stays in the bar with
   * live phase progress; clicking it opens the <WorkflowDetail> 3-panel view (its manifest
   * comes from the mocked `load_workflow_run`). Exercises the bar, the modal and stop_task.
   */
  startWorkflow() {
    this.reset();
    this.bgTasks.clear();
    demoWorkflowDone = false; // run starts → manifest absent → modal shows the LIVE overview
    const wfT0 = Date.now(); // the run's start, on the stream snapshot's own clock
    this.emit.state({ ...this.busyState });

    this.step(220, () =>
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null }),
    );
    const t1 = "I'm launching a multi-agent review of the diff via a workflow — you can keep talking to me in the meantime.\n\n";
    this.streamText("m1", t1);
    this.step(150, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [
          { type: "text", text: t1 },
          { type: "tool_use", id: "toolu_wf", name: "Workflow", input: { description: "review-changes", script: "export const meta = { name: 'review-changes' }" } },
        ],
      }),
    );
    this.step(120, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_wf",
        content:
          "Workflow launched in background. Task ID: tk_wf\nSummary: Review the changed files across dimensions, verify each finding\nTranscript dir: /Users/dev/.claude/projects/x/subagents/workflows/wf_demo123\nRun ID: wf_demo123",
        is_error: false,
        parent_tool_use_id: null,
      }),
    );
    this.step(60, () => {
      this.emitTask(taskOf({ task_id: "tk_wf", kind: "workflow", tool_use_id: "toolu_wf", label: "review-changes", status: "running", progress: "Research: r-correctness" }));
      // The stream snapshot: r-perf is queued behind the run's concurrency gate (no id yet).
      this.emit.workflowProgress?.(
        demoWorkflowProgress(wfT0, [
          ["r-correctness", "Research", "start", "a1demo"],
          ["r-perf", "Research", "start"],
        ]),
      );
    });
    // Live phase progress ticks (coarse "<phase>: <label>" from the wire).
    this.step(2600, () => {
      this.emitTask(taskOf({ task_id: "tk_wf", kind: "workflow", tool_use_id: "toolu_wf", label: "review-changes", status: "running", progress: "Research: r-perf" }));
      this.emit.workflowProgress?.(
        demoWorkflowProgress(wfT0, [
          ["r-correctness", "Research", "done", "a1demo"],
          ["r-perf", "Research", "start", "a2demo"],
        ]),
      );
    });

    this.step(220, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.052, num_turns: 1, duration_ms: 6200, duration_api_ms: 4500, ttft_ms: 650, usage: demoTurnUsage(1) }),
    );
    // Idle main loop, but the workflow keeps running → conversation "backgrounding".
    this.step(40, () => this.emit.state(idleState()));
    // …later the workflow FINISHES: the manifest "lands" (mock flag flips → the modal upgrades
    // its live overview to the rich report) and the row drops out of the bar. (A long window so
    // the live overview is easy to inspect in dev.)
    this.step(20000, () => {
      demoWorkflowDone = true;
      this.emit.workflowProgress?.(
        demoWorkflowProgress(
          wfT0,
          [
            ["r-correctness", "Research", "done", "a1demo"],
            ["r-perf", "Research", "done", "a2demo"],
            ["v-finding-1", "Verify", "done", "a3demo"],
            ["v-finding-2", "Verify", "done", "a4demo"],
          ],
          true,
        ),
      );
      this.emitTask(
        taskOf({
          task_id: "tk_wf",
          kind: "workflow",
          tool_use_id: "toolu_wf",
          label: "review-changes",
          status: "completed",
          duration_ms: 18420,
          summary: 'Workflow "review-changes" completed',
        }),
      );
    });
  }

  /**
   * `?demo=remotelink` — a remote conversation on a link that keeps dropping (a train), walked
   * through every state `run_actor` reports (`session.rs`), so each surface can be checked: the
   * thread's live line, the Flight Deck card, the sidebar row's mark, the side panel's Machine and
   * Stream rows, the title-bar stream control. Mirrors the actor's own sequencing: `link` is set
   * at each step of the outage — DIALING (`retry_at_ms: null`, a spinner) or WAITING until
   * `retry_at_ms` (a still clock and a countdown; `slowed` once the outage is long) — and cleared
   * the instant `FdAttach` would land, with the tagged `remote_link` lifecycle notices the store
   * folds into one line per run (`store/linkNotices.ts`).
   *
   * 1. First dial fails, waits, connects: one line, "Connected … after N s of failed attempts".
   * 2. Mid-turn, the link drops three times (the third one long enough to slow the retries
   *    down to minutes): ONE line, "dropped 3 times …, and came back each time" — inside the
   *    response's work fold under clean output, never cutting it in two.
   * 3. Idle after the turn, one more drop: a new line, at its place after the result.
   */
  startRemoteLink() {
    this.reset();
    const t0 = Date.now();
    const link = (
      kind: "connecting" | "reconnecting",
      attempt: number,
      sinceMs: number,
      waitMs: number | null,
      slowed = false,
    ): SessionStatePayload["link"] => ({
      kind,
      attempt,
      since_ms: sinceMs,
      retry_at_ms: waitMs === null ? null : Date.now() + waitMs,
      slowed,
    });
    const notice = (detail: Record<string, JsonValue>) =>
      this.emit.item({ kind: "notice", subtype: "remote_link", detail: { ...detail, at_ms: Date.now() } });
    const lost = (attachedBefore: boolean) =>
      notice({
        message: "Connection to the server lost — reconnecting…",
        link: "lost",
        attached_before: attachedBefore,
        hint: null,
      });
    const restored = () => notice({ message: "Reconnected to the server.", link: "restored" });
    const busy = { ...baseState, busy: true, activity: "thinking" };
    let since = t0;

    // 1. The first dial, failing once before it attaches.
    this.emit.state({ ...busy, link: link("connecting", 0, t0, null) });
    this.step(1500, () => {
      lost(false);
      this.emit.state({ ...busy, link: link("connecting", 1, t0, 4000) });
    });
    this.step(4000, () => this.emit.state({ ...busy, link: link("connecting", 1, t0, null) }));
    this.step(1500, () => {
      restored();
      this.emit.state({ ...busy, link: null });
      this.emit.item({ kind: "message_started", id: "m1", role: "assistant", parent_tool_use_id: null });
      this.emit.item({ kind: "text_delta", message_id: "m1", text: "Connected — starting on the task.\n\n" });
    });

    // 2. Mid-turn: three drops in a row, the last one long.
    this.step(2500, () => {
      since = Date.now();
      lost(true);
      this.emit.state({ ...busy, link: link("reconnecting", 1, since, 3000) });
    });
    this.step(3000, () => this.emit.state({ ...busy, link: link("reconnecting", 1, since, null) }));
    this.step(1200, () => this.emit.state({ ...busy, link: link("reconnecting", 2, since, 4000) }));
    this.step(4000, () => this.emit.state({ ...busy, link: link("reconnecting", 2, since, null) }));
    this.step(1000, () => {
      restored();
      this.emit.state({ ...busy, link: null });
    });
    this.step(1500, () => {
      since = Date.now();
      lost(true);
      this.emit.state({ ...busy, link: link("reconnecting", 1, since, 2000) });
    });
    this.step(2000, () => this.emit.state({ ...busy, link: link("reconnecting", 1, since, null) }));
    this.step(700, () => {
      restored();
      this.emit.state({ ...busy, link: null });
    });
    this.step(1500, () => {
      since = Date.now() - 4 * 60_000;
      lost(true);
      // Long already: the retries are spaced out to save the battery.
      this.emit.state({ ...busy, link: link("reconnecting", 11, since, 4 * 60_000, true) });
    });
    this.step(7000, () => this.emit.state({ ...busy, link: link("reconnecting", 11, since, null, true) }));
    this.step(1500, () => {
      restored();
      this.emit.state({ ...busy, link: null });
      const text = "Back on the link — the work carried on server-side meanwhile.\n";
      this.emit.item({ kind: "text_delta", message_id: "m1", text });
      this.emit.item({
        kind: "assistant_message",
        id: "m1",
        parent_tool_use_id: null,
        blocks: [{ type: "text", text: "Connected — starting on the task.\n\n" + text }],
      });
      this.emit.item({
        kind: "turn_result",
        subtype: "success",
        is_error: false,
        result: null,
        api_error_status: null,
        total_cost_usd: 0.01,
        num_turns: 1,
        duration_ms: 1200,
        duration_api_ms: 900,
        ttft_ms: 200,
        usage: demoTurnUsage(1),
      });
      this.emit.state(idleState());
    });

    // 3. Idle: one more drop, a new line after the result.
    this.step(2500, () => {
      since = Date.now();
      lost(true);
      this.emit.state({ ...idleState(), link: link("reconnecting", 1, since, 5000) });
    });
    this.step(5000, () => this.emit.state({ ...idleState(), link: link("reconnecting", 1, since, null) }));
    this.step(1500, () => {
      restored();
      this.emit.state(idleState());
    });
  }

  /**
   * `?demo=remotelinkblocked` / `?demo=remotelinkblockedhost` (CRM `c9bf1482`, review
   * finding): the real incident this whole feature exists to fix — a HARD ssh-level
   * precondition failure (key refused, or the server's host identity changed) drives
   * the link straight to the TERMINAL `remote_link_blocked` thread notice instead of
   * retrying forever, mirroring `run_actor`'s own two terminal branches
   * (`ssh_link::SshLinkIssue::KeyRefused`/`HostKeyChanged` in `session.rs`): `busy`
   * clears and the state ends (`ended: true`, `link: null`), same as the real actor's
   * `flag_undelivered_if_busy` + `set_ended`. Unlike `startRemoteLink` above (the
   * happy-path recovery), this never attaches — so it is the one demo path that
   * exercises the thread notice's heading ("Can't reach this server",
   * `NOTICE_ERROR_HEADINGS`) and message text live, in a real conversation, the way
   * the incident actually looked (busy spinner → terminal notice), not just in
   * component-level unit tests.
   */
  startRemoteLinkBlocked(reason: "ssh_key_refused" | "ssh_host_key_changed") {
    this.reset();
    this.emit.state({
      ...baseState,
      busy: true,
      link: { kind: "connecting", attempt: 0, since_ms: Date.now(), retry_at_ms: null, slowed: false },
    });
    this.step(1200, () => {
      const message =
        reason === "ssh_key_refused"
          ? "This Mac's saved key was refused by this server. Reconnect this Mac in Settings → Control → Remote, then reopen this conversation."
          : "This server's identity has changed since this Mac last connected to it. Review it in Settings → Control → Remote before reconnecting.";
      this.emit.item({
        kind: "notice",
        subtype: "remote_link_blocked",
        detail: { message, reason, machine_id: "mock-machine-1", detail: null },
      });
      // The real actor's end: `link_failed`, with the notice's own sentence on the state.
      this.emit.state({
        ...baseState,
        busy: false,
        link: null,
        ended: true,
        end_reason: "link_failed",
        end_detail: message,
      });
    });
  }

  /**
   * Background-MCP-call demo (`?demo=mcptask`): an MCP tool call outlives the CLI's
   * backgrounding threshold and moves to the background (`task_type:"mcp_task"`, captured
   * live on 2.1.332 — fixture `capture_mcp_task_live.jsonl`). One call keeps running with the
   * server's progress ticking (Stop button), a second one finishes a few seconds later.
   * Exercises the pinned <McpBar> and stop_task end to end.
   */
  startMcpTask() {
    this.reset();
    this.bgTasks.clear();
    this.emit.state({ ...this.busyState });
    const call = (id: string, tool: string, input: { [key: string]: JsonValue }) =>
      this.emit.item({
        kind: "assistant_message",
        id: `m_${id}`,
        parent_tool_use_id: null,
        blocks: [{ type: "tool_use", id, name: tool, input }],
      });
    const moved = (id: string, name: string, task: string) =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: id,
        content: `MCP tool "${name}" is still running after 120s. It was moved to the background as task ${task} and keeps running; you'll receive a notification with the result when it completes. You can keep working in the meantime. To stop it, use TaskStop with task_id "${task}". Note: it does not survive exiting this session.`,
        is_error: false,
        parent_tool_use_id: null,
      });

    this.step(200, () => call("toolu_mcp_export", "mcp__docs__export_report", { format: "pdf" }));
    this.step(120, () => moved("toolu_mcp_export", "docs/export_report", "tk_mcp1"));
    this.step(40, () =>
      this.emitTask(taskOf({ task_id: "tk_mcp1", kind: "mcp", tool_use_id: "toolu_mcp_export", label: "docs/export_report", status: "running" })),
    );
    this.step(160, () => call("toolu_mcp_ci", "mcp__ci__run_pipeline", { branch: "dev" }));
    this.step(120, () => moved("toolu_mcp_ci", "ci/run_pipeline", "tk_mcp2"));
    this.step(40, () =>
      this.emitTask(taskOf({ task_id: "tk_mcp2", kind: "mcp", tool_use_id: "toolu_mcp_ci", label: "ci/run_pipeline", status: "running", progress: "12% · checkout" })),
    );
    this.step(220, () =>
      this.emit.item({ kind: "turn_result", subtype: "success", is_error: false, result: null, api_error_status: null, total_cost_usd: 0.004, num_turns: 1, duration_ms: 2400, duration_api_ms: 1800, ttft_ms: 500, usage: demoTurnUsage(1) }),
    );
    this.step(40, () => this.emit.state(idleState()));
    // The server's own progress line ticks on the first call; the second one finishes.
    const steps = ["8% · rendering page 3/40", "27% · rendering page 11/40", "53% · rendering page 21/40", "71% · rendering page 28/40"];
    steps.forEach((progress, i) =>
      this.step(900, () => {
        const t = this.bgTasks.get("tk_mcp1");
        if (t?.status === "running") this.emitTask({ ...t, progress });
        if (i === 2) {
          const ci = this.bgTasks.get("tk_mcp2");
          if (ci?.status === "running") this.emitTask({ ...ci, status: "completed", summary: "ci/run_pipeline", duration_ms: 3100 });
        }
      }),
    );
  }

  /** Mock the `stop_task` command: re-emit a known background task as stopped, exactly
   *  as the core would after the CLI kills it (the bar reflects it). Kind-aware summary
   *  so a watch reads "Monitor … stopped" and a command "Background command … stopped". */
  stopTask(taskId: string) {
    const t = this.bgTasks.get(taskId);
    if (!t) return;
    const fallback =
      t.kind === "monitor"
        ? `Monitor "${t.label}" stopped`
        : t.kind === "mcp"
          ? `MCP call "${t.label}" stopped`
          : `Background command "${t.label}" stopped`;
    const stopped: BackgroundTask = {
      ...t,
      status: "stopped",
      summary: t.summary ?? fallback,
      duration_ms: t.duration_ms ?? 4200,
    };
    this.emitTask(stopped);
  }

  /** Resume the turn after the user answers the pending prompt. */
  resolvePermission(requestId: string, decision: PermissionDecision) {
    if (!this.awaiting || requestId !== this.pendingId) return;
    this.awaiting = false;
    this.reset();
    const allowed = decision.behavior === "allow";

    if (this.mode === "elicitation") {
      this.emit.state({ ...baseState, busy: true, activity: null });
      const filled =
        decision.behavior === "allow" && decision.updated_input && typeof decision.updated_input === "object"
          ? JSON.stringify(decision.updated_input)
          : null;
      this.step(220, () =>
        this.emit.item({
          kind: "tool_result",
          tool_use_id: "toolu_mcp",
          content: !allowed
            ? "The user declined the request."
            : filled
              ? `Deployed with ${filled}`
              : "Signed in — pull request #128 opened.",
          is_error: !allowed,
          parent_tool_use_id: null,
        }),
      );
      const txt = allowed ? "Done — the server got what it needed." : "Okay, I'll stop here since you declined.";
      this.step(240, () =>
        this.emit.item({ kind: "message_started", id: "me", role: "assistant", parent_tool_use_id: null }),
      );
      this.streamText("me", txt, 3, 22);
      this.step(160, () =>
        this.emit.item({
          kind: "assistant_message",
          id: "me",
          parent_tool_use_id: null,
          blocks: [{ type: "text", text: txt }],
        }),
      );
      this.step(200, () =>
        this.emit.item({
          kind: "turn_result",
          subtype: "success",
          is_error: false,
          result: null,
          api_error_status: null,
          total_cost_usd: 0.004,
          num_turns: 2,
          duration_ms: 3800,
          duration_api_ms: 2900,
          ttft_ms: 500,
          usage: demoTurnUsage(1),
        }),
      );
      this.step(40, () => this.emit.state(idleState()));
      return;
    }

    if (this.mode === "question") {
      this.emit.state({ ...baseState, busy: true, activity: null });

      // Realistic AskUserQuestion tool card, mirroring the CLI: the recorded
      // tool_use carries ONLY the questions (no answers), and the answers come
      // back in the tool_result string — exercising the parser end-to-end.
      if (decision.behavior === "allow" && decision.updated_input) {
        const upd = decision.updated_input;
        const answers =
          upd && typeof upd === "object" && !Array.isArray(upd)
            ? ((upd as Record<string, unknown>).answers as Record<string, string> | undefined)
            : undefined;
        const pairs = Object.entries(answers ?? {})
          .map(([q, a]) => `"${q}"="${a}"`)
          .join(", ");
        const resultText = pairs
          ? `Your questions have been answered: ${pairs}. You can now continue with these answers in mind.`
          : "The user skipped the questionnaire without answering.";
        this.step(120, () =>
          this.emit.item({
            kind: "assistant_message",
            id: "mq0",
            parent_tool_use_id: null,
            blocks: [{ type: "tool_use", id: "toolu_ask", name: "AskUserQuestion", input: QUESTION.input }],
          }),
        );
        this.step(180, () =>
          this.emit.item({
            kind: "tool_result",
            tool_use_id: "toolu_ask",
            content: resultText,
            is_error: false,
            parent_tool_use_id: null,
          }),
        );
      }

      const txt = allowed
        ? "Perfect, noted — I'll go with this approach and start the implementation."
        : "Okay, I won't proceed for now. Let me know when you want to revisit this.";
      this.step(260, () =>
        this.emit.item({ kind: "message_started", id: "mq", role: "assistant", parent_tool_use_id: null }),
      );
      this.streamText("mq", txt, 3, 22);
      this.step(160, () =>
        this.emit.item({
          kind: "assistant_message",
          id: "mq",
          parent_tool_use_id: null,
          blocks: [{ type: "text", text: txt }],
        }),
      );
      this.step(220, () =>
        this.emit.item({
          kind: "turn_result",
          subtype: "success",
          is_error: false,
          result: null,
          api_error_status: null,
          total_cost_usd: 0.0061,
          num_turns: 1,
          duration_ms: 4200,
          duration_api_ms: 3100,
          ttft_ms: 550,
          usage: demoTurnUsage(1),
        }),
      );
      this.step(40, () => this.emit.state(idleState()));
      return;
    }

    this.emit.state({ ...baseState, busy: true, activity: allowed ? "editing" : null });
    this.step(220, () =>
      this.emit.item({
        kind: "tool_result",
        tool_use_id: "toolu_edit",
        content: allowed
          ? "The file src/App.tsx has been updated successfully."
          : "Permission denied by user.",
        is_error: !allowed,
        parent_tool_use_id: null,
      }),
    );

    const finalText = allowed ? M3_ALLOW : M3_DENY;
    this.step(260, () =>
      this.emit.item({ kind: "message_started", id: "m3", role: "assistant", parent_tool_use_id: null }),
    );
    this.streamText("m3", finalText, 3, 22);
    this.step(160, () =>
      this.emit.item({
        kind: "assistant_message",
        id: "m3",
        parent_tool_use_id: null,
        blocks: [{ type: "text", text: finalText }],
      }),
    );
    this.step(220, () =>
      this.emit.item({
        kind: "turn_result",
        subtype: allowed ? "success" : "success",
        is_error: false,
        result: null,
        api_error_status: null,
        total_cost_usd: 0.0142,
        num_turns: 3,
        duration_ms: 9300,
        duration_api_ms: 6800,
        ttft_ms: 800,
        usage: demoTurnUsage(1),
      }),
    );
    this.step(40, () => this.emit.state(idleState()));
  }

  /** Interrupt the current turn: stop streaming, finalize, go idle. */
  interrupt() {
    this.reset();
    this.awaiting = false;
    this.emit.item({
      kind: "turn_result",
      subtype: "interrupted",
      is_error: false,
      result: null,
      api_error_status: null,
      total_cost_usd: null,
      num_turns: null,
      duration_ms: null,
      duration_api_ms: null,
      ttft_ms: null,
      usage: null,
    });
    this.emit.state(idleState());
  }

  /** Clear all pending timers (used on pause, resume, interrupt, teardown). */
  reset() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.clock = 0;
  }
}

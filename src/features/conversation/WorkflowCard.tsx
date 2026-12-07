// The PERSISTENT inline card for a `Workflow` tool call, rendered in the conversation thread
// where the agent launched it (its own segment — never grouped, never hidden). Unlike the
// transient <WorkflowBar> (running-only), this card stays in the thread after the run ends,
// so the rich post-run report is always reachable — and, since the Workflow tool_use is in the
// persisted transcript and the manifest is on disk, it survives a resume too.
//
// Clicking it opens the full <WorkflowDetail> (live overview while running → rich 3-panel
// report once finished). The run id is parsed from the Workflow tool_result ack; the live
// status/phase from the background task; the per-phase agent activity from the accumulated wire.

import { useState } from "react";
import type { BackgroundTaskStatus, JsonValue } from "../../ipc/client";
import { field } from "../../agent/ask";
import { runIdFromResult, taskIdFromResult, taskStatusDot } from "../../agent/subagentMeta";
import { currentStepLabel } from "./workflowTree";
import { useBackgroundWorkflowTasks, useTaskByToolUse } from "../../store/backgroundTasksStore";
import { useConversationStore, useToolResult } from "../../store/conversationStore";
import { useConversationsStore } from "../../store/conversationsStore";
import { useWorkflowLive } from "../../store/workflowLive";
import { journalTally, useWorkflowJournal, type WfJournalView } from "../../store/workflowJournal";
import { Dot, Ico } from "../../ui/kit";
import { StaticOrb } from "../../ui/orbs/ActivityOrb";
import { useIsCodex } from "./ConvMark";
import { DossierCard, type DossierState } from "./DossierCard";
import { WorkflowDetail } from "./WorkflowDetail";
import { useLayout } from "./stepTimingViews";

/** What a card says in place of its tally once a resume (a later Workflow call on the same run
 *  id) runs elsewhere: the shared journal then describes THAT execution, not this card's. */
export const SUPERSEDED_TALLY = "resumed by another execution";

/** The one-line tally of a workflow card — Classic's header and the dossier's line alike, so the
 *  two layouts never word one run two ways. */
export function workflowTally(journal: WfJournalView, running: boolean, superseded: boolean): string | null {
  return superseded ? SUPERSEDED_TALLY : journalTally(journal, running);
}

/** One agent of the dossier's grid (spawn order), or a slot still waiting in the queue. `stale`
 *  = an agent the journal last saw unfinished, when that is no longer known to mean "working". */
export interface WorkflowSquare {
  key: string;
  state: "done" | "run" | "err" | "queued" | "stale";
  title: string;
  phase: string | null;
}

/** What the dossier card (Soft / Instrument) shows of a run, decided in one pure place. */
export interface WorkflowDossierView {
  /** The eyebrow's state. A run that settled with failed agents reads as failed, whatever the
   *  task's own status says (a workflow usually ends `completed` around its failures). */
  state: DossierState;
  /** The agent grid — only while the run goes on; empty = no grid. */
  squares: WorkflowSquare[];
  /** The grid is the last snapshot of a journal that can no longer be read: drawn dimmed. */
  stale: boolean;
  /** The line under the band: the tally, shown whenever it carries something the band cannot
   *  say — a failure, agents that left no result, an unreadable journal, a resume that took the
   *  run over — toned by how bad that is (`null` = plain). `null` = no line: a clean run stays
   *  just its band. */
  note: { text: string; tone: "err" | "warn" | null } | null;
}

/**
 * The dossier's view of a run. Unlike Classic, whose header always carries the tally, the
 * dossier stays quiet about a run that went well — so it must NEVER be quiet about one that did
 * not: a settled run with failed or result-less agents, a journal that became unreadable, or a
 * superseded run keeps its tally on screen, error- or warning-toned. And a journal that can no
 * longer be read is never drawn as live: its unfinished agents are `stale`, not running, and
 * "progress unavailable" is said in the open, not left in a tooltip.
 */
export function workflowDossierView({
  journal,
  running,
  status,
  superseded,
}: {
  journal: WfJournalView;
  /** The TASK is running (its own status, not the journal's). */
  running: boolean;
  /** The task's status; `null` when no task is in memory (after a restart). */
  status: BackgroundTaskStatus | null;
  superseded: boolean;
}): WorkflowDossierView {
  const tally = workflowTally(journal, running, superseded);
  // The numbers of an unreadable journal are the last known ones: never shown as live.
  const stale = !!journal.error;

  // One square per agent, in spawn order, a small gap between phases (drawn by the caller):
  // done, running, failed, or waiting in the queue — the run's progress at a glance.
  const squares: WorkflowSquare[] = [];
  if (running) {
    for (const a of journal.agents)
      squares.push({
        key: a.key,
        state: a.failed ? "err" : a.done ? "done" : stale ? "stale" : "run",
        title: [a.label, a.phase].filter(Boolean).join(" · ") || "Agent",
        phase: a.phase,
      });
    const lastPhase = squares.length ? squares[squares.length - 1].phase : null;
    // Queued slots come from a live stream snapshot; a frozen readout has no live queue.
    for (let q = 0; q < (stale ? 0 : journal.queued); q++)
      squares.push({ key: `queued-${q}`, state: "queued", title: "Queued", phase: lastPhase });
  }

  const base: DossierState = running
    ? "run"
    : status === "failed"
      ? "err"
      : status === "stopped"
        ? "stop"
        : status
          ? "done"
          : "off";
  // Settled with failed agents: never a green "Done". (Not when superseded — the journal then
  // counts another execution's agents — nor from an unreadable journal's stale numbers.)
  const agentsFailed = !running && !superseded && !stale && journal.failed > 0;
  const state: DossierState = agentsFailed && (base === "done" || base === "off") ? "err" : base;

  // Agents a settled run never closed: the CLI wrote no result for them (see journalTally).
  const noResult = !running && journal.running + journal.queued > 0;
  let note: WorkflowDossierView["note"] = null;
  if (tally) {
    if (superseded) note = { text: tally, tone: "warn" };
    else if (stale || agentsFailed) note = { text: tally, tone: "err" };
    else if (noResult) note = { text: tally, tone: "warn" };
    // Running with nothing to draw yet (no agent listed): the words stand in for the grid.
    else if (running && squares.length === 0) note = { text: tally, tone: null };
  }
  return { state, squares, stale, note };
}

export function WorkflowCard({
  session,
  toolUseId,
  input,
}: {
  session: string;
  toolUseId: string;
  input: JsonValue;
}) {
  const task = useTaskByToolUse(session, toolUseId);
  const result = useToolResult(session, toolUseId);
  const claudeSessionId = useConversationsStore(
    (s) => s.conversations.find((c) => c.id === session)?.sessionId ?? null,
  );
  const liveActivity = useWorkflowLive(session, task?.task_id ?? "");
  const ownTaskId = task?.task_id ?? taskIdFromResult(result?.content);
  // Live per-agent progress: the stream snapshot (keyed by the task), else the journal pushed
  // from disk (keyed by the run id parsed from the tool_result) — available whether or not the
  // detail modal has ever been opened.
  const journal = useWorkflowJournal(session, runIdFromResult(result?.content), ownTaskId);
  const [open, setOpen] = useState(false);
  // Whether ANOTHER execution of this run id (a resume, i.e. a later Workflow call) is running
  // right now: the run's journal is shared, so it then describes that execution, not this card's.
  // Cheap — only the conversation's running workflows are looked at (a handful at most).
  const runningWorkflows = useBackgroundWorkflowTasks(session);
  const ownRunId = runIdFromResult(result?.content);
  const superseded = useConversationStore((s) => {
    if (!ownRunId || task?.status === "running") return false;
    const results = s.sessions[session]?.toolResults;
    return runningWorkflows.some(
      (t) =>
        t.task_id !== ownTaskId &&
        t.tool_use_id != null &&
        runIdFromResult(results?.[t.tool_use_id]?.content) === ownRunId,
    );
  });
  // Bloc A (Phase 4.5): defensive — `Workflow` is a Claude-only tool, so a Codex thread
  // never yields a workflow segment; guard anyway so a drifting classification can never
  // render a Claude-only workflow card on Codex.
  const isCodex = useIsCodex(session);
  // Soft / Instrument wear the "dossier" card (see conductor-layouts.css).
  const layout = useLayout();
  if (isCodex) return null;

  const name = field(input, "description") ?? task?.label ?? "Workflow";
  const runId = runIdFromResult(result?.content);
  const running = task?.status === "running";
  // Current step (running): the journal's own phase when it names its agents, else the wire's —
  // the same rule as the Flight Deck peek, so the two never name different phases.
  const phase = currentStepLabel(journal, task?.progress, running);
  // Which EXECUTION this card is: the live task when it is in memory, else the id its ack
  // carries (the task registry is empty after a restart) — so a later resume's report, written
  // under the same run id, is never shown as this card's.
  const taskId = ownTaskId;
  // The fleet behind that phase, worded exactly as the pinned bar words it (null until the run
  // has an agent). `running` is passed because this card OUTLIVES the run: once settled, an
  // unclosed journal entry no longer means "an agent is working" — the CLI does not guarantee
  // a `result` line per agent, and a real run on disk ends 38-started / 0-result.
  // A resume running elsewhere owns the shared journal: its in-flight agents are not this card's
  // missing results — say where the run went instead of tallying another execution.
  const tally = workflowTally(journal, running, superseded);

  const detail = (
    <WorkflowDetail
      open={open}
      convId={session}
      sessionId={claudeSessionId}
      runId={runId}
      taskId={taskId}
      status={task?.status ?? null}
      superseded={superseded}
      running={running}
      workflowName={name}
      currentProgress={task?.progress ?? null}
      liveActivity={liveActivity}
      journal={journal}
      onClose={() => setOpen(false)}
    />
  );
  if (layout !== "classic") {
    const view = workflowDossierView({ journal, running, status: task?.status ?? null, superseded });
    const { squares, note } = view;
    return (
      <DossierCard
        kind="workflow"
        icon="layers"
        label="Workflow"
        type={phase}
        state={view.state}
        title={name}
        chev="arrow"
        hasPopup="dialog"
        bandTitle="Open workflow details"
        onActivate={() => setOpen(true)}
      >
        {squares.length > 0 ? (
          <div
            className="cv-dossier-agents"
            data-stale={view.stale ? "" : undefined}
            role="img"
            aria-label={tally ?? "Workflow agents"}
            title={tally ?? undefined}
          >
            {squares.map((s, i) => (
              <i
                key={s.key}
                data-s={s.state}
                data-break={i > 0 && s.phase !== squares[i - 1].phase ? "" : undefined}
                title={s.title}
              />
            ))}
          </div>
        ) : null}
        {note ? (
          <div className="cv-dossier-now" data-tone={note.tone ?? undefined}>
            <span className="cv-dossier-now-t">{note.text}</span>
          </div>
        ) : null}
        {detail}
      </DossierCard>
    );
  }

  return (
    <div className="cv-tool">
      <div
        className="cv-tool-h"
        onClick={() => setOpen(true)}
        role="button"
        style={{ cursor: "pointer" }}
        title="Open workflow details"
      >
        <Ico name="layers" className="sm" />
        <span className="cv-tool-t">Workflow</span>
        <span className="cv-tool-m" title={name}>
          {name}
          {phase ? ` · ${phase}` : null}
          {tally ? ` · ${tally}` : null}
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, marginLeft: "auto" }}>
          {/* No task in memory (after a restart): its outcome is unknown here — a neutral dot,
              never a made-up green "completed". */}
          {running ? <StaticOrb state="weaving" /> : <Dot s={task ? taskStatusDot(task.status) : "off"} />}
          <Ico name="arrow" className="sm" />
        </span>
      </div>

      {detail}
    </div>
  );
}

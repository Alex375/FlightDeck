// One stream card. Pure composition over shared, id-keyed selectors — the SAME
// status the sidebar shows (useAgentStatus → agentStatusToDot/rowAttention), the
// same todo summary, context fill and worktree badge. No bespoke data, no fake
// chrome: every element is wired to the live store.
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Dot, Pill, Ico, ClaudeMark, CodexMark } from "../../ui/kit";
import { guardReorderClick, type DragData } from "../../ui/orderDnd";
import { releaseEditableFocus } from "../../ui/shortcuts";
import { useAgentStatus } from "../../agent/useAgentStatus";
import { agentStatusToDot, backgroundCount, isActivelyRunning, railState, rowAttention } from "../../agent/status";
import { useLastMessageSummary } from "../../store/lastMessageSummary";
import { useRunningTaskCount } from "../../store/backgroundTasksStore";
import { DeleteConversationDialog } from "../conversation/DeleteConversationDialog";
import { atWorkOnServerUnseen, deleteReasonFor } from "../conversation/deleteGuard";
import { remoteStreamMarks } from "../../store/remoteStreams";
import { useDisplay } from "../../store/display";
import { TosseTaskChip } from "../tosse/TosseTaskChip";
import { WorktreeIndicator } from "../git/WorktreeIndicator";
import { RemoteRepoMark } from "../machines/RemoteRepoMark";
import { LinkDownMark } from "../machines/LinkDownMark";
import { convMachineId, useConversationsStore, type Conversation } from "../../store/conversationsStore";
import { StateBlock } from "./StateBlock";
import { StateActions } from "./StateActions";
import { BackgroundTaskBadge } from "./BackgroundTaskBadge";
import { LastMessagePeek } from "./LastMessagePeek";
import { TodoPeek } from "./TodoPeek";
import { WorkflowPeek } from "./WorkflowPeek";
import { CardEffort } from "./CardEffort";
import { CardContext } from "./CardContext";
import { CardGoal } from "./CardGoal";
import { CardWatch } from "./CardWatch";
import { useFlightdeckModal } from "./flightdeckModalStore";
import { boxOf } from "./modalZoom";
import { dropZoneAttrs, useIsDropOver } from "../conversation/fileDrop";
import { chordLabel } from "../../ui/platform";

/** Relative "last activity" stamp — "14 min ago" / "2 h ago". `now` comes from
 *  the grid's shared ticker so idle/off cards advance without a per-card timer. */
function fmtAgo(ts: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 45) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${Math.max(1, m)} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export function StreamCard({
  conv,
  repoPath,
  machineId,
  now,
  onOpen,
  sortable = true,
}: {
  conv: Conversation;
  repoPath: string;
  /** The repo's machine, straight from the lane — `null`/`undefined` for a local folder. */
  machineId: string | null | undefined;
  now: number;
  onOpen: (id: string) => void;
  /** Part of a reorderable lane (the conversation deck). Off where the card sits inside
   *  something else — a task card on the task deck — and must not be dragged out of it. */
  sortable?: boolean;
}) {
  const status = useAgentStatus(conv.id);
  const dot = agentStatusToDot(status);
  const attn = rowAttention(status);
  const openModal = useFlightdeckModal((s) => s.open);
  const dropOver = useIsDropOver(conv.id, "card");
  // A few-word summary of the user's LAST message (live-only, this run). Complements
  // the activity line: it says what YOU last asked, not what the agent is doing now.
  const lastMsg = useLastMessageSummary(conv.id);

  // Delete-from-card: reuses the sidebar ConvRow mechanics verbatim — the shared
  // `removeConversation` (already snapshots for ⌘Z undo, kills the session, cleans up),
  // gated by a ConfirmDialog only while the conversation is actively running so a live
  // run is never killed by a stray click.
  const removeConversation = useConversationsStore((s) => s.removeConversation);
  // Every delete here is a click (the × or the dialog's confirm): free ⌘Z for its undo.
  const remove = (id: string) => {
    releaseEditableFocus();
    removeConversation(id);
  };
  const runningBgTasks = useRunningTaskCount(conv.id);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Busy for delete: a turn in flight, background work still running — or, on a server, a run
  // this Mac last saw going and has no session for (the × stops it there).
  const onServer = useConversationsStore((s) => convMachineId(s, conv.id) !== null);
  const busyForDelete =
    isActivelyRunning(status) ||
    runningBgTasks > 0 ||
    atWorkOnServerUnseen(conv, onServer, remoteStreamMarks()[conv.id]);
  // …and the TOSSE side: a conversation carrying a live task earns the same question.
  // Shared predicate + shared dialog with the sidebar row — one rule, one wording.
  const warnOnLinkedTask = useDisplay((d) => d.tosseTaskDeleteWarning);
  const deleteAsk = deleteReasonFor(conv, busyForDelete, warnOnLinkedTask);
  // If the reason evaporates while the confirm is open, close it (the danger is gone).
  useEffect(() => {
    if (confirmingDelete && !deleteAsk) setConfirmingDelete(false);
  }, [confirmingDelete, deleteAsk]);

  // The importance rail (left edge) lights up only for states that deserve a glance;
  // `off` (shut down) and `idle` (at rest) get no rail and recede — `dim` a touch more
  // than `rest`, the only whisper between the two calm states (that + the dot shape).
  // The WHOLE card is the drag surface (no grip): `listeners` + the click guard go on the
  // card root below. While dragging, the card is hidden in place and a DragOverlay ghost
  // (rendered by FlightDeck, outside the swimlane's overflow clip) follows the cursor.
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: conv.id,
    data: { kind: "conv", repoId: conv.repoId } satisfies DragData,
    disabled: !sortable,
  });
  const dragStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
    // Hidden in place while dragging — the DragOverlay ghost (rendered by FlightDeck,
    // outside the swimlane's overflow clip) is the moving visual; the gap marks the drop.
    opacity: isDragging ? 0 : undefined,
  };

  const rail = railState(status);
  const cls =
    "wf-card ag-card ag-card-clickable" +
    (attn === "input" || attn === "error" ? " att" : "") +
    (attn === "review" ? " rev" : "") +
    (status.kind === "off" ? " dim" : "") +
    (status.kind === "idle" ? " rest" : "");

  // Clicking the card BODY opens the conversation in the reply modal — the same as
  // the (now removed) plain "Open" button. The card TITLE stays the full-screen
  // entry point.
  const onCardClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // Ignore a click that bubbled from a PORTAL opened within the card (the last-message
    // / to-do peek popovers, the background-tasks popover). React bubbles portal events
    // through the component tree, so a click-away to CLOSE such a popover would otherwise
    // reach here and open the conversation — the portal's target isn't a DOM descendant
    // of the card, so `contains` rejects it.
    if (!e.currentTarget.contains(target)) return;
    // Any interactive child (title, action buttons, worktree/bg badges, the peek
    // triggers — all real <button>s) handles its own click.
    if (target.closest("button, a, input, textarea, select, label")) return;
    // A text selection isn't a click.
    if (!window.getSelection()?.isCollapsed) return;
    // The card's box is the modal's zoom origin: the panel grows out of exactly what was
    // clicked (and shrinks back into it on close).
    openModal(conv.id, boxOf(e.currentTarget));
  };

  return (
    <div
      ref={setNodeRef}
      style={dragStyle}
      className={cls + (sortable ? " cv-draggable" : "")}
      data-rail={rail ?? undefined}
      // How the reply modal finds this card again when it closes, to shrink back into it —
      // by then the deck may have reordered or scrolled, so the box captured at open time
      // is only the fallback.
      data-conv-id={conv.id}
      // Files dragged from the Finder onto the card attach to this conversation and open
      // its reply modal (see fileDrop.ts / FileDropHost).
      {...dropZoneAttrs(conv.id, "card")}
      data-drop-over={dropOver || undefined}
      onClick={onCardClick}
      onClickCapture={sortable ? guardReorderClick : undefined}
      {...(sortable ? listeners : {})}
    >
      <div className="ag-card-h">
        <Dot s={dot} pulse ring={backgroundCount(status) > 0} />
        <button className="ag-card-name" onClick={() => onOpen(conv.id)} title={conv.name}>
          {conv.name}
        </button>
        <Pill s={dot} icon={false} />
        <button
          type="button"
          className="ag-card-del"
          title={chordLabel("Delete conversation (⌘Z to undo)")}
          aria-label="Delete conversation"
          onClick={(e) => {
            e.stopPropagation();
            if (deleteAsk) setConfirmingDelete(true);
            else remove(conv.id);
          }}
        >
          <Ico name="x" className="sm" />
        </button>
      </div>

      <div className="ag-card-tags">
        <span
          className={"ag-backend" + (conv.kind === "codex" ? " codex" : "")}
          title={conv.kind === "codex" ? "Backend: Codex (OpenAI)" : "Backend: Claude"}
          aria-label={conv.kind === "codex" ? "Codex" : "Claude"}
        >
          {conv.kind === "codex" ? <CodexMark /> : <ClaudeMark />}
        </span>
        {/* Where this agent actually runs. The card is what you click to reply, so it is
            also where mistaking a server for this Mac costs you — the answer belongs here,
            next to the backend mark, not only on the lane header above. Nothing for a
            local repository. */}
        <RemoteRepoMark machineId={machineId} />
        {/* Its link is down: a running card says it on its activity line; any other one
            would otherwise not say it at all. */}
        {status.kind === "running" ? null : <LinkDownMark convId={conv.id} />}
        <WorktreeIndicator conv={conv} repoPath={repoPath} machineId={machineId ?? null} />
        {/* The TOSSE task this agent is on, if any — compact: the mark plus the task's
            own status colour, with the title in the tooltip. */}
        <TosseTaskChip conv={conv} compact />
        {/* Reasoning effort — now a real, clickable slider (the composer's EffortGauge),
            set live per conversation. Renders nothing until an effort is known. */}
        <CardEffort convId={conv.id} />
      </div>

      {lastMsg ? <LastMessagePeek convId={conv.id} summary={lastMsg} /> : null}

      <StateBlock convId={conv.id} status={status} />

      {/* A running multi-agent workflow, read live from the session's stream snapshot (else its
          journal, on an older CLI). Renders nothing without one. */}
      <WorkflowPeek convId={conv.id} />

      <div className="ag-card-foot">
        {/* Active `/goal` — a clickable target opening the SAME goal popover as the composer
            (condition + reason + clear). Renders nothing when no goal is active. */}
        <CardGoal convId={conv.id} />
        {/* The conversations this agent watches / waits for — an eye + "watching" / "waiting",
            opening the same rows as the conversation's watch bar. Nothing when it follows none. */}
        <CardWatch convId={conv.id} />
        {/* Context meter — clickable, opening the same context/usage popover as the
            composer's ContextRing (renders nothing until usage is reported). */}
        <CardContext convId={conv.id} />
        <TodoPeek convId={conv.id} />
        <BackgroundTaskBadge convId={conv.id} />
        <span className="wf-row" style={{ gap: 5, marginLeft: "auto" }} title="Last activity">
          <Ico name="clock" className="sm" />
          {fmtAgo(conv.lastActivityAt, now)}
        </span>
      </div>

      <StateActions convId={conv.id} status={status} />

      {/* Portaled to document.body (escapes the .ag-grid overflow clip). Same component
          as the sidebar's ConvRow, so the question reads identically in both places. */}
      {confirmingDelete && deleteAsk ? (
        <DeleteConversationDialog
          conv={conv}
          reason={deleteAsk}
          // The card's own "open" — focus the conversation and leave the deck for it, which
          // is where the side panel the dialog then opens the task in actually lives.
          onShowConversation={onOpen}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={() => {
            setConfirmingDelete(false);
            remove(conv.id);
          }}
        />
      ) : null}
    </div>
  );
}

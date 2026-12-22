// The one dialog both delete surfaces raise — the sidebar row and the Flight Deck card.
//
// Shared so the question reads the same wherever it is asked: the two used to carry
// their own copy of the wording, which is how they drifted once already.
//
// Deliberately terse. A confirmation is read in the second before a click, so it shows the
// two facts that could change the answer — this is running, this carries that task — and
// nothing else. The earlier version spelled out what deleting does NOT touch (the transcript,
// the CRM, ⌘Z); three sentences of reassurance is what turns a dialog into something you
// dismiss without reading, which costs the warnings that matter.

import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { Ico, TosseCrmMark } from "../../ui/kit";
import { useDisplay } from "../../store/display";
import { useEditorStore } from "../editor/editorStore";
import { useTosseConnection } from "../../ipc/useTosse";
import { convServerName, useConversationsStore, type Conversation } from "../../store/conversationsStore";
import { remoteStreamMarks } from "../../store/remoteStreams";
import { taskStatusTone } from "../tosse/tosseModel";
import type { DeleteReason } from "./deleteGuard";
import { TaskExitDialog } from "../flightdeck/tasks/TaskExitDialog";
import { isInProgress } from "../flightdeck/tasks/deckModel";
import { useFlightDeckPrefs } from "../../store/flightDeckPrefs";
import s from "./DeleteConversationDialog.module.css";

export function DeleteConversationDialog({
  conv,
  reason,
  onCancel,
  onConfirm,
  onShowConversation,
}: {
  conv: Conversation;
  /** Why we are asking — see `deleteGuard`. Never rendered for a null reason: the
   *  caller keeps the friction-free one-click delete in that case. */
  reason: DeleteReason;
  onCancel: () => void;
  onConfirm: () => void;
  /**
   * Bring this conversation on screen — the ONE step that genuinely differs between the two
   * surfaces (the sidebar selects the row, the Flight Deck card leaves the deck for the
   * conversation view), so each supplies its own. What happens NEXT is shared and lives
   * here, which is the whole reason this dialog is one component.
   *
   * Omitted where there is nowhere to go: the task then reads as a plain statement rather
   * than as a link that does nothing.
   */
  onShowConversation?: (convId: string) => void;
}) {
  const backend = conv.kind === "codex" ? "Codex" : "Claude";
  // A server conversation another device took over is not stopped by the delete (that device
  // drives it — see `detachedOnServer`): the dialog must not say it is.
  const takenElsewhere = remoteStreamMarks()[conv.id]?.replaced === true;
  // One on a server with no session here is stopped THERE (see `stopOnServer`), and nothing on
  // this Mac can say for sure that it is still running: say where, and that it may be.
  const server = useConversationsStore((st) => convServerName(st, conv.id));
  const runLine = takenElsewhere
    ? "Running on another device — it keeps running there."
    : server !== null && !conv.handle
      ? `May still be running on ${server} — this stops it there.`
      : `Running — this stops the ${backend} session.`;
  const status = conv.tosseTaskStatus;
  // The CRM's own colour for the status, as everywhere else a task status is shown.
  const tone = taskStatusTone(status);

  // Same gate as the header's task chip: reading a task needs a live CRM session, so with
  // no connection the row states the task instead of offering a panel that could only load
  // an error. Cheap — the status query is already mounted and cached app-wide.
  const tabEnabled = useDisplay((d) => d.tosseTasksView);
  const tasksMode = useFlightDeckPrefs((p) => p.tasksMode);
  const { data: connection } = useTosseConnection(tabEnabled);
  const taskId = conv.tosseTaskId;
  const canOpenTask =
    taskId != null && onShowConversation != null && tabEnabled && connection?.connected === true;

  // Cancel first — going to read the task is deciding NOT to delete right now — then bring
  // the conversation on screen and open its task beside it. Same destination as the chip in
  // the conversation header: the side panel, so the conversation stays visible.
  const openTask = () => {
    onCancel();
    onShowConversation?.(conv.id);
    useEditorStore.getState().openTosseTask({ convId: conv.id, taskId: taskId as string });
  };

  const taskBody = (
    <>
      <TosseCrmMark className={s.mark} />
      <span className={s.title}>{conv.tosseTaskTitle ?? "A TOSSE task"}</span>
      {status ? <span className={`${s.badge} ${s[`b_${tone}`]}`}>{status}</span> : null}
      {canOpenTask ? <Ico name="external" className={`sm ${s.go}`} /> : null}
    </>
  );

  // A task IN PROGRESS is not closed by dropping its conversation: it leaves the deck for a
  // reason, recorded in the CRM — postponed, blocked, done or deleted (or Claude is asked to
  // do it). Needs a live CRM session to write; without one, the plain question below stands.
  // With the Flight Deck tracking tasks, closing the conversation of a task in progress asks
  // what happens to the TASK (the deck would otherwise reopen nothing and the task would sit
  // « En cours » with no one on it). Deck switched off: the plain confirmation, as before.
  if (reason !== "running" && isInProgress(status) && taskId && tasksMode && tabEnabled && connection?.connected === true) {
    return (
      <TaskExitDialog
        title={`Close "${conv.name}"`}
        task={{ id: taskId, title: conv.tosseTaskTitle ?? "A TOSSE task", status, projectName: null }}
        convId={conv.id}
        runLine={reason === "both" ? runLine : null}
        onCancel={onCancel}
        // The task left (or Claude was asked to take it off): the conversation goes now —
        // except for the request to Claude, whose conversation has to stay to do it, and
        // closes itself once the task has left « En cours ».
        onExited={(action) => (action === "asked" ? onCancel() : onConfirm())}
        onDeleteConversationOnly={onConfirm}
      />
    );
  }

  return (
    <ConfirmDialog
      open
      danger
      size="lg"
      title={`Delete "${conv.name}"?`}
      confirmLabel="Delete anyway"
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      {reason !== "linkedTask" ? <div className={s.line}>{runLine}</div> : null}
      {/* The task as a SNIPPET, not a sentence: its title and the status badge are the whole
          reason to hesitate, and they read faster as a row than as prose. */}
      {reason !== "running" ? (
        canOpenTask ? (
          <button
            type="button"
            className={`${s.task} ${s.clickable}`}
            title="Open this task in the side panel"
            onClick={openTask}
          >
            {taskBody}
          </button>
        ) : (
          <div className={s.task}>{taskBody}</div>
        )
      ) : null}
    </ConfirmDialog>
  );
}

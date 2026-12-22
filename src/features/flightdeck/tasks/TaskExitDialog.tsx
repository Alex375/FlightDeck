// How a task leaves the Flight Deck — the one dialog both ways in go through:
//   - closing a conversation whose task is « En cours » (the sidebar row, the deck card);
//   - the deck's own « Postpone / Blocked / Done / Delete » on a task card.
//
// A task in progress is something being worked on NOW; it leaves only for a reason, and the
// reason is recorded in the CRM: postponed (back to « À faire » with a start date-time),
// blocked by another task (back to « À faire » until that one is done), deleted (archived),
// or done. A free prompt is offered beside them: the request goes to Claude in the
// conversation, which does it — and the conversation closes itself once the task has left
// « En cours » (see `DeckConversationsHost`).

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Ico, TosseCrmMark } from "../../../ui/kit";
import { sendConversationMessage } from "../../../ipc/useCommands";
import {
  useBlockTosseTask,
  useMoveDeckTask,
  useRescheduleTosseTask,
  useTosseBriefing,
  useTosseOffBoard,
} from "../../../ipc/useTosse";
import { useConversationStore } from "../../../store/conversationStore";
import { taskStatusTone } from "../../tosse/tosseModel";
import {
  ARCHIVED,
  DONE,
  TO_DO,
  deckTasks,
  formatStart,
  fromLocalInputValue,
  isInProgress,
  postponePresets,
  searchBlockers,
  toIsoWithOffset,
  toLocalInputValue,
  type BlockerCandidate,
} from "./deckModel";
import s from "./TaskExitDialog.module.css";

/** What the dialog acts on. */
export interface ExitTask {
  id: string;
  title: string;
  status: string | null;
  projectName: string | null;
}

/** Which way the task left — reported to the caller once the CRM accepted it. */
export type ExitAction = "postponed" | "blocked" | "done" | "deleted" | "asked";

export type ExitPane = "postpone" | "block" | "done" | "delete";
type Pane = ExitPane;

const PANES: { id: Pane; label: string; icon: string; hint: string }[] = [
  { id: "postpone", label: "Postpone", icon: "clock", hint: "Back to « À faire » — returns to the deck at the date and time you pick." },
  { id: "block", label: "Blocked by…", icon: "link", hint: "Back to « À faire » until the task you pick is done." },
  { id: "done", label: "Done", icon: "check", hint: "The task is finished." },
  { id: "delete", label: "Delete task", icon: "trash", hint: "The task is no longer needed — archived in TOSSE." },
];

/** Every task the blocker picker can offer: the board plus the parked lists. */
function useBlockerCandidates(): BlockerCandidate[] {
  const { data: briefing } = useTosseBriefing(true);
  const { data: backlog } = useTosseOffBoard("Backlog", true);
  const { data: parked } = useTosseOffBoard("En attente", true);
  return useMemo(() => {
    const out: BlockerCandidate[] = deckTasks(briefing).map((d) => ({
      id: d.task.id,
      title: d.task.title,
      status: d.task.status,
      projectName: d.projectName,
    }));
    for (const row of [...(parked ?? []), ...(backlog ?? [])]) {
      out.push({ id: row.task.id, title: row.task.title, status: row.task.status, projectName: row.project?.name ?? null });
    }
    return out;
  }, [briefing, backlog, parked]);
}

export function TaskExitDialog({
  task,
  convId,
  title,
  runLine,
  onCancel,
  onExited,
  onDeleteConversationOnly,
  initialPane = null,
}: {
  task: ExitTask;
  /** The task's conversation, when there is one: what the free prompt is sent to. */
  convId: string | null;
  /** The dialog's heading — the gesture that opened it. */
  title: string;
  /** Shown first when the conversation is running (closing it stops the session). */
  runLine?: string | null;
  onCancel: () => void;
  /** The CRM accepted the move (or the request went to Claude, for `asked`). */
  onExited: (action: ExitAction) => void;
  /** Closing only: drop the conversation and leave the task « En cours ». */
  onDeleteConversationOnly?: () => void;
  /** The choice already open — the deck card's buttons each open their own. */
  initialPane?: Pane | null;
}) {
  const [pane, setPane] = useState<Pane | null>(initialPane);
  const [error, setError] = useState<string | null>(null);
  const reschedule = useRescheduleTosseTask();
  const block = useBlockTosseTask();
  const move = useMoveDeckTask();
  const busy = reschedule.isPending || block.isPending || move.isPending;
  const now = useMemo(() => Date.now(), []);

  // Escape closes — capture on `document` and stop it there, so one Escape closes exactly
  // this layer (the app's "topmost layer claims Escape" convention, as ConfirmDialog does).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  // ── Postpone ──
  const presets = useMemo(() => postponePresets(now), [now]);
  const [when, setWhen] = useState<string>(() => toLocalInputValue(presets[1].at));
  const whenDate = fromLocalInputValue(when);
  // A start already passed would bring the task straight back: the CRM moves a task whose
  // start has come to « En cours » within the minute.
  const whenPast = whenDate != null && whenDate.getTime() <= Date.now() + 60_000;
  const postpone = (at: Date | null) => {
    if (!at || at.getTime() <= Date.now() + 60_000) {
      setError("Pick a moment in the future — a start that has passed puts the task back « En cours » right away.");
      return;
    }
    setError(null);
    reschedule.mutate(
      { taskId: task.id, status: TO_DO, dueDate: toIsoWithOffset(at), title: task.title },
      { onSuccess: () => onExited("postponed"), onError: fail },
    );
  };

  // ── Blocked by ──
  const candidates = useBlockerCandidates();
  const [query, setQuery] = useState("");
  const [blocker, setBlocker] = useState<BlockerCandidate | null>(null);
  const matches = useMemo(
    () => searchBlockers(candidates, query, task.id, task.projectName),
    [candidates, query, task.id, task.projectName],
  );
  const blockBy = () => {
    if (!blocker) return;
    setError(null);
    block.mutate(
      { taskId: task.id, blockerId: blocker.id, status: TO_DO, title: task.title },
      { onSuccess: () => onExited("blocked"), onError: fail },
    );
  };

  // ── Done / Delete ──
  const moveTo = (status: string, action: ExitAction) => {
    setError(null);
    move.mutate({ taskId: task.id, status, title: task.title }, { onSuccess: () => onExited(action), onError: fail });
  };

  // ── Ask Claude ──
  const [ask, setAsk] = useState("");
  const [sending, setSending] = useState(false);
  const askRef = useRef<HTMLTextAreaElement>(null);
  const sendAsk = async () => {
    const text = ask.trim();
    if (!text || !convId) return;
    setSending(true);
    setError(null);
    try {
      await sendConversationMessage(convId, { text });
      onExited("asked");
    } catch (e) {
      useConversationStore.getState().addErrorTurn(convId, e instanceof Error ? e.message : String(e));
      fail(e);
    } finally {
      setSending(false);
    }
  };

  const tone = taskStatusTone(task.status);
  const disabled = busy || sending;

  return createPortal(
    <div className={s.scrim} onClick={disabled ? undefined : onCancel}>
      <div className={s.panel} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal aria-label={title}>
        <div className={s.head}>
          <span className={s.title}>{title}</span>
          <button type="button" className={s.iconBtn} title="Cancel (Esc)" onClick={onCancel} disabled={disabled}>
            <Ico name="x" className="sm" />
          </button>
        </div>

        {runLine ? <div className={s.runLine}>{runLine}</div> : null}

        <div className={s.task}>
          <TosseCrmMark className={s.mark} />
          <span className={s.taskTitle}>{task.title}</span>
          {task.status ? <span className={`${s.badge} ${s[`b_${tone}`] ?? ""}`}>{task.status}</span> : null}
        </div>

        <div className={s.lead}>
          {isInProgress(task.status)
            ? "This task is in progress. Why does it leave the deck?"
            : "What happens to this task?"}
        </div>

        <div className={s.choices} role="tablist">
          {PANES.map((p) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={pane === p.id}
              className={`${s.choice} ${pane === p.id ? s.choiceOn : ""} ${p.id === "delete" ? s.choiceDanger : ""}`}
              onClick={() => {
                setError(null);
                setPane(pane === p.id ? null : p.id);
              }}
              disabled={disabled}
              title={p.hint}
            >
              <Ico name={p.icon} className="sm" />
              <span>{p.label}</span>
            </button>
          ))}
        </div>

        {pane ? <div className={s.hint}>{PANES.find((p) => p.id === pane)?.hint}</div> : null}

        {pane === "postpone" ? (
          <div className={s.pane}>
            <div className={s.presets}>
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={s.preset}
                  disabled={disabled}
                  title={formatStart(toIsoWithOffset(p.at), now)}
                  onClick={() => postpone(p.at)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className={s.row}>
              <input
                type="datetime-local"
                className={s.input}
                value={when}
                min={toLocalInputValue(new Date(now))}
                onChange={(e) => setWhen(e.target.value)}
                disabled={disabled}
                aria-label="Start date and time"
              />
              <button
                type="button"
                className={s.primary}
                disabled={disabled || !whenDate || whenPast}
                title={whenPast ? "That moment has passed — pick one in the future" : undefined}
                onClick={() => postpone(whenDate)}
              >
                {reschedule.isPending
                  ? "Postponing…"
                  : whenPast
                    ? "Pick a future time"
                    : whenDate
                      ? `Postpone to ${formatStart(toIsoWithOffset(whenDate), now)}`
                      : "Postpone"}
              </button>
            </div>
          </div>
        ) : null}

        {pane === "block" ? (
          <div className={s.pane}>
            <input
              type="search"
              className={s.input}
              autoFocus
              placeholder="Search a task by title or project…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setBlocker(null);
              }}
              disabled={disabled}
            />
            <div className={s.results} role="listbox" aria-label="Blocking task">
              {matches.length === 0 ? (
                <div className={s.empty}>{candidates.length === 0 ? "Loading tasks…" : "No task matches."}</div>
              ) : (
                matches.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="option"
                    aria-selected={blocker?.id === c.id}
                    className={`${s.result} ${blocker?.id === c.id ? s.resultOn : ""}`}
                    onClick={() => setBlocker(c)}
                    onDoubleClick={() => {
                      setBlocker(c);
                      if (!disabled) block.mutate(
                        { taskId: task.id, blockerId: c.id, status: TO_DO, title: task.title },
                        { onSuccess: () => onExited("blocked"), onError: fail },
                      );
                    }}
                    disabled={disabled}
                  >
                    <span className={s.resultTitle}>{c.title}</span>
                    <span className={s.resultMeta}>
                      {c.projectName ?? "No project"} · {c.status}
                    </span>
                  </button>
                ))
              )}
            </div>
            <div className={s.rowEnd}>
              <button type="button" className={s.primary} disabled={disabled || !blocker} onClick={blockBy}>
                {block.isPending ? "Saving…" : blocker ? `Blocked by « ${blocker.title} »` : "Pick the blocking task"}
              </button>
            </div>
          </div>
        ) : null}

        {pane === "done" ? (
          <div className={s.rowEnd}>
            <button type="button" className={s.primary} disabled={disabled} onClick={() => moveTo(DONE, "done")} autoFocus>
              {move.isPending ? "Saving…" : "Mark as done"}
            </button>
          </div>
        ) : null}

        {pane === "delete" ? (
          <div className={s.rowEnd}>
            <button type="button" className={s.danger} disabled={disabled} onClick={() => moveTo(ARCHIVED, "deleted")}>
              {move.isPending ? "Deleting…" : "Delete the task"}
            </button>
          </div>
        ) : null}

        {convId ? (
          <div className={s.askBox}>
            <div className={s.askTitle}>Or tell Claude</div>
            <textarea
              ref={askRef}
              className={s.ask}
              rows={2}
              value={ask}
              placeholder="e.g. “Block it on the server migration task, then wrap up.” Sent to the conversation — it closes once the task leaves « En cours »."
              onChange={(e) => setAsk(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void sendAsk();
                }
              }}
              disabled={disabled}
            />
            <div className={s.rowEnd}>
              <button type="button" className={s.secondary} disabled={disabled || !ask.trim()} onClick={() => void sendAsk()}>
                {sending ? "Sending…" : "Send to Claude ⌘↵"}
              </button>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className={s.error} role="alert">
            <Ico name="alert" className="sm" />
            <span>{error}</span>
          </div>
        ) : null}

        <div className={s.foot}>
          {onDeleteConversationOnly ? (
            <button
              type="button"
              className={s.link}
              disabled={disabled}
              title="The task stays « En cours » on the deck, without a conversation."
              onClick={onDeleteConversationOnly}
            >
              Delete the conversation only
            </button>
          ) : (
            <span />
          )}
          <button type="button" className={s.ghost} onClick={onCancel} disabled={disabled}>
            Cancel
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// Whether deleting a conversation should ask first — and what to say.
//
// Deleting is friction-free by design (one click, ⌘Z undoes it) precisely BECAUSE the
// on-disk transcript is never touched. Two things are not undoable that way, and each
// earns a question:
//   - a live run, which the delete kills — on this Mac, or on the server a conversation runs
//     on with no session here (see `atWorkOnServerUnseen`);
//   - a conversation that carries a TOSSE task someone is counting on.
//
// Pure, and shared by both delete surfaces (the sidebar row and the Flight Deck card),
// so the two can never disagree about when a conversation is safe to drop.

import type { Conversation } from "../../store/conversationsStore";
import type { RemoteStreamMark } from "../../store/remoteStreams";

/**
 * The TOSSE statuses that make a linked conversation worth a question.
 *
 * "En cours" is the state where a task is LIVE — being worked on, or waiting for a human
 * to validate it. « Review » is kept for a CRM not yet migrated off it (the status was
 * retired in 2026-12; it meant the same). A task in « À faire », « Backlog » or « Fait » is not: deleting its
 * conversation loses nothing anyone is waiting on, and asking there would train the user
 * to click through the dialog without reading it.
 */
export const ACTIVE_TASK_STATUSES = ["En cours", "Review"];

/** Why the delete is asking. `both` when a live run AND a live task coincide — one
 *  dialog that states both, never two questions in a row. */
export type DeleteReason = "running" | "linkedTask" | "both";

export interface DeleteGuardInput {
  /** A turn is in flight or background work is still running. */
  busy: boolean;
  /** The conversation's linked-task status, as last known. Null when unlinked. */
  taskStatus: string | null;
  /** The user's preference — off means a linked task never asks (a live run still does). */
  warnOnLinkedTask: boolean;
}

/**
 * Whether to confirm, and why. `null` keeps the one-click delete.
 *
 * ⚠️ The task side reads the DENORMALISED status stored on the conversation, not the
 * CRM. That is the point of storing it: the warning has to work with no network, which
 * is exactly when a stale board would otherwise make it silently stop warning.
 */
export function deleteReason(input: DeleteGuardInput): DeleteReason | null {
  const linked =
    input.warnOnLinkedTask &&
    input.taskStatus != null &&
    ACTIVE_TASK_STATUSES.includes(input.taskStatus);
  if (input.busy && linked) return "both";
  if (input.busy) return "running";
  if (linked) return "linkedTask";
  return null;
}

/**
 * A conversation on a paired server (`onServer`) with no live session on this Mac that this Mac
 * last saw AT WORK (its remote stream mark — see `remoteStreams`): not re-attached yet after a
 * launch or a wake, its link lost, its server's status unread. Nothing here shows it running —
 * its status reads "off" — yet removing it stops it on its server, so it is a live run the delete
 * kills and counts as busy. One another device took over is left running there by the delete,
 * and one with a session here speaks for itself.
 */
export function atWorkOnServerUnseen(
  conv: Pick<Conversation, "handle">,
  onServer: boolean,
  mark: RemoteStreamMark | undefined,
): boolean {
  return onServer && !conv.handle && mark?.atWork === true && !mark.replaced;
}

/** The same question, asked from a conversation. Convenience over {@link deleteReason}. */
export function deleteReasonFor(
  conv: Conversation,
  busy: boolean,
  warnOnLinkedTask: boolean,
): DeleteReason | null {
  return deleteReason({ busy, taskStatus: conv.tosseTaskStatus, warnOnLinkedTask });
}

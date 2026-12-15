// "Continue" after a stop: once the user stopped a turn, the composer's stop button becomes a
// small play button that sends "Continue" — no typing needed to let the agent carry on.
import { useConversationStore } from "../../store/conversationStore";
import type { SessionEntry } from "../../store/types";

/** What the button sends, verbatim. */
export const CONTINUE_MESSAGE = "Continue";

/** The play button takes the very place of the stop button, so a second, impatient click on
 *  "stop" lands on it. Clicks this soon after the turn ended are that one, never a
 *  "Continue". */
export const CONTINUE_GUARD_MS = 600;

/** Whether the conversation's last turn is one the user stopped, with nothing said since.
 *
 *  Read off the timeline's tail, so it holds for every way to stop (the button, a custom
 *  button, a Flight Deck tool, the phone) and for both traces a stop leaves: the live
 *  `turn_result{interrupted}`, and the `[Request interrupted by user]` notice, the only one a
 *  reloaded transcript has (it carries no `turn_result`). */
export function lastTurnWasStopped(entry: SessionEntry | undefined): boolean {
  if (!entry) return false;
  for (let i = entry.timeline.length - 1; i >= 0; i--) {
    const e = entry.timeline[i];
    if (e.kind === "turn_result") return entry.turnResults[e.id]?.subtype === "interrupted";
    if (e.kind === "notice") {
      if (entry.notices[e.id]?.subtype === "interrupted") return true;
      continue; // a setting changed, a link dropped…: says nothing about how the turn ended
    }
    if (e.kind === "error") continue;
    // A background sub-agent outlives the stop and keeps talking: not this thread going on.
    if (entry.turns[e.id]?.parentToolUseId) continue;
    return false;
  }
  return false;
}

/** {@link lastTurnWasStopped} for a conversation, live. */
export function useLastTurnWasStopped(session: string): boolean {
  return useConversationStore((s) => lastTurnWasStopped(s.sessions[session]));
}

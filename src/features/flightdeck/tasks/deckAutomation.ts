// The two automatic gestures of the task deck, as pure decisions:
//   - a task that ARRIVES « En cours » gets its conversation opened;
//   - a conversation whose task LEAVES « En cours » is closed.
// Both act on a TRANSITION, never on a state: a conversation merely linked to a task that is
// « À faire » (a "Discuss" opened on it, say) is left alone, and a task the user already
// worked on before this feature existed is not reopened behind their back.

import { isInProgress } from "./deckModel";

const SEEN_KEY = "tosse:flightdeck:inprogress";

/**
 * The in-progress task ids the deck has already seen, or null when it never looked — the
 * first look SEEDS instead of opening (see {@link tasksToOpen}).
 */
export function loadSeenInProgress(): string[] | null {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (raw == null) return null;
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
  } catch {
    return null;
  }
}

export function saveSeenInProgress(ids: string[]): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...new Set(ids)].sort()));
  } catch {
    // Unavailable storage: the next launch re-seeds, which opens nothing — the safe side.
  }
}

/**
 * Which in-progress tasks to open a conversation for, and the new "seen" set.
 *
 * - `seen === null` (first run of the feature on this install): everything in progress is
 *   SEEDED, nothing opened. A deck switched on over a dozen tasks already in progress must
 *   not spawn a dozen agents at once — those cards offer « Open conversation » instead.
 * - Otherwise a task is opened when it is in progress now, was not at the last look, and has
 *   no conversation yet. A task that left and came back (postponed, then its start came) is
 *   new again: it gets a fresh conversation.
 *
 * The returned `seen` is exactly the current in-progress set: a task that left is
 * forgotten, which is what makes its return count as an arrival.
 */
export function tasksToOpen(
  inProgressIds: string[],
  seen: string[] | null,
  hasConversation: (taskId: string) => boolean,
): { open: string[]; seen: string[] } {
  if (seen === null) return { open: [], seen: [...inProgressIds] };
  const before = new Set(seen);
  const open = inProgressIds.filter((id) => !before.has(id) && !hasConversation(id));
  return { open, seen: [...inProgressIds] };
}

/**
 * The most conversations one look opens on its own. Tasks usually arrive one at a time; a
 * burst means a bulk change (the CRM starting every task whose start date passed while it
 * was down, a batch edit) and a dozen agents spawned at once would be the wrong answer. The
 * most urgent ones open — the list is priority-ordered — and the rest keep their « Open
 * conversation » button.
 */
export const MAX_AUTO_OPEN = 3;

/** Split what to open into the first `limit` and the ones held back. */
export function capAutoOpen<T>(items: T[], limit = MAX_AUTO_OPEN): { open: T[]; held: T[] } {
  return { open: items.slice(0, limit), held: items.slice(limit) };
}

/** What the close watcher remembers of a conversation's link. */
export interface LinkSnapshot {
  taskId: string;
  status: string | null;
}

/**
 * The conversations whose linked task just LEFT « En cours »: same task as before, its
 * previous status in progress, its new one known and not.
 *
 * A link moved to another task, a link removed, or a status that is merely unknown is not a
 * departure — only a status the CRM actually reported is.
 */
export function departedConversations(
  before: ReadonlyMap<string, LinkSnapshot>,
  now: ReadonlyMap<string, LinkSnapshot>,
): string[] {
  const out: string[] = [];
  for (const [convId, cur] of now) {
    const prev = before.get(convId);
    if (!prev || prev.taskId !== cur.taskId) continue;
    if (isInProgress(prev.status) && cur.status != null && !isInProgress(cur.status)) out.push(convId);
  }
  return out;
}

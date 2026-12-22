// What the task deck is DOING right now — which conversations are being opened, and which
// opening failed — shared by the automatic opener (a render-null host) and the cards that
// show it. In memory only: none of it means anything after a relaunch.

import { create } from "zustand";
import { launchTaskConversation } from "../../tosse/taskConversation";
import { launchTask } from "../../tosse/taskPrompts";
import { flightDeckPrefs, useFlightDeckPrefs } from "../../../store/flightDeckPrefs";
import { useDisplay } from "../../../store/display";
import { useTosseConnection } from "../../../ipc/useTosse";
import type { DeckTask } from "./deckModel";
import { renderOpeningPrompt } from "./openingPrompt";

interface DeckRuntime {
  /** Tasks whose conversation is being opened (queued or in flight). */
  opening: ReadonlySet<string>;
  /** Why a task's conversation could not be opened, by task id. */
  errors: Readonly<Record<string, string>>;
}

export const useDeckRuntime = create<DeckRuntime>(() => ({
  opening: new Set(),
  errors: {},
}));

function setOpening(taskId: string, on: boolean): void {
  useDeckRuntime.setState((s) => {
    const opening = new Set(s.opening);
    if (on) opening.add(taskId);
    else opening.delete(taskId);
    return { opening };
  });
}

function setError(taskId: string, message: string | null): void {
  useDeckRuntime.setState((s) => {
    const errors = { ...s.errors };
    if (message) errors[taskId] = message;
    else delete errors[taskId];
    return { errors };
  });
}

/** Whether a task's conversation is being opened right now. */
export function isOpening(taskId: string): boolean {
  return useDeckRuntime.getState().opening.has(taskId);
}

/** Forget an opening failure (the card's dismiss). */
export function clearOpenError(taskId: string): void {
  setError(taskId, null);
}

// One opening at a time: each spawns a `claude` and may equip a folder, and a deck that
// receives several tasks at once (a morning of starts) must not fork them all together.
let queue: Promise<void> = Promise.resolve();

/**
 * Open the conversation of a task on the deck, in `repoId`, with the opening prompt.
 *
 * Idempotent per task while one is queued or in flight. A failure is kept on the card
 * (`errors`) — never swallowed — and the launch itself puts it in the thread too.
 */
export function openDeckConversation(d: DeckTask, repoId: string): Promise<void> {
  const taskId = d.task.id;
  if (isOpening(taskId)) return queue;
  setOpening(taskId, true);
  setError(taskId, null);
  const run = async () => {
    try {
      await launchTaskConversation({
        task: launchTask(d.task, d.projectName),
        repoId,
        mode: "deck",
        opening: renderOpeningPrompt(flightDeckPrefs().openingPrompt, d, Date.now()),
      });
    } catch (e) {
      setError(taskId, e instanceof Error ? e.message : String(e));
    } finally {
      setOpening(taskId, false);
    }
  };
  queue = queue.then(run, run);
  return queue;
}

/**
 * Whether the deck tracks tasks right now, and who it tracks them for.
 *
 * Three conditions: the deck's own switch, the app's CRM switch (the TOSSE tasks view —
 * off means the app makes no CRM request at all), and a live TOSSE session. Anything else
 * and the deck shows the conversation cards it always did.
 */
export function useDeckGate(): { enabled: boolean; connected: boolean; me: string | null } {
  const tasksMode = useFlightDeckPrefs((s) => s.tasksMode);
  const crm = useDisplay((s) => s.tosseTasksView);
  const { data: connection } = useTosseConnection(crm);
  const connected = crm && connection?.connected === true;
  return { enabled: tasksMode && connected, connected, me: connection?.name ?? null };
}

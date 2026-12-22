// The task deck's two app-wide automations, mounted once and render-null (the
// `LinkedTaskSync` pattern) — they must run whatever view is open:
//
//   - DeckAutoOpenHost: a task that lands « En cours » gets its conversation, opened in the
//     project's folder with the opening prompt;
//   - DeckConversationsHost: a conversation whose task leaves « En cours » is closed, once
//     its turn is over.

import { useEffect, useRef, useState } from "react";
import {
  useTosseBriefing,
  useTosseProjectRepos,
  useTosseRepoLinks,
} from "../../../ipc/useTosse";
import { useConversationsStore, useRepos, type Conversation } from "../../../store/conversationsStore";
import { useFlightDeckPrefs } from "../../../store/flightDeckPrefs";
import { useAgentStatus } from "../../../agent/useAgentStatus";
import { isActivelyRunning } from "../../../agent/status";
import { pushInfoToast } from "../../../store/toasts";
import { resolveTaskFolder } from "../../tosse/taskFolder";
import { deckTasks, inProgressTasks, isInProgress } from "./deckModel";
import {
  capAutoOpen,
  departedConversations,
  loadSeenInProgress,
  saveSeenInProgress,
  tasksToOpen,
  type LinkSnapshot,
} from "./deckAutomation";
import { isOpening, openDeckConversation, useDeckGate } from "./deckRuntime";

export function DeckAutoOpenHost() {
  const { enabled, me } = useDeckGate();
  const autoOpen = useFlightDeckPrefs((s) => s.autoOpen);
  const scope = useFlightDeckPrefs((s) => s.scope);
  const { data: briefing } = useTosseBriefing(enabled);
  const { data: pins } = useTosseProjectRepos(enabled);
  const { data: links } = useTosseRepoLinks(enabled);
  const repos = useRepos();

  useEffect(() => {
    if (!enabled || !briefing || !pins || !links) return;
    // With no identity, "mine" cannot be told from "everyone's": opening anything now could
    // spawn the partner's tasks. Wait — the deck itself still lists them, with a note.
    if (scope === "mine" && !me) return;
    const all = deckTasks(briefing);
    const mine = inProgressTasks(all, me, scope);
    const conversations = useConversationsStore.getState().conversations;
    // "Seen" covers EVERY task in progress, not just this scope's: switching to
    // « Everyone's » must not make the partner's running tasks look like arrivals.
    const { open: arrived, seen } = tasksToOpen(
      inProgressTasks(all, null, "all").map((d) => d.task.id),
      loadSeenInProgress(),
      (id) => isOpening(id) || conversations.some((c) => c.tosseTaskId === id),
    );
    saveSeenInProgress(seen);
    const arrivedSet = new Set(arrived);
    // In the deck's order (most urgent first), so a capped burst opens the right ones.
    const open = mine.filter((d) => arrivedSet.has(d.task.id)).map((d) => d.task.id);
    if (!autoOpen) return;
    // Only where the folder is KNOWN (a pin, or a single match): guessing would open the
    // agent in the wrong repository. Otherwise the card asks — once, then it is pinned.
    const ready = open.flatMap((id) => {
      const d = mine.find((x) => x.task.id === id);
      const repoId = d ? resolveTaskFolder(pins, links, d.projectId, repos).repoId : null;
      return d && repoId ? [{ d, repoId }] : [];
    });
    const { open: now, held } = capAutoOpen(ready);
    for (const { d, repoId } of now) void openDeckConversation(d, repoId);
    if (held.length > 0) {
      pushInfoToast(
        `${ready.length} tasks started at once — opened the ${now.length} most urgent. ` +
          `The others wait on the Flight Deck with an « Open conversation » button.`,
      );
    }
  }, [enabled, briefing, pins, links, repos, me, scope, autoOpen]);

  return null;
}

function linkSnapshot(conversations: Conversation[]): Map<string, LinkSnapshot> {
  const m = new Map<string, LinkSnapshot>();
  for (const c of conversations) {
    if (c.tosseTaskId) m.set(c.id, { taskId: c.tosseTaskId, status: c.tosseTaskStatus });
  }
  return m;
}

export function DeckConversationsHost() {
  const { enabled } = useDeckGate();
  const autoClose = useFlightDeckPrefs((s) => s.autoClose);
  const active = enabled && autoClose;
  const activeRef = useRef(active);
  activeRef.current = active;
  const [pending, setPending] = useState<string[]>([]);

  useEffect(() => {
    // Baseline = the store as it is NOW: only a change observed from here on counts. The
    // copies loaded from disk carry the status last seen, so a task finished while the app
    // was closed still reads as a departure when the first CRM read re-stamps it.
    let before = linkSnapshot(useConversationsStore.getState().conversations);
    return useConversationsStore.subscribe((state) => {
      const now = linkSnapshot(state.conversations);
      const departed = departedConversations(before, now);
      before = now;
      if (departed.length > 0 && activeRef.current) {
        setPending((p) => [...new Set([...p, ...departed])]);
      }
    });
  }, []);

  return (
    <>
      {pending.map((id) => (
        <CloseWhenIdle key={id} convId={id} onSettled={() => setPending((p) => p.filter((x) => x !== id))} />
      ))}
    </>
  );
}

/**
 * Closes one conversation as soon as it is not working: the task often leaves « En cours »
 * from INSIDE the conversation (Claude marks it done at the end of a turn), and closing
 * mid-turn would cut its last words. Cancelled if the task comes back « En cours » or the
 * link goes away in the meantime.
 */
function CloseWhenIdle({ convId, onSettled }: { convId: string; onSettled: () => void }) {
  const conv = useConversationsStore((s) => s.conversations.find((c) => c.id === convId));
  const status = useAgentStatus(convId);
  // Once only: React may run this effect twice for one render (StrictMode in development),
  // and a second pass would toast a close that already happened.
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    if (!conv || conv.tosseTaskId == null || isInProgress(conv.tosseTaskStatus)) {
      done.current = true;
      onSettled();
      return;
    }
    if (isActivelyRunning(status)) return;
    const name = conv.name;
    const task = conv.tosseTaskStatus;
    done.current = true;
    useConversationsStore.getState().removeConversation(convId);
    pushInfoToast(`Closed “${name}” — its task is now « ${task} ». ⌘Z brings it back.`);
    onSettled();
  }, [conv, status, convId, onSettled]);
  return null;
}

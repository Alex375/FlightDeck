// The task deck — what the Flight Deck shows once it tracks TOSSE tasks.
//
//   In progress  every task « En cours » (yours, by default), each with ITS conversation
//                live on the card — or the reason it has none yet, and the button to open it.
//   Coming up    the tasks « À faire » whose start is near: the ones that land here next.
//   Other        the conversations no task in progress carries, as the classic cards.
//
// A task leaves "In progress" through its card's buttons (or the conversation's close):
// postponed, blocked by another task, done or deleted — see `TaskExitDialog`.

import { MACHINE } from "../../../ui/platform";
import { useCallback, useMemo, useState } from "react";
import { Ico } from "../../../ui/kit";
import { useTosseBriefing, useTosseProjectRepos, useTosseRepoLinks, useMoveDeckTask } from "../../../ipc/useTosse";
import {
  useConversationsStore,
  useRepos,
  type Conversation,
} from "../../../store/conversationsStore";
import { HORIZON_CHOICES, useFlightDeckPrefs } from "../../../store/flightDeckPrefs";
import { useSettingsUi } from "../../../store/settingsUi";
import { useDisplay } from "../../../store/display";
import { FleetReadout } from "../../../ui/FleetReadout";
import { ClientAvatar } from "../../tosse/ClientAvatar";
import { TaskLaunchProvider, useTaskLaunch } from "../../tosse/TaskLaunch";
import { launchTask } from "../../tosse/taskPrompts";
import { resolveTaskFolder } from "../../tosse/taskFolder";
import { StreamCard } from "../StreamCard";
import { ConversationDeck, useNow } from "../FlightDeck";
import {
  comingUpTasks,
  deckTasks,
  formatStart,
  inProgressTasks,
  isInProgress,
  relativeStart,
  IN_PROGRESS,
  type ComingUp,
  type DeckTask,
} from "./deckModel";
import { clearOpenError, openDeckConversation, useDeckGate, useDeckRuntime } from "./deckRuntime";
import { renderOpeningPrompt } from "./openingPrompt";
import { TaskExitDialog, type ExitPane } from "./TaskExitDialog";
import s from "./TaskDeck.module.css";

export function TaskDeck({ onOpen }: { onOpen: (id: string) => void }) {
  return (
    // The launch provider brings the folder dialog a task with no known folder needs — the
    // same one the TOSSE view uses, so "which clone does this project live in" is asked once.
    <TaskLaunchProvider onOpenConversation={onOpen}>
      <TaskDeckBody onOpen={onOpen} />
    </TaskLaunchProvider>
  );
}

function TaskDeckBody({ onOpen }: { onOpen: (id: string) => void }) {
  const { me } = useDeckGate();
  const scope = useFlightDeckPrefs((p) => p.scope);
  const horizonDays = useFlightDeckPrefs((p) => p.horizonDays);
  const setPrefs = useFlightDeckPrefs((p) => p.set);
  const showReadout = useDisplay((d) => d.fleetBannerFlightDeck);
  const openSettings = useSettingsUi((u) => u.openSettings);
  const { data: briefing, error, isLoading, refetch, isFetching } = useTosseBriefing(true);
  const now = useNow(30_000);
  const conversations = useConversationsStore((st) => st.conversations);

  const all = useMemo(() => deckTasks(briefing), [briefing]);
  const inProgress = useMemo(() => inProgressTasks(all, me, scope), [all, me, scope]);
  const coming = useMemo(() => comingUpTasks(all, me, scope, now, horizonDays), [all, me, scope, now, horizonDays]);

  // A conversation belongs to the task section when its task is on the deck right now;
  // every other one is listed below, as the classic cards.
  const deckIds = useMemo(() => new Set(inProgress.map((d) => d.task.id)), [inProgress]);
  const exclude = useCallback(
    (c: Conversation) => c.tosseTaskId != null && deckIds.has(c.tosseTaskId) && isInProgress(c.tosseTaskStatus),
    [deckIds],
  );
  const others = conversations.filter((c) => !exclude(c)).length;
  const [othersOpen, setOthersOpen] = useState(false);

  return (
    <div className="ag-page wf-col">
      {showReadout ? <FleetReadout variant="deck" /> : null}
      <div className={`ag-scroll wf-fade-b ${s.scroll}`}>
        <div className={s.bar}>
          <div className={s.scope} role="radiogroup" aria-label="Whose tasks">
            {(["mine", "all"] as const).map((v) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={scope === v}
                className={`${s.seg} ${scope === v ? s.segOn : ""}`}
                onClick={() => setPrefs({ scope: v })}
              >
                {v === "mine" ? "My tasks" : "Everyone's"}
              </button>
            ))}
          </div>
          {scope === "mine" && !me ? (
            <span className={s.note} title="TOSSE did not say who is signed in, so nothing is filtered — and nothing opens on its own.">
              <Ico name="alert" className="sm" /> Signed-in name unknown — showing every task
            </span>
          ) : null}
          <span className={s.spacer} />
          <button
            type="button"
            className="wf-icon-btn"
            title="Refresh from TOSSE"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            <Ico name="refresh" className={`sm ${isFetching ? s.spin : ""}`} />
          </button>
          <button
            type="button"
            className="wf-icon-btn"
            title="Flight Deck settings"
            onClick={() => openSettings("flightdeck")}
          >
            <Ico name="cog" className="sm" />
          </button>
        </div>

        {error && !briefing ? (
          <div className={s.problem} role="alert">
            <Ico name="alert" className="sm" />
            <span>TOSSE could not be read: {error instanceof Error ? error.message : String(error)}</span>
          </div>
        ) : null}

        <section className={s.section}>
          <h2 className={s.h}>
            <span className={s.hDot} />
            In progress
            <span className={s.count}>{inProgress.length}</span>
          </h2>
          {isLoading ? (
            <div className={s.empty}>Loading your tasks…</div>
          ) : inProgress.length === 0 ? (
            <div className={s.empty}>
              Nothing in progress. A task moved to « {IN_PROGRESS} » in TOSSE — or whose start comes — lands here
              with its own conversation.
            </div>
          ) : (
            <div className={s.grid}>
              {inProgress.map((d) => (
                <TaskCard key={d.task.id} d={d} now={now} onOpen={onOpen} />
              ))}
            </div>
          )}
        </section>

        <section className={s.section}>
          <h2 className={s.h}>
            <Ico name="clock" className="sm" />
            Coming up
            <span className={s.count}>{coming.length}</span>
            <span className={s.spacer} />
            <label className={s.horizon}>
              next
              <select
                value={horizonDays}
                onChange={(e) => setPrefs({ horizonDays: Number(e.target.value) })}
                aria-label="How far ahead"
              >
                {HORIZON_CHOICES.map((n) => (
                  <option key={n} value={n}>
                    {n === 1 ? "24 h" : `${n} days`}
                  </option>
                ))}
              </select>
            </label>
          </h2>
          {coming.length === 0 ? (
            <div className={s.empty}>No task scheduled to start in this window.</div>
          ) : (
            <div className={s.list}>
              {coming.map((c) => (
                <ComingUpRow key={c.task.id} c={c} now={now} />
              ))}
            </div>
          )}
        </section>

        {others > 0 ? (
          <section className={s.section}>
            <button type="button" className={s.hToggle} onClick={() => setOthersOpen((v) => !v)} aria-expanded={othersOpen}>
              <Ico name="chevron" className={`sm ${othersOpen ? s.chevOpen : s.chev}`} />
              Other conversations
              <span className={s.count}>{others}</span>
              <span className={s.hHint}>not on a task in progress</span>
            </button>
            {othersOpen ? <ConversationDeck onOpen={onOpen} exclude={exclude} embedded /> : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}

/** One task in progress: the task itself, and its conversation live underneath. */
function TaskCard({ d, now, onOpen }: { d: DeckTask; now: number; onOpen: (id: string) => void }) {
  const t = d.task;
  const conv = useConversationsStore((st) =>
    st.conversations
      .filter((c) => c.tosseTaskId === t.id)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0],
  );
  const repo = useConversationsStore((st) => (conv ? st.repos.find((r) => r.id === conv.repoId) : undefined));
  const [exit, setExit] = useState<ExitPane | null | undefined>(undefined);

  return (
    <div className={s.card} data-priority={t.priority ?? undefined}>
      <div className={s.cardHead}>
        <span className={s.prio} data-p={t.priority ?? ""} title={t.priority ? `Priority: ${t.priority}` : undefined} />
        <span className={s.cardTitle} title={t.title}>
          {t.title}
        </span>
      </div>
      <div className={s.meta}>
        {d.client ? (
          <span className={s.client}>
            <ClientAvatar name={d.client.name} logoUrl={d.client.logoUrl} website={d.client.website} />
            {d.client.name}
          </span>
        ) : null}
        {d.projectName ? <span className={s.project}>{d.projectName}</span> : <span className={s.project}>No project</span>}
        {t.kind ? <span className={s.tag}>{t.kind}</span> : null}
        {t.dueDate ? (
          <span className={s.tag} title="Scheduled start">
            <Ico name="clock" className="sm" /> {formatStart(t.dueDate, now)}
          </span>
        ) : null}
        {t.subtaskCount > 0 ? (
          <span className={s.tag} title="Subtasks done">
            {t.subtaskDone}/{t.subtaskCount}
          </span>
        ) : null}
      </div>

      <div className={s.actions}>
        <button type="button" className={s.act} onClick={() => setExit("postpone")} title="Back to « À faire », returns at a date and time">
          <Ico name="clock" className="sm" /> Postpone
        </button>
        <button type="button" className={s.act} onClick={() => setExit("block")} title="Back to « À faire » until another task is done">
          <Ico name="link" className="sm" /> Blocked
        </button>
        <button type="button" className={`${s.act} ${s.actDone}`} onClick={() => setExit("done")} title="Mark the task done">
          <Ico name="check" className="sm" /> Done
        </button>
        <button type="button" className={`${s.act} ${s.actIcon}`} onClick={() => setExit(null)} title="Delete the task, or ask Claude">
          More…
        </button>
      </div>

      {conv && repo ? (
        <div className={s.conv}>
          <StreamCard conv={conv} repoPath={repo.path} machineId={repo.machineId} now={now} onOpen={onOpen} sortable={false} />
        </div>
      ) : (
        <NoConversation d={d} />
      )}

      {exit !== undefined ? (
        <TaskExitDialog
          title={`Take “${t.title}” off the deck`}
          task={{ id: t.id, title: t.title, status: t.status, projectName: d.projectName }}
          convId={conv?.id ?? null}
          initialPane={exit}
          onCancel={() => setExit(undefined)}
          // The conversation closes itself once its turn is over (see DeckConversationsHost).
          onExited={() => setExit(undefined)}
        />
      ) : null}
    </div>
  );
}

/** A task in progress without a conversation: being opened, failed, or waiting for a folder. */
function NoConversation({ d }: { d: DeckTask }) {
  const id = d.task.id;
  const opening = useDeckRuntime((r) => r.opening.has(id));
  const error = useDeckRuntime((r) => r.errors[id]);
  const launch = useTaskLaunch();
  const { data: pins } = useTosseProjectRepos(true);
  const { data: links } = useTosseRepoLinks(true);
  const repos = useRepos();
  const resolution = resolveTaskFolder(pins ?? [], links, d.projectId, repos);
  const openingPrompt = useFlightDeckPrefs((p) => p.openingPrompt);

  const open = () => {
    clearOpenError(id);
    if (resolution.repoId) {
      void openDeckConversation(d, resolution.repoId);
      return;
    }
    // No known folder: the launch dialog asks for one (and remembers it for the project).
    launch?.launch(launchTask(d.task, d.projectName), d.projectId, "deck", {
      opening: renderOpeningPrompt(openingPrompt, d, Date.now()),
    });
  };

  if (opening) {
    return (
      <div className={s.noConv}>
        <span className={s.pulse} /> Opening the conversation…
      </div>
    );
  }
  return (
    <div className={s.noConv}>
      {error ? (
        <div className={s.convError} role="alert">
          <Ico name="alert" className="sm" />
          <span>{error}</span>
        </div>
      ) : (
        <span className={s.noConvText}>
          {resolution.repoId
            ? "No conversation yet."
            : d.projectId
              ? `No conversation yet — this project's folder is not known on this ${MACHINE}.`
              : "No conversation yet — this task belongs to no project."}
        </span>
      )}
      <button type="button" className={s.openBtn} onClick={open}>
        <Ico name="chat" className="sm" /> {error ? "Retry" : resolution.repoId ? "Open conversation" : "Choose a folder…"}
      </button>
    </div>
  );
}

/** One task coming up: when it starts, what it is, and « Start now ». */
function ComingUpRow({ c, now }: { c: ComingUp; now: number }) {
  const move = useMoveDeckTask();
  const [error, setError] = useState<string | null>(null);
  const [exit, setExit] = useState(false);
  return (
    <div className={`${s.row} ${c.due ? s.rowDue : ""}`}>
      <span className={s.when} title={c.task.dueDate ?? undefined}>
        <span className={s.whenAbs}>{formatStart(c.task.dueDate!, now)}</span>
        <span className={s.whenRel}>{c.due ? "waiting to start" : relativeStart(c.startsAt, now)}</span>
      </span>
      <span className={s.rowMain}>
        <span className={s.rowTitle} title={c.task.title}>
          {c.task.title}
        </span>
        <span className={s.rowMeta}>
          {c.client ? `${c.client.name} · ` : ""}
          {c.projectName ?? "No project"}
          {c.task.priority ? ` · ${c.task.priority}` : ""}
        </span>
        {error ? <span className={s.rowError}>{error}</span> : null}
      </span>
      <button
        type="button"
        className={s.act}
        title="Change its start, block it on another task, or close it"
        onClick={() => setExit(true)}
      >
        <Ico name="clock" className="sm" /> Reschedule
      </button>
      <button
        type="button"
        className={s.act}
        disabled={move.isPending}
        title="Move it to « En cours » now — it lands on the deck with its conversation"
        onClick={() => {
          setError(null);
          move.mutate(
            { taskId: c.task.id, status: IN_PROGRESS, title: c.task.title },
            { onError: (e) => setError(e instanceof Error ? e.message : String(e)) },
          );
        }}
      >
        <Ico name="play" className="sm" /> {move.isPending ? "Starting…" : "Start now"}
      </button>
      {exit ? (
        <TaskExitDialog
          title={`Reschedule “${c.task.title}”`}
          task={{ id: c.task.id, title: c.task.title, status: c.task.status, projectName: c.projectName }}
          convId={null}
          initialPane="postpone"
          onCancel={() => setExit(false)}
          onExited={() => setExit(false)}
        />
      ) : null}
    </div>
  );
}

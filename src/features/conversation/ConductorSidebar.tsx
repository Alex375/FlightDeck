import { useEffect, useRef, useState } from "react";
import { chooseFolder } from "../folders/chooseFolder";
import { Splitter } from "../editor/Splitter";
import { useSidebar } from "../../store/sidebar";
import { TosseMark } from "../../ui/TosseMark";
import {
  acknowledgeConversation,
  convMachineId,
  createConversationInFolder,
  createConversationInRepo,
  repoName,
  useActiveConversationId,
  useConversationsByRepo,
  useConversationsStore,
  useMachines,
  type Conversation,
  type Machine,
  type Repo,
} from "../../store/conversationsStore";
import { ideBlockedReason, openRepoInIde } from "../ide/openInIde";
import { useAppErrors } from "../../store/appErrors";
import { RemoteFolderDialog } from "../folders/FolderBrowser";
import { useAgentStatus } from "../../agent/useAgentStatus";
import { useBackgroundWorkSince, useRunningTaskCount } from "../../store/backgroundTasksStore";
import {
  isActivelyRunning,
  isDismissable,
  railState,
  type AgentStatus,
} from "../../agent/status";
import { useConversationStore } from "../../store/conversationStore";
import { rowTiming } from "../../agent/rowTiming";
import { rowRunClock } from "../../agent/runClock";
import { fmtFrozenElapsed, useLiveElapsed } from "../../ui/liveElapsed";
import { useShallow } from "zustand/react/shallow";
import { useSettingsUi } from "../../store/settingsUi";
import { TosseRepoBadge } from "../tosse/TosseRepoBadge";
import { RemoteRepoMark } from "../machines/RemoteRepoMark";
import { useSidebarFold, useRepoCollapsed } from "../../store/sidebarFold";
import { useDisplay } from "../../store/display";
import { FleetReadout } from "../../ui/FleetReadout";
import { Ico, Menu, MenuItem, MenuLabel } from "../../ui/kit";
import { ActivityOrb } from "../../ui/orbs/ActivityOrb";
import { IDLE_STATE } from "../../ui/orbs/orbMotion";
import { useBackgroundOrbStateOf, useOrbStateOf } from "../../ui/orbs/useOrbStateOf";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { releaseEditableFocus } from "../../ui/shortcuts";
import { DeleteConversationDialog } from "./DeleteConversationDialog";
import { atWorkOnServerUnseen, deleteReasonFor } from "./deleteGuard";
import { remoteStreamMarks } from "../../store/remoteStreams";
import { WorktreeBadge } from "../git/WorktreeBadge";
import { useWorktreeUi } from "../git/worktreeUiStore";
import { useExtensionsUi } from "../extensions/extensionsUiStore";
import { useHistoryUi } from "../history/historyUiStore";
import { DndContext } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { useSurfaceOrderDnd, orderCollisionDetection, guardReorderClick, type DragData } from "../../ui/orderDnd";
import { chordLabel, MACHINE, PLUS_SIGN } from "../../ui/platform";
import { LinkDownMark } from "../machines/LinkDownMark";

/** The live counter on a working row (tinted-pill style). Its own leaf: the shared clock
 *  re-renders this <span>, never the row. A frozen counter is plain text, so it needs no
 *  clock at all and is rendered inline by {@link RowLive}. */
function RowTimer({ startedAt }: { startedAt: number }) {
  const label = useLiveElapsed(startedAt);
  if (!label) return null;
  return <span className="cv-sess-time">{label}</span>;
}

/** The working row's activity orb, in the shape of what its agent is doing — the same channel as
 *  the thread's and the card's, so all three morph together. Once the turn is over and only
 *  background work runs (`backgrounding`), the shape of THAT work instead — the one its bar
 *  above the composer shows (sub-agent / workflow → weaving, shell / monitor → connecting): the
 *  main thread is idle, so its own activity would read a meaningless "thinking". Its own leaf:
 *  the shape selectors re-render this canvas only, never the row. */
function LiveRowOrb({ convId, backgrounding }: { convId: string; backgrounding: boolean }) {
  const activity = useOrbStateOf(convId);
  const background = useBackgroundOrbStateOf(convId);
  const state = backgrounding ? (background ?? activity) : activity;
  return <ActivityOrb channel={convId} state={state} tone="--wf-run" display={16} />;
}

/** The row's second line: the activity orb + the time. Moving and ticking while the agent
 *  works; once it stopped on a state that wants the user ("it ran this long, then stopped
 *  here") the orb morphs into the slow resting ring (dimmed) and the time freezes; absent on the
 *  two calm states. */
function RowLive({ convId, status }: { convId: string; status: AgentStatus }) {
  const showTime = useDisplay((d) => d.sidebarRowTimer);
  const backgroundSince = useBackgroundWorkSince(convId);
  const clock = useConversationStore(
    useShallow((s) => {
      const e = s.sessions[convId];
      return e
        ? {
            turnStartedAt: e.turnStartedAt,
            lastTurnStartedAt: e.lastTurnStartedAt,
            lastTurnEndedAt: e.lastTurnEndedAt,
            awaitingSince: e.awaitingSince,
            ...rowRunClock(e.runClock),
          }
        : undefined;
    }),
  );
  const timing = rowTiming(status, clock && { ...clock, backgroundSince });
  if (timing.mode === "none") return null;
  const live = timing.mode === "live";
  return (
    <span className={"cv-sess-live" + (live ? "" : " paused")}>
      {live ? (
        <LiveRowOrb convId={convId} backgrounding={status.kind === "backgrounding"} />
      ) : (
        // Stopped on a state: the orb turns into the resting ring, breathing slowly — alive,
        // not working (a frozen cloud of the last shape read as broken).
        <ActivityOrb channel={convId} state={IDLE_STATE} tone="--wf-run" display={16} idle />
      )}
      {showTime && live ? <RowTimer startedAt={timing.startedAt} /> : null}
      {showTime && !live && timing.elapsedMs != null ? (
        <span className="cv-sess-time">{fmtFrozenElapsed(timing.elapsedMs)}</span>
      ) : null}
    </span>
  );
}

/** The glyph at the end of a row that is waiting on the user but CANNOT be marked as seen:
 *  a question mark for a questionnaire, a key for a permission prompt. Not a button — it
 *  says "this one needs an answer, in the conversation", where the other states offer ✓. */
function RowAskGlyph({ status }: { status: AgentStatus }) {
  const form = status.kind === "needInput" && status.via === "questionnaire";
  const permission = status.kind === "needIntervention";
  if (!form && !permission) return null;
  return (
    <span
      className="cv-sess-ask"
      title={form ? "Questions to answer in the conversation" : "Permission to answer in the conversation"}
      aria-hidden="true"
    >
      <Ico name={form ? "ask" : "key"} className="sm" />
    </span>
  );
}

/** The state in words, for assistive tech: the tinted-pill rows carry it as colour only. */
function statusWords(s: AgentStatus): string {
  switch (s.kind) {
    case "running":
      return "running";
    case "backgrounding":
      return "working in the background";
    case "needInput":
      return "waiting for your reply";
    case "needIntervention":
      return "waiting for your permission";
    case "error":
      return "error";
    case "review":
      return "ready for review";
    case "idle":
      return "idle";
    case "off":
      return "stopped";
  }
}

function ConvRow({ conv, active }: { conv: Conversation; active: boolean }) {
  // Rich status keyed by the conversation's stable id (the message store routes
  // live events back to it). Drives the dot colour, the whole-row highlight, and
  // the "Seen" acknowledge button.
  const status = useAgentStatus(conv.id);
  // Raw count of running background tools for this conversation. We gate the delete
  // confirm on this DIRECTLY (not just `isActivelyRunning(status)`), because a running
  // background task can be masked by a higher-priority derived kind: when the last
  // turn is unseen, deriveAgentStatus reports `review`/`error`/`needInput` even while
  // background work is live (see status.ts + status.test.ts). Reading the count avoids
  // the friction-free × silently killing that live work.
  const runningBgTasks = useRunningTaskCount(conv.id);
  // The state IS the row's colour — no leading dot. `pill` reuses the importance
  // classifier (the same five loud states); the two calm ones stay plain, `off` a
  // touch dimmer than `idle`.
  const pill = railState(status);
  const rowState = {
    "data-pill": pill ?? undefined,
    "data-calm": pill ? undefined : status.kind === "off" ? "off" : "idle",
    // A blue review row while background work still runs (the "re-alert on background Bash"
    // finish edge): it keeps its blue, plus the green row's violet wash on its right end —
    // "worth a look, AND something still runs behind it". Read from the raw count, since the
    // derived `review` carries none.
    "data-bgrun": pill === "review" && runningBgTasks > 0 ? "" : undefined,
  };
  const select = useConversationsStore((s) => s.selectConversation);
  const rename = useConversationsStore((s) => s.renameConversation);
  const removeConversation = useConversationsStore((s) => s.removeConversation);
  // Every delete here is a click (the × or the dialog's confirm): free ⌘Z for its undo.
  const remove = (id: string) => {
    releaseEditableFocus();
    removeConversation(id);
  };
  const [editing, setEditing] = useState(false);
  // Only when the conversation is actively running (turn in flight / background
  // tools) does the friction-free × ask first — deleting then kills live work.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [draft, setDraft] = useState(conv.name);
  // Both Enter/blur commit and Escape cancel unmount the input, which fires a
  // trailing `onBlur`. This latch makes the commit run exactly once and lets
  // Escape suppress it entirely (so a cancel never writes the edited draft).
  const settled = useRef(false);

  // The WHOLE row is the drag surface (no grip): `listeners` go on the row root below.
  // A small activation distance (see useSurfaceOrderDnd) keeps a plain click selecting;
  // `guardReorderClick` swallows the click that follows a real drag. The row moves via
  // transform while dragging.
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: conv.id,
    data: { kind: "conv", repoId: conv.repoId } satisfies DragData,
  });
  const dragStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : undefined,
    // Above the tinted-pill rows, which sit at z-index 1 so their halo isn't clipped.
    zIndex: isDragging ? 2 : undefined,
  };

  // "Busy" for delete-safety: a turn in flight OR any background work still running — OR, on a
  // server, a run this Mac last saw going and has no session for (the × stops it there).
  const onServer = useConversationsStore((s) => convMachineId(s, conv.id) !== null);
  const busyForDelete =
    isActivelyRunning(status) ||
    runningBgTasks > 0 ||
    atWorkOnServerUnseen(conv, onServer, remoteStreamMarks()[conv.id]);
  // …plus the TOSSE side: a conversation carrying a live task earns the same question.
  // One shared predicate with the Flight Deck card, so the two can't disagree.
  const warnOnLinkedTask = useDisplay((d) => d.tosseTaskDeleteWarning);
  const deleteAsk = deleteReasonFor(conv, busyForDelete, warnOnLinkedTask);
  // If the reason evaporates while the confirm is open (the run settled, the task moved
  // on), its copy is stale and no confirm is warranted anymore — close it, and the ×
  // goes back to friction-free. Guarded on `confirmingDelete` so it's a no-op otherwise.
  useEffect(() => {
    if (confirmingDelete && !deleteAsk) setConfirmingDelete(false);
  }, [confirmingDelete, deleteAsk]);

  function startEdit() {
    settled.current = false;
    setDraft(conv.name);
    setEditing(true);
  }
  function commitEdit() {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    rename(conv.id, draft); // the store ignores a blank or unchanged title
  }
  function cancelEdit() {
    settled.current = true; // suppress the trailing blur-commit
    setEditing(false);
  }

  if (editing) {
    return (
      <div
        ref={setNodeRef}
        style={dragStyle}
        className={"cv-sess-row" + (active ? " on" : "")}
        {...rowState}
      >
        <span className="cv-sess" style={{ cursor: "default" }}>
          <input
            className="cv-sess-edit"
            value={draft}
            autoFocus
            onFocus={(e) => e.target.select()}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitEdit();
              else if (e.key === "Escape") cancelEdit();
            }}
            onBlur={commitEdit}
          />
        </span>
      </div>
    );
  }

  return (
    <div
      ref={setNodeRef}
      style={dragStyle}
      className={"cv-sess-row cv-draggable" + (active ? " on" : "")}
      {...rowState}
      {...listeners}
      onClickCapture={guardReorderClick}
    >
      <button
        type="button"
        className="cv-sess"
        onClick={() => select(conv.id)}
        onDoubleClick={startEdit}
        aria-label={`${conv.name} — ${statusWords(status)}`}
      >
        <span className="cv-sess-main">
          {/* Keyed by the name so an incoming auto-title (applyAutoTitle) REMOUNTS this
              node instead of mutating its text in place. WebKit fails to repaint a
              text-overflow:ellipsis box when only its text content changes at an identical
              box size — old and new glyphs superimpose (the "ghost title" that only a
              sidebar resize cleared). A fresh node gets a clean paint region. Repo titles
              never change, which is why they never ghosted. */}
          <span key={conv.name} className="cv-sess-n">{conv.name}</span>
          {/* The agent's activity orb + the time: ticking while it works,
              frozen once it stopped on a state, gone when it is calm again. Nothing
              else — the state itself is the pill colour. */}
          <RowLive convId={conv.id} status={status} />
        </span>
      </button>
      <WorktreeBadge conv={conv} />
      {/* A remote conversation whose link is down — running or not, the row says so (the
          thread's own line, in its tooltip). */}
      <LinkDownMark convId={conv.id} className="cv-sess-link" />
      {/* Where ✓ cannot apply (a questionnaire / a permission is answered in the thread,
          not dismissed), the row still says so — with a glyph, not a button. */}
      <RowAskGlyph status={status} />
      {isDismissable(status) ? (
        <button
          type="button"
          className="cv-sess-seen"
          title="Mark as seen"
          aria-label="Mark as seen"
          onClick={(e) => {
            e.stopPropagation();
            acknowledgeConversation(conv.id);
          }}
        >
          <Ico name="check" className="sm" />
        </button>
      ) : null}
      {/* Friction-free delete: one click removes the conversation immediately, no
          confirm dialog. It's reversible with ⌘Z (undoRemoveConversation) — the on-disk
          transcript is never touched, so nothing is truly lost. Mirrors the "Seen" button
          (cv-sess-seen) — revealed on row hover, danger-tinted. The × is the row's only
          inline affordance: rename is double-click on the name (startEdit).
          EXCEPTION: while the conversation is actively running (turn in flight or
          background tools), the click opens a confirm first — deleting then stops the
          live session and can drop unfinished work (⌘Z restores the conversation but
          not the killed run). Idle/settled conversations keep the one-click delete. */}
      <button
        type="button"
        className="cv-sess-del"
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
      {confirmingDelete && deleteAsk ? (
        <DeleteConversationDialog
          conv={conv}
          reason={deleteAsk}
          // Already in the conversation view: selecting the row is all it takes for the
          // task panel the dialog then opens to be on screen.
          onShowConversation={select}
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

/** Choose a folder on this Mac, then start a conversation in it. */
async function newConversationInPickedFolder() {
  const path = await chooseFolder({
    title: `New conversation on this ${MACHINE}`,
    hint: "Choose the folder it works in",
    confirmLabel: "Open here",
    targetLabel: "Starts in",
  });
  if (path) void createConversationInFolder(path);
}

/** One repo swimlane in the sidebar. Single-line header: collapse chevron + repo title,
 *  which flexes to run the full width up to the ALWAYS-visible new-conversation (+) button
 *  pinned at the right. Hovering the header slides in the secondary tools (worktrees,
 *  extensions) between the title and the +, at which point the title truncates to make room.
 *  So at rest the name reaches the right edge; the extra tools only appear on demand. The
 *  collapsed state is per-repo and persisted (see sidebarFold). */
function RepoGroup({
  repo,
  items,
  activeId,
}: {
  repo: Repo;
  items: Conversation[];
  activeId: string | null;
}) {
  const collapsed = useRepoCollapsed(repo.id);
  const ideEnabled = useDisplay((s) => s.ideView);
  const ideBlocked = ideBlockedReason(repo);
  const toggleFold = useSidebarFold((s) => s.toggle);
  const openManager = useWorktreeUi((s) => s.openManager);
  const openExtensions = useExtensionsUi((s) => s.openManager);
  const removeRepo = useConversationsStore((s) => s.removeRepo);
  const [confirming, setConfirming] = useState(false);

  // Whole header is the drag surface for reordering repositories (no grip). `listeners`
  // + the click guard go on the header row below; the group moves via transform.
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: repo.id,
    data: { kind: "repo" } satisfies DragData,
  });
  const dragStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : undefined,
  };

  return (
    <div ref={setNodeRef} style={dragStyle} className={"cv-repo" + (collapsed ? " collapsed" : "")}>
      <div className="cv-repo-h cv-draggable" {...listeners} onClickCapture={guardReorderClick}>
        {/* Chevron + title — the collapse toggle. Flexes to fill all the space the buttons
            leave, so at rest the name runs right up to the + at the edge. */}
        <button
          type="button"
          className="cv-repo-title"
          title={collapsed ? "Expand this repository" : "Collapse this repository"}
          aria-label={collapsed ? "Expand this repository" : "Collapse this repository"}
          aria-expanded={!collapsed}
          onClick={() => toggleFold(repo.id)}
        >
          <Ico name="chev" className="sm cv-repo-fold-chev" />
          <span className="cv-repo-n">{repoName(repo.path)}</span>
        </button>
        {/* Which machine this folder lives on — globe + server name, always visible, and
            nothing at all for a local folder. Sits OUTSIDE the title button (no button
            inside a button) and right after the name, so "where does this run?" is read
            with the name rather than hunted for. */}
        <RemoteRepoMark machineId={repo.machineId} />
        {/* TOSSE — renders nothing unless the CRM is connected. Solid and always visible
            when this folder maps to a repository there; otherwise it behaves like the
            secondary tools below (revealed on hover) and offers to associate it by hand. */}
        <TosseRepoBadge repoId={repo.id} />
        {/* Worktrees + extensions — revealed only on header hover (0-width at rest). */}
        <button
          type="button"
          className="cv-repo-act cv-repo-reveal"
          title="Open this repository's worktrees"
          onClick={() => openManager(repo.id)}
        >
          <Ico name="branch" className="sm" />
        </button>
        <button
          type="button"
          className="cv-repo-act cv-repo-reveal"
          title="This repository's extensions — MCP, plugins, skills, sub-agents"
          onClick={() =>
            openExtensions({
              kind: "project",
              // The repo button is Claude-oriented; the repo-level segmented Claude|Codex
              // view is a later, Armand-scoped iteration. A Codex conversation shows its
              // extensions via the composer chip instead.
              backend: "claude",
              path: repo.path,
              title: repoName(repo.path),
              session: null,
              machineId: repo.machineId ?? null,
            })
          }
        >
          <Ico name="layers" className="sm" />
        </button>
        {/* Open the folder in the IDE view — explorer, editor, terminals and this
            repository's conversations docked under them. Refused WITH the reason for a
            remote repository (the IDE reads this Mac's disk). ⚠️ `aria-disabled`, not
            `disabled`: a disabled button takes no pointer events, so its tooltip — the
            reason — would never render. It stays hoverable, and the click says why. */}
        {ideEnabled ? (
          <button
            type="button"
            className="cv-repo-act cv-repo-reveal"
            title={ideBlocked ?? "Open this repository in the IDE"}
            aria-label="Open in IDE"
            aria-disabled={ideBlocked ? true : undefined}
            onClick={() => {
              if (ideBlocked) {
                useAppErrors.getState().pushError("Can't open this repository in the IDE", ideBlocked);
                return;
              }
              openRepoInIde(repo);
            }}
          >
            <Ico name="ide" className="sm" />
          </button>
        ) : null}
        {/* Delete the whole repo section — revealed on hover like the other secondary tools,
            but danger-tinted and gated behind a confirm. Unlike the per-conversation × (which
            is friction-free and ⌘Z-undoable), removing a repo drops every conversation under it
            and is NOT undoable, so it takes a deliberate confirmation. */}
        <button
          type="button"
          className="cv-repo-act cv-repo-reveal cv-repo-del"
          title="Remove this repository from Flight Deck"
          aria-label="Remove this repository"
          onClick={() => setConfirming(true)}
        >
          <Ico name="trash" className="sm" />
        </button>
        {/* New conversation (+) — always visible, pinned at the right edge. Creates a
            (Claude-default) conversation; the BACKEND is chosen afterwards in the
            composer's model picker (picking a Codex model ⇒ a Codex conversation),
            which replaced the old Claude/Codex "+" menu. Backend stays fixed at the
            first message. */}
        <button
          type="button"
          className="cv-repo-act"
          title="New conversation in this repository"
          onClick={() => void createConversationInRepo(repo.id)}
        >
          <Ico name="plus" className="sm" />
        </button>
      </div>
      <ConfirmDialog
        open={confirming}
        danger
        title={`Remove "${repoName(repo.path)}"?`}
        confirmLabel="Remove repository"
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          removeRepo(repo.id);
        }}
      >
        {items.length === 0
          ? "This repository will be removed from the sidebar. "
          : items.length === 1
            ? "This repository and its conversation will be removed from the sidebar. "
            : `This repository and its ${items.length} conversations will be removed from the sidebar. `}
        The folder and the on-disk transcripts are left untouched. Unlike deleting a
        conversation, this action cannot be undone ({chordLabel("⌘Z")}).
      </ConfirmDialog>
      {collapsed ? null : items.length === 0 ? (
        <div className="cv-repo-empty">No conversations</div>
      ) : (
        <SortableContext items={items.map((c) => c.id)} strategy={verticalListSortingStrategy}>
          {items.map((c) => <ConvRow key={c.id} conv={c} active={c.id === activeId} />)}
        </SortableContext>
      )}
    </div>
  );
}

export function ConductorSidebar() {
  // Repo-grouped conversations — recency-ordered, or the user's manual drag order when
  // the "auto reorder" toggles are off (see useConversationsByRepo). `useSurfaceOrderDnd`
  // wraps them with the drag wiring; `groups` is what to render (an ephemeral recency-mode
  // drag override falls back to the automatic order on the next change).
  const { displayGroups: groups, sensors, onDragStart, onDragEnd, onDragCancel } =
    useSurfaceOrderDnd("sidebar", useConversationsByRepo());
  const activeId = useActiveConversationId();
  const openHistory = useHistoryUi((s) => s.openPanel);
  const openSettings = useSettingsUi((s) => s.openSettings);
  const showFleet = useDisplay((s) => s.fleetBannerConversation);
  // Paired remote servers → the "+ new conversation" flow can start a folder on one of
  // them, not just on this Mac.
  const machines = useMachines();
  const [remoteDialogMachine, setRemoteDialogMachine] = useState<Machine | null>(null);

  // Resizable width, persisted (localStorage). The grip is an absolute handle on the
  // right edge (reusing the editor's Splitter for pointer-capture + hover accent), so
  // resizing stays self-contained here — the parent flex row is untouched.
  const width = useSidebar((s) => s.width);
  const setWidth = useSidebar((s) => s.setWidth);
  const rootRef = useRef<HTMLDivElement>(null);
  const onResize = (clientX: number) => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return;
    setWidth(clientX - rect.left);
  };

  return (
    <div
      ref={rootRef}
      className="wf-col cv-side"
      style={{
        width,
        flex: `0 0 ${width}px`,
        position: "relative",
        borderRight: "1px solid var(--wf-line)",
        background: "var(--wf-bg-2)",
      }}
    >
      <div className="cv-side-h">
        <span className="wf-row" style={{ gap: 8 }}>
          <TosseMark className="cv-brand-mark" />
          <span className="wf-hi" style={{ fontWeight: 600 }}>
            Flight Deck
          </span>
        </span>
        <Menu
          align="right"
          trigger={
            <button className="wf-icon-btn" title="New conversation">
              <Ico name="plus" className="sm" />
            </button>
          }
        >
          <MenuLabel>New conversation in…</MenuLabel>
          {groups.map(({ repo: r }) => (
            <MenuItem key={r.id} icon="folder" onClick={() => void createConversationInRepo(r.id)}>
              {repoName(r.path)}
            </MenuItem>
          ))}
          {machines.length === 0 ? (
            <MenuItem icon="plus" onClick={() => void newConversationInPickedFolder()}>
              Add a folder…
            </MenuItem>
          ) : (
            <>
              <MenuLabel>Add a folder on…</MenuLabel>
              <MenuItem icon="plus" onClick={() => void newConversationInPickedFolder()}>
                This {MACHINE}…
              </MenuItem>
              {machines.map((m) => (
                <MenuItem key={m.id} icon="server" onClick={() => setRemoteDialogMachine(m)}>
                  {m.label}…
                </MenuItem>
              ))}
            </>
          )}
        </Menu>
        {remoteDialogMachine && (
          <RemoteFolderDialog
            machine={remoteDialogMachine}
            onClose={() => setRemoteDialogMachine(null)}
            onOpen={(path) => {
              const store = useConversationsStore.getState();
              const repo = store.addRemoteRepo(remoteDialogMachine.id, path);
              const id = createConversationInRepo(repo.id, "claude");
              store.selectConversation(id);
              setRemoteDialogMachine(null);
            }}
          />
        )}
      </div>

      <button
        type="button"
        className="cv-search"
        title="Search the conversation history (entire disk)"
        onClick={() => openHistory()}
      >
        <Ico name="search" className="sm" />
        <span className="wf-xmuted" style={{ fontSize: 12 }}>
          History
        </span>
      </button>

      <div className="cv-sess-scroll">
        {groups.length === 0 ? (
          <div style={{ padding: "20px 12px", color: "var(--wf-tx-lo)", fontSize: 12, lineHeight: 1.6 }}>
            No repositories. Click <span className="wf-hi">{PLUS_SIGN}</span> to open a folder.
          </div>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={orderCollisionDetection}
            modifiers={[restrictToVerticalAxis]}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onDragCancel={onDragCancel}
          >
            <SortableContext
              items={groups.map((g) => g.repo.id)}
              strategy={verticalListSortingStrategy}
            >
              {groups.map(({ repo, conversations: items }) => (
                <RepoGroup key={repo.id} repo={repo} items={items} activeId={activeId} />
              ))}
            </SortableContext>
          </DndContext>
        )}
      </div>

      {/* Compact whole-fleet readout, pinned just above the Settings footer. Counts
          span every conversation (not just this repo), so it matches the FlightDeck
          bar. Hidden via Settings → General (independent of the FlightDeck toggle). */}
      {showFleet ? <FleetReadout variant="sidebar" /> : null}

      <button
        type="button"
        className="cv-side-foot"
        onClick={() => openSettings()}
        style={{
          background: "transparent",
          borderLeft: 0,
          borderRight: 0,
          borderBottom: 0,
          width: "100%",
          cursor: "pointer",
          textAlign: "left",
          font: "inherit",
        }}
      >
        <Ico name="cog" className="sm" />
        <span className="wf-muted" style={{ fontSize: 12 }}>
          Settings
        </span>
      </button>

      {/* The panel itself is mounted GLOBALLY (App.tsx), not here: this button only opens
          it. Mounted here, ⌘, flipped the store from the Flight Deck or the TOSSE view but
          rendered nothing — the shortcut its own catalogue lists as global was dead in two
          views out of three, and left `open: true` stuck with no way to clear it. */}

      {/* Drag handle on the right edge — resizes the sidebar, width persisted. */}
      <div className="cv-side-grip">
        <Splitter axis="x" onMove={onResize} />
      </div>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { ConductorConversation } from "./features/conversation/ConductorConversation";
import { OpenInTerminalButton } from "./features/conversation/OpenInTerminalButton";
import { TerminalToggle } from "./features/conversation/TerminalToggle";
import { StreamControl } from "./features/conversation/StreamControl";
import { WorktreeIndicator } from "./features/git/WorktreeIndicator";
import { WorktreeManager } from "./features/git/WorktreeManager";
import { GitToggle } from "./features/git/GitToggle";
import { EditorToggle } from "./features/editor/EditorToggle";
import { FlightDeck } from "./features/flightdeck/FlightDeck";
import { FlightDeckReplyModal } from "./features/flightdeck/FlightDeckReplyModal";
import { useFlightdeckModal } from "./features/flightdeck/flightdeckModalStore";
import { CaffeinateHost } from "./features/power/CaffeinateHost";
import { PromptSuggestionPauseHost } from "./features/conversation/PromptSuggestionPauseHost";
import { MachineHealthHost } from "./features/machines/MachineHealthHost";
import { AutoAccountSwitchHost } from "./features/settings/AutoAccountSwitchHost";
import { ClaudeAccountApplyHost } from "./features/settings/ClaudeAccountApplyHost";
import { ZoomHost } from "./ui/ZoomHost";
import { WorkflowWatchHost } from "./features/conversation/WorkflowWatchHost";
import { FileDropHost } from "./features/conversation/FileDropHost";
import { ExtensionsManager } from "./features/extensions/ExtensionsManager";
import { TosseRepoCard } from "./features/tosse/TosseRepoCard";
import { TosseView } from "./features/tosse/TosseView";
import { TosseLiveHost } from "./features/tosse/TosseLiveHost";
import { TosseTaskChip } from "./features/tosse/TosseTaskChip";
import { LinkedTaskSync } from "./features/tosse/LinkedTaskSync";
import { DeckAutoOpenHost, DeckConversationsHost } from "./features/flightdeck/tasks/DeckHosts";
import { useTosseAvailable } from "./ipc/useTosse";
import { ConversationPanelToggle } from "./features/conversation/ConversationPanelToggle";
import { HistoryPanel } from "./features/history/HistoryPanel";
import { useHistoryUi } from "./features/history/historyUiStore";
import { IdeView } from "./features/ide/IdeView";
import { OpenInIdeButton } from "./features/ide/OpenInIdeButton";
import { runIdeAction } from "./features/ide/ideActions";
import { useActiveWorkspace, useIdeStore, workspaceLabel } from "./features/ide/ideStore";
import { SettingsPanel } from "./features/settings/SettingsPanel";
import { useEditorStore } from "./features/editor/editorStore";
import { UltraCodeBlast } from "./features/conversation/UltraCodeBlast";
import { UpdateBanner } from "./features/settings/UpdateBanner";
import { ClaudeCliBanner } from "./features/settings/ClaudeCliBanner";
import { AppErrorBanner } from "./ui/AppErrorBanner";
import { ToastHost } from "./ui/ToastHost";
import { FolderChooserHost } from "./features/folders/FolderChooserHost";
import { useThreadJump } from "./store/threadJump";
import { sessionListenersReady, useGlobalSessionEvents } from "./ipc/useGlobalSessionEvents";
import { AppControlHost } from "./agent/AppControlHost";
import { VoiceHost } from "./voice/VoiceHost";
import { startUpdaterAutoCheck } from "./store/updater";
import { startRemoteResume } from "./agent/remoteResume";
import { startClaudeCliAutoCheck } from "./store/claudeCliUpdate";
import { loadPlatformLimits } from "./store/platformLimits";
import { chordLabel } from "./ui/platform";
import { initNotifications } from "./notifications/notify";
import { primeAudioUnlock } from "./notifications/sound";
import {
  bootConversations,
  recoverLiveSessions,
  useActiveConversationId,
  useConversationRepo,
  useConversations,
  useConversationsStore,
} from "./store/conversationsStore";
import { useDisplay } from "./store/display";
import { useNotifications } from "./store/notifications";
import { useSettingsUi } from "./store/settingsUi";
import { NavBtn, Win } from "./ui/kit";
import { SystemTray } from "./ui/SystemTray";
import { useWidgetOn } from "./store/sidePanelWidgetsStore";
import { runAppAction } from "./ui/appActions";
import { routeFind } from "./features/find/findStore";
import { seedFromSelection } from "./features/find/findQuery";
import { GlobalSearchPanel } from "./features/search/GlobalSearchPanel";
import { pushInfoToast } from "./store/toasts";
import {
  ACTION_BINDINGS,
  isEditableTarget,
  isFindChord,
  isSettingsChord,
  isSoundToggleChord,
  isUndoChord,
  matchChord,
  viewForShortcut,
  type View,
} from "./ui/shortcuts";
import { frameEdit, monacoEdit, nativeEdit, runEditMenu } from "./ui/editMenu";
import { events } from "./ipc/client";

export default function App() {
  useGlobalSessionEvents();
  const [view, setView] = useState<View>("conversation");
  const conversations = useConversations();
  const activeId = useActiveConversationId();
  const active = conversations.find((c) => c.id === activeId) ?? null;
  const activeRepo = useConversationRepo(activeId);
  const booted = useRef(false);
  // Live mirror of the current view, read inside the (deps-light) keydown handler so
  // conversation-scoped shortcuts (⌘B/⌘J/…) can tell whether we're on the deck without
  // re-subscribing the listener on every view change.
  const viewRef = useRef(view);
  viewRef.current = view;

  // The reply modal lives ONLY on the Flight Deck. Switch views through `changeView`
  // so leaving the deck dismisses it SYNCHRONOUSLY (not in a post-render effect): the
  // modal store's convId stays consistent with the view at all times, so an async
  // agent notification landing mid-transition can never read a stale "watched" conv
  // (see notify.ts). It also keeps the same conversation from being mounted twice
  // (modal + full view) at once.
  const closeReplyModal = useFlightdeckModal((s) => s.close);

  // Settings is mounted here rather than in the sidebar, so ⌘, works from every view.
  const settingsOpen = useSettingsUi((s) => s.open);
  const closeSettings = useSettingsUi((s) => s.closeSettings);

  // The TOSSE tab is CONDITIONAL — it exists only while signed in to the CRM (and while the
  // display preference keeps it on). Signed out we show no tab at all rather than an empty
  // shell, which is the whole point: the app is fully usable without TOSSE. Passing the
  // preference as `enabled` means switching the feature off costs nothing either — the
  // status query never runs.
  const tosseAvailable = useTosseAvailable();
  // With the conversation side panel on, the header carries ACTIONS only: the task chip,
  // the worktree indicator and the stream control move into the panel.
  const sidePanel = useDisplay((s) => s.conversationSidePanel);
  // …each only while its panel widget is shown: a widget switched off in the panel gives its
  // header home back, so hiding it never makes the task, the worktree or the stream unreachable.
  // (Hooks first, then the `&&`: a short-circuit would make the hook call conditional.)
  const taskWidget = useWidgetOn("task");
  const worktreeWidget = useWidgetOn("worktree");
  const streamWidget = useWidgetOn("stream");
  const taskInPanel = sidePanel && taskWidget;
  const worktreeInPanel = sidePanel && worktreeWidget;
  const streamInPanel = sidePanel && streamWidget;
  const titleBarMotion = useDisplay((s) => s.titleBarAnimations);

  // The IDE tab is conditional too, on its display preference alone (Settings → General →
  // Display). Off → no tab, no "Open in IDE" entry points, and the view is never mounted.
  const ideAvailable = useDisplay((s) => s.ideView);
  const ideWorkspace = useActiveWorkspace();

  const changeView = useCallback(
    (next: View) => {
      // A view that isn't currently available is a no-op, not a blank screen: ⌘3 while
      // signed out must leave you where you are.
      if (next === "tosse" && !tosseAvailable) return;
      if (next === "ide" && !ideAvailable) return;
      if (next !== "flightdeck") closeReplyModal();
      setView(next);
    },
    [closeReplyModal, tosseAvailable, ideAvailable],
  );

  // A jump to a message in another conversation (an agent-message card or its toast) selects
  // that conversation in the store; showing it is ours. The pane then scrolls to the message.
  // The panels that sit over the thread (Settings, History — whose preview renders the same
  // cards) close with it: the jump must land on screen, not behind them.
  const jumpNonce = useThreadJump((s) => s.request?.nonce ?? null);
  const changeViewRef = useRef(changeView);
  changeViewRef.current = changeView;
  useEffect(() => {
    if (jumpNonce === null) return;
    useSettingsUi.getState().closeSettings();
    useHistoryUi.getState().closePanel();
    changeViewRef.current("conversation");
  }, [jumpNonce]);

  // "Open in IDE", from wherever it was asked (a sidebar button, the title bar, the
  // composer, ⌘⇧I): the opener set the workspace up in the IDE store; showing the view is
  // ours — the same split as the thread jump above. 0 is the initial value, not a request.
  const ideShowNonce = useIdeStore((s) => s.showNonce);
  useEffect(() => {
    if (ideShowNonce === 0) return;
    changeViewRef.current("ide");
  }, [ideShowNonce]);

  // Signing out (or switching the feature off) while the TOSSE view is open must not strand
  // the window on a view that no longer exists — fall back to the deck.
  useEffect(() => {
    if (view === "tosse" && !tosseAvailable) setView("flightdeck");
  }, [view, tosseAvailable]);
  // Same for the IDE view when its preference is switched off from inside it.
  useEffect(() => {
    if (view === "ide" && !ideAvailable) setView("conversation");
  }, [view, ideAvailable]);
  // Defensive backstop: if a view change ever bypasses `changeView`, still close the
  // modal on leaving the deck (post-render, so it can lag — `changeView` is the
  // race-free path every current caller uses).
  useEffect(() => {
    if (view !== "flightdeck") closeReplyModal();
  }, [view, closeReplyModal]);

  // Focusing an agent from the FlightDeck = select it and switch to its thread. Also
  // used to PROMOTE the reply modal to the full view (its "Fullscreen" button).
  const openConversation = (id: string) => {
    useConversationsStore.getState().selectConversation(id);
    changeView("conversation");
  };

  // On first mount: hydrate from the core's persisted state. Lazy policy — boot
  // spawns nothing locally; a conversation's history loads when it's shown and its
  // process starts on the first message. An empty store stays empty. The one exception
  // is a conversation on a server that kept working while the app was closed: once the
  // store is in, it is re-attached (and again whenever the Mac comes back), so it shows
  // its real state — see `agent/remoteResume`.
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    // What this OS cannot offer (Linux: keep-awake, Open in terminal) — first, so the
    // greyed controls are in place before anything asks for them.
    loadPlatformLimits();
    // Sessions still running in the core (the page was reloaded under it) are picked back up
    // BEFORE the resume pass, which would otherwise attach a remote one a second time.
    void Promise.all([bootConversations(), sessionListenersReady()])
      .then(recoverLiveSessions)
      .then(startRemoteResume);
    // Check for app updates now and every 2h while open (idempotent).
    startUpdaterAutoCheck();
    startClaudeCliAutoCheck();
    // Prime OS notification permission so the first agent notification doesn't
    // race a permission prompt, and unlock audio on the first user gesture so a
    // background chime isn't blocked by the webview's autoplay policy.
    void initNotifications();
    primeAudioUnlock();
  }, []);

  // ⌘/Ctrl+1 → Conversation, ⌘/Ctrl+2 → Flight Deck. Works from anywhere (even the
  // composer): ⌘+digit never types a character, so it won't clash with editing. The
  // physical-key / modifier logic lives in `viewForShortcut` (pure + unit-tested).
  // ⌘/Ctrl+, opens Settings (the macOS-standard Preferences chord).
  // ⌘/Ctrl+Z restores the last conversation deleted via its × (the no-confirm delete's
  // undo) — but ONLY when focus isn't in a control with its own undo (composer, Monaco,
  // rename input, terminal), so we never steal their Z. All decisions are pure helpers.
  // ⚠️ On macOS ⌘Z / ⌘⇧Z never reach this handler — the native Edit menu serves them first.
  // They arrive as an EditMenuEvent instead (the effect below).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = viewForShortcut(e);
      if (target) {
        e.preventDefault();
        changeView(target);
        return;
      }
      // ⌘⇧M toggles the notification sound (mute/unmute the chime on the spot). A
      // distinct chord that never types a character, so it fires app-wide without
      // the editable-target guard — see `isSoundToggleChord`.
      if (isSoundToggleChord(e)) {
        e.preventDefault();
        useNotifications.getState().toggleSound();
        return;
      }
      // ⌘, opens the Settings panel — the macOS-standard Preferences shortcut. Like the
      // other chords it never types a character, so it fires app-wide without an
      // editable-target guard. Decision lives in the pure `isSettingsChord` helper.
      if (isSettingsChord(e)) {
        e.preventDefault();
        useSettingsUi.getState().openSettings();
        return;
      }
      // ⌘F — find in the panel the user is in, with the bar anchored IN that panel (see
      // routeFind). Monaco answers ⌘F with its own in-place widget: leave it the key.
      if (isFindChord(e)) {
        const focused = document.activeElement;
        if (focused?.closest(".monaco-editor")) return;
        const route = routeFind(focused, seedFromSelection(window.getSelection()?.toString()));
        if (route !== "none") e.preventDefault();
        // In a panel with nothing to search (an image, a PDF, an empty editor): say so rather
        // than leave a dead key — and never search a different panel behind the user's back.
        if (route === "unsupported") pushInfoToast("Nothing to search in this panel.");
        return;
      }
      if (isUndoChord(e) && !isEditableTarget(document.activeElement)) {
        // Only consume the key if something was actually restored, so an empty undo
        // stack leaves any other ⌘Z handling untouched.
        if (useConversationsStore.getState().undoRemoveConversation()) e.preventDefault();
        return;
      }
      // The rest of the app-action chords (toggle panels, new/nav conversation,
      // extensions, history) are driven from the shared ACTION_BINDINGS table so the
      // Settings → Raccourcis page documents exactly what's wired. Conversation-scoped
      // ones are inert off the conversation view; global ones fire anywhere. Like the
      // chords above, ⌘+key never types a character, so they win over the editor.
      for (const b of ACTION_BINDINGS) {
        if (!matchChord(e, b.spec)) continue;
        // In the IDE view the conversation-scoped chords keep their sense but drive the
        // IDE's own explorer and dock (⌘B / ⌘J …) — see runIdeAction.
        if (b.scope === "conversation" && viewRef.current === "ide") {
          if (runIdeAction(b.action)) e.preventDefault();
          return;
        }
        if (b.scope === "conversation" && viewRef.current !== "conversation") return;
        if (runAppAction(b.action, { changeView })) e.preventDefault();
        return;
      }
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [changeView]);

  // macOS: Edit › Undo / Redo (⌘Z / ⌘⇧Z) — the conversation delete's undo when focus isn't in
  // a control with its own, Monaco's or the field's native undo otherwise. See ui/editMenu.
  useEffect(() => {
    const un = events.editMenuEvent.listen(({ payload }) =>
      runEditMenu(payload.action, document.activeElement, {
        undoConversation: () => useConversationsStore.getState().undoRemoveConversation(),
        monacoEdit,
        nativeEdit,
        frameEdit,
        reportFailure: (message) => pushInfoToast(message),
      }),
    );
    return () => {
      void un.then((f) => f()).catch(() => {});
    };
  }, []);

  // Claim Escape for the app so it never makes macOS exit NATIVE fullscreen (the OS
  // default when a keydown reaches AppKit unhandled). This is the SINGLE authority for
  // that: we preventDefault UNCONDITIONALLY (Monaco/xterm excepted — they own their
  // Escape), in CAPTURE phase so it lands as early as possible in the dispatch. We
  // never stopPropagation, so every overlay/menu still receives Escape and closes.
  //
  // Because this always sets `defaultPrevented`, overlays must NOT gate their close on
  // it (that signal is now ours). The one-Escape-closes-one-layer ordering is instead
  // enforced by the nested drill-in popovers calling `stopPropagation()` — so an outer
  // window-level modal simply doesn't receive the key when an inner popover consumed it.
  useEffect(() => {
    function onEscape(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      const el = document.activeElement;
      if (el && el.closest(".monaco-editor, .xterm")) return;
      e.preventDefault();
    }
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, []);

  return (
    <Win
      motion={titleBarMotion}
      title={
        view === "flightdeck"
          ? "Flight Deck"
          : view === "tosse"
            ? "TOSSE"
            : view === "ide"
              ? ideWorkspace
                ? `${workspaceLabel(ideWorkspace.path)} — IDE`
                : "IDE"
              : active?.name ?? "Conductor"
      }
      banner={<><UpdateBanner /><ClaudeCliBanner /><AppErrorBanner /></>}
      nav={
        <>
          <NavBtn
            label="Conversation"
            on={view === "conversation"}
            title={chordLabel("Conversation (⌘1)")}
            onClick={() => changeView("conversation")}
          />
          <NavBtn
            label="Flight Deck"
            on={view === "flightdeck"}
            title={chordLabel("Flight Deck (⌘2)")}
            onClick={() => changeView("flightdeck")}
          />
          {/* Only while signed in to TOSSE — no tab rather than an empty one. */}
          {tosseAvailable ? (
            <NavBtn
              label="TOSSE"
              on={view === "tosse"}
              title={chordLabel("TOSSE tasks (⌘3)")}
              onClick={() => changeView("tosse")}
            />
          ) : null}
          {/* Last, so it keeps ⌘4 whether or not the conditional TOSSE tab is showing. */}
          {ideAvailable ? (
            <NavBtn
              label="IDE"
              on={view === "ide"}
              title={chordLabel("IDE (⌘4)")}
              onClick={() => changeView("ide")}
            />
          ) : null}
        </>
      }
      right={
        <>
          {/* Always visible (every view): the app-wide switches — voice session + mic,
              notification sound (also ⌘⇧M), Caffeinate — folded into one tray. */}
          <SystemTray />
          {view === "conversation" && activeRepo ? (
            <>
              {/* App-wide toggles | this conversation's actions. */}
              {active ? <span className="wf-tb-sep" aria-hidden="true" /> : null}
              {/* Which TOSSE task this conversation carries. Only for a conversation
                  started from the tasks view; a click goes back to it. */}
              {active && tosseAvailable && !taskInPanel ? (
                <TosseTaskChip
                  conv={active}
                  // Reads in the side panel rather than switching views: you are working IN
                  // this conversation, and going to look at the task should not take the
                  // conversation off screen.
                  onOpen={() =>
                    useEditorStore
                      .getState()
                      .openTosseTask({ convId: active.id, taskId: active.tosseTaskId! })
                  }
                />
              ) : null}
              {active && !worktreeInPanel ? (
                <WorktreeIndicator
                  conv={active}
                  repoPath={activeRepo.path}
                  machineId={activeRepo.machineId ?? null}
                />
              ) : null}
              {active && !streamInPanel ? <StreamControl key={active.id} conv={active} /> : null}
              {active ? <EditorToggle convId={active.id} /> : null}
              {active ? <TerminalToggle /> : null}
              {active ? <GitToggle /> : null}
              {/* Continue this conversation — and the files open beside it — in the IDE view. */}
              {active && ideAvailable ? <OpenInIdeButton conv={active} /> : null}
              {active ? (
                <OpenInTerminalButton
                  convId={active.id}
                  sessionId={active.sessionId}
                  cwd={active.cwd}
                  backend={active.kind}
                />
              ) : null}
              {active && sidePanel ? (
                <>
                  <span className="wf-tb-sep" aria-hidden="true" />
                  <ConversationPanelToggle />
                </>
              ) : null}
            </>
          ) : null}
        </>
      }
    >
      {view === "conversation" ? (
        <ConductorConversation active={active} />
      ) : view === "tosse" ? (
        <TosseView onOpenConversation={openConversation} />
      ) : view === "ide" ? (
        <IdeView onOpenConversation={openConversation} />
      ) : (
        <FlightDeck onOpen={openConversation} />
      )}
      {/* Reply-in-place modal over the Flight Deck (store-driven, opened by a card's
          attention action). Gated on the view so it can't overlay the Conversation
          view or double-mount a conversation already shown there. */}
      {view === "flightdeck" ? <FlightDeckReplyModal onPromote={openConversation} /> : null}
      {/* Mounted once, globally: opens for whichever repo the indicator/badge asks. */}
      <WorktreeManager />
      {/* Idem: the extensions manager, opened per repo (sidebar) or per conversation (composer). */}
      <ExtensionsManager />
      {/* Idem: the TOSSE card of a repository, opened by the mark on its sidebar header. */}
      <TosseRepoCard />
      {/* Idem: the conversation-history search panel, opened from the sidebar search bar. */}
      <HistoryPanel />
      {/* Idem: ⌘⇧F, search everywhere (conversations + files). Opens results in place, so it
          needs the view switch. */}
      <GlobalSearchPanel changeView={changeView} currentView={view} />
      {/* Idem: Settings. Global rather than inside the sidebar, because ⌘, is a GLOBAL chord
          (the shortcuts catalogue lists it as one) — mounted in the sidebar it did nothing
          from the Flight Deck or the TOSSE view, silently leaving the store "open". */}
      <SettingsPanel open={settingsOpen} onClose={closeSettings} />
      {/* Mounted once, globally: the full-screen Ultracode activation blast. */}
      <UltraCodeBlast />
      {/* Mounted once, globally (render-null): drives the macOS keep-awake assertion from
          the Caffeinate toggle + mode + live fleet activity. */}
      <CaffeinateHost />
      {/* Idem (render-null): pauses prompt suggestions for conversations whose composer
          is off screen. */}
      <PromptSuggestionPauseHost />
      {/* Ambient "is each server we actually use still there?" — see the component. */}
      <MachineHealthHost />
      {/* Idem (render-null): watches each Claude account's usage and, when the opt-in is
          on, moves a conversation off an account nearing its limit — at a turn boundary
          only. Renders (and fetches) nothing until a second account exists. */}
      <AutoAccountSwitchHost />
      {/* Idem (render-null): applies a pending Claude account change to a live session by
          restarting it — never mid-turn. Always on: a manual pick needs it too. */}
      <ClaudeAccountApplyHost />
      {/* Idem (render-null): executes the app-control tool calls bridged from the
          app-hosted MCP servers (agents piloting the app). Mounted HERE so it can
          drive the view, like the keyboard shortcuts. */}
      <AppControlHost changeView={changeView} currentView={view} tosseAvailable={tosseAvailable} />
      {/* Idem (render-null): the voice agent's helpers + announcement drain. */}
      <VoiceHost changeView={changeView} currentView={view} tosseAvailable={tosseAvailable} />
      {/* Idem (render-null): keeps each linked conversation's copy of its TOSSE task in step
          with the CRM, so the delete warning stops asking about tasks that are already done. */}
      <LinkedTaskSync />
      {/* Idem (render-null): the task deck's automations — a task landing « En cours » gets
          its conversation, and a conversation whose task leaves « En cours » is closed. */}
      <DeckAutoOpenHost />
      <DeckConversationsHost />
      {/* Idem (render-null): pushes the interface-zoom preference to the OS webview, on
          mount and on every change. */}
      <ZoomHost />
      {/* Mounted once, globally (render-null): one live disk watch per RUNNING workflow, so
          every surface sees its real per-agent progress even with the detail modal closed. */}
      <WorkflowWatchHost />
      {/* Idem (render-null): the ONE live connection to the CRM's change feed, so the tasks
          view follows a task edited in the browser instead of waiting out a cache delay.
          App-global on purpose — a per-view subscription would open and close the socket
          with the tab. Off unless connected AND the preference is on. */}
      <TosseLiveHost />
      {/* Idem (render-null): receives files dropped from the Finder (native webview events,
          never HTML5 drops) and attaches them to the conversation column or Flight Deck card
          under the cursor, exactly as the composer's "+" would. */}
      <FileDropHost />
      {/* Mounted once, globally: in-app toasts (e.g. one conversation messaging another). */}
      <ToastHost />
      {/* Mounted once: the folder browser `chooseFolder` opens to pick a folder on this Mac. */}
      <FolderChooserHost />
    </Win>
  );
}

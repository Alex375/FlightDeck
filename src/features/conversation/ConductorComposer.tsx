import {
  forwardRef,
  Fragment,
  type ReactNode,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { Tooltip } from "../../ui/Tooltip";
import type { PermissionMode, SlashCommand } from "../../ipc/client";
import type { BackendKind } from "../../store/conversationsStore";
import type { UserTurnImage } from "../../store/types";
import { isTauri } from "../../ipc/provider";
import { useShallow } from "zustand/react/shallow";
import { useInterrupt, useSendMessage } from "../../ipc/useCommands";
import {
  useConversationStore,
  useSessionState,
  useUserMessageHistory,
} from "../../store/conversationStore";
import {
  convServerName,
  DEFAULT_PERMISSION_MODE,
  SERVER_WORKTREE_UNSUPPORTED,
  useConversationsStore,
} from "../../store/conversationsStore";
import { worktreesUnavailable } from "../../store/remoteGates";
import { useAppErrors } from "../../store/appErrors";
import { useModelPrefs } from "../../store/modelPrefs";
import { sessionAllowsBypass, shownControls, shownPermissionMode } from "./shownControls";
import {
  prefetchSlashCommands,
  refetchSlashCommands,
  useSlashCommands,
} from "../../store/commandsStore";
import type { CommandsPlace } from "../../store/commandsPlace";
import { useComposerDraft, useComposerDrafts } from "../../store/composerDrafts";
import {
  clearPromptSuggestion,
  showsGhost,
  usePromptSuggestion,
  usePromptSuggestions,
} from "../../store/promptSuggestions";
import { useDisplay, useEffectiveCleanOutput } from "../../store/display";
import { CONTINUE_GUARD_MS, CONTINUE_MESSAGE, useLastTurnWasStopped } from "./continueAfterStop";
import { useWidgetOn } from "../../store/sidePanelWidgetsStore";
import { effectiveCwd } from "../git/worktree";
import { openInIdeBlockedReason } from "../ide/openInIde";
import { bypassBlockedReason, usePermissionPrefs } from "../../store/permissions";
import { EXTENSIONS_NOT_STARTED, useExtensionsUi } from "../extensions/extensionsUiStore";
import { ClaudeMark, CodexMark, ContextRing, Ico, Menu, MenuItem, MenuLabel } from "../../ui/kit";
import { useClaudeAvailable, useCodexAvailable } from "../../store/binaryAvailable";
import { backendOfModel, modelDriftReason, modelFamily, modelFloorReason, modelsForPicker } from "./models";
import { serverClaudeVersion, useMachineAlign } from "../../store/serverAlign";
import { MACHINE } from "../../ui/platform";
import { useCodexModels } from "./codexModels";
import { useAccountsLoggedOut } from "../../ipc/useAccounts";
import { useCodexSkills } from "./codexSkills";
import {
  CODEX_PRESETS,
  PRESET_CYCLE,
  PRESET_ORDER,
  useCodexConvControls,
  useCodexControls,
  type CodexPersonality,
  type CodexSummary,
} from "./codexControls";
import { useContextData } from "../../store/contextData";
import { useBackendUsage } from "./backendUsage";
import { useUltraBlast } from "../../store/ultraBlast";
import {
  EffortGauge,
  clampEffort,
  effortLevelsForModel,
  ultracodeSupportedFor,
  type EffortLevel,
} from "./EffortGauge";
import { RemoteControlChip } from "./RemoteControlChip";
import { ArtifactsChip } from "./ArtifactsChip";
import { GoalChip } from "./GoalChip";
import { OutputStyleChip } from "./OutputStyleChip";
import { remoteUploadFor } from "./remoteAttach";
import { AccountChip } from "./AccountChip";
import { isGoalCommand, markGoalSeen } from "../../store/goalStore";
import { parseGoalCommand } from "./goalCommand";
import {
  SlashCommandMenu,
  filterSlashCommands,
  isReloadSkillsCommand,
  slashTokenAt,
  type SlashToken,
} from "./SlashCommandMenu";
import {
  IDLE_NAV,
  caretOnFirstLine,
  caretOnLastLine,
  recallNext,
  recallPrev,
  type HistoryNav,
  type RecallResult,
} from "./messageHistory";
import {
  attachBlobs,
  attachPaths,
  attachingFor,
  attachmentsFor,
  imageDataUrl,
  useAttachError,
  useAttachReading,
  useComposerAttachments,
  useConvAttachments,
} from "./composerAttachments";
import { useFileDrop } from "./fileDrop";
import {
  appliesToBackend,
  chipById,
  leftGroups,
  orderedRight,
  type NativeChipId,
} from "./composerLayout";
import { useComposerBar } from "../../store/composerBar";
import {
  type ActionEnv,
  type ActionHandlers,
  type ConfigArg,
} from "./composerActions";
import { ChipSlot, CustomComposerButton } from "./composerBarParts";
import {
  CleanOutputFace,
  CodexOptionsFace,
  CodexSafetyFace,
  CodexSpeedFace,
  ExtensionsFace,
  ModelFace,
  PERMISSION_LABELS,
  PermissionFace,
  WorktreeFace,
} from "./composerChipFaces";
import { ComposerBand } from "./ComposerBand";
import styles from "./ConductorComposer.module.css";
import { chordLabel } from "../../ui/platform";

// Exact Claude Code permission modes (Shift+Tab selector), in the same order/labels.
// `bypassPermissions` is only pickable once the user opts in (Settings → General →
// Permissions), which makes the spawn pass --allow-dangerously-skip-permissions;
// without it the CLI downgrades the mode to `default`. When it is not pickable the
// menu says WHY (see bypassBlockedReason) instead of just greying the row out.
const PERM_OPTS: [string, PermissionMode][] = [
  ["Auto mode", "auto"],
  ["Default", "default"],
  ["Auto-accept edits", "acceptEdits"],
  ["Plan mode", "plan"],
  ["Bypass permissions", "bypassPermissions"],
];
const PERM_LABEL = PERMISSION_LABELS;
// Per-mode accent, like the Claude Code terminal: plan=blue, default=gray,
// acceptEdits=purple, auto=yellow, bypass=red. Driven via CSS tokens.
const PERM_TONE: Record<string, string> = {
  auto: "var(--wf-perm-auto)",
  default: "var(--wf-perm-default)",
  acceptEdits: "var(--wf-perm-accept)",
  plan: "var(--wf-perm-plan)",
  bypassPermissions: "var(--wf-perm-bypass)",
  // "Don't ask" DENIES whatever isn't pre-approved: the restrictive end, not bypass.
  dontAsk: "var(--wf-perm-default)",
};
// Modes ⇧Tab cycles through. Bypass is deliberately NOT one of them, even when
// unlocked: like the Claude Code terminal, the dangerous mode is an explicit menu pick,
// never something a repeated keystroke can land on.
const PERM_CYCLE: PermissionMode[] = PERM_OPTS.map(([, value]) => value).filter(
  (v) => v !== "bypassPermissions",
);

// Codex-only composer options (applied as turn/start overrides). Display labels;
// wire values are the ReasoningSummary / Personality enums.
const CODEX_SUMMARY_OPTS: [string, CodexSummary][] = [
  ["Auto", "auto"],
  ["Concise", "concise"],
  ["Detailed", "detailed"],
  ["None", "none"],
];
const CODEX_PERSONALITY_OPTS: [string, CodexPersonality][] = [
  ["Neutral", "none"],
  ["Friendly", "friendly"],
  ["Pragmatic", "pragmatic"],
];

export interface ComposerHandle {
  /** Focus the message textarea. No-op when it's disabled (read-only session). */
  focus: () => void;
}

export const ConductorComposer = forwardRef<
  ComposerHandle,
  {
    session: string;
    onSent?: () => void;
    /**
     * Whether the host owns the side-panel region (editor / terminal / Git).
     * False in the Flight Deck reply modal, which mounts a bare pane — a custom button
     * bound to a panel action must refuse there instead of silently flipping the
     * app-wide persisted layout flags with nothing to show for it.
     */
    hasPanels?: boolean;
    /**
     * The conversation side panel shows this conversation's state (goal, artifacts), so the
     * composer drops its own goal and artifacts chips rather than showing them twice.
     */
    stateInPanel?: boolean;
  }
>(function ConductorComposer({ session, onSent, hasPanels = true, stateInPanel = false }, ref) {
  const state = useSessionState(session);
  // The panel shows the goal and the artifacts only while their widgets are on; a widget
  // switched off gives its chip back to the composer.
  const artifactsOn = useWidgetOn("artifacts");
  const goalOn = useWidgetOn("goal");
  const send = useSendMessage(session);
  const interrupt = useInterrupt(session);
  // The unsent draft is NOT component-local state: the conversation pane is keyed by
  // conv.id and remounts on every switch, which would wipe a useState("") and lose
  // what the user was typing. It lives in a per-conversation, localStorage-persisted
  // store instead — so switching away and back keeps the text, and it survives a quit.
  const text = useComposerDraft(session);
  const setText = (v: string) => useComposerDrafts.getState().setDraft(session, v);
  // The controls are NOT component-local state (that would reset on every
  // conversation switch and lie about the stream). DISPLAY source of truth, in
  // order: the LIVE session state while the process runs, else this conversation's
  // persisted record, else the product default (see shownControls — shared with the
  // Flight Deck card). The live session's get_settings/system/init keep the live values
  // honest; the persisted record carries them across (re)spawns.
  const ctl = useConversationsStore(
    useShallow((s) => {
      const c = s.conversations.find((cv) => cv.id === session);
      return {
        model: c?.model ?? null,
        effort: c?.effort ?? null,
        ultracode: c?.ultracode ?? false,
        permissionMode: c?.permissionMode ?? null,
        kind: (c?.kind ?? "claude") as BackendKind,
        // Live process + whether IT was spawned with the bypass unlock flag: together
        // they say whether "Bypass permissions" is pickable right now (see PERM_OPTS).
        live: !!c?.handle,
        bypassAllowed: c?.bypassAllowed ?? false,
      };
    }),
  );
  const shown = shownControls(state, ctl);
  const { model: modelId, effort: effortValue } = shown;
  // "Start this conversation in a fresh worktree" toggle — only meaningful on the
  // FIRST message (before the session spawns); it disappears once spawned.
  const [useWorktree, setUseWorktree] = useState(false);
  const isFresh = useConversationsStore((s) => {
    const c = s.conversations.find((cv) => cv.id === session);
    return !!c && !c.sessionId && !c.handle;
  });
  // Backend awareness for the composer controls. The backend is CHOSEN via the model
  // picker (a Codex model ⇒ a Codex conversation) and FROZEN once the session spawns.
  //  - `backend`: the effective backend of the currently-shown model (drives the chip
  //    mark + which Claude-only controls render).
  //  - `locked`: a message has been sent (session engaged) → the picker can no longer
  //    cross backends, so it only offers the current backend's models.
  const claudeAvailable = useClaudeAvailable();
  const codexAvailable = useCodexAvailable();
  // The backend AUTHORITY is the conversation's committed `kind` — NOT the model id.
  // (A fresh pick flips both together via setConvBackend; and a legacy Codex conv whose
  // persisted model is a Claude alias must still show Codex controls, not Claude ones.)
  const backend = ctl.kind;
  // Locked once a message was sent — INCLUDING while the first send's spawn is still
  // in flight (worktree creation can take seconds; sessionId/handle land only at the
  // end). During that window the actor being started already reads the kind captured
  // at send time, so a cross-backend pick would be refused by the store guard anyway
  // (setConvBackend) — lock the picker so it doesn't offer a dead choice.
  const locked = !isFresh || send.isPending;
  // Dynamic Codex model catalogue (`model/list`), with the verified static fallback —
  // feeds the picker's Codex section AND the data-driven effort gauge.
  const {
    models: codexModels,
    effortsById: codexEfforts,
    tiersById: codexTiers,
    defaultTierById: codexDefaultTier,
  } = useCodexModels(codexAvailable);
  // The picker offers what the user kept in Settings → Models, in the order they set
  // there — subscribed, so hiding or dragging a model re-renders the open menu.
  const hiddenModels = useModelPrefs((s) => s.hidden);
  const modelOrder = useModelPrefs((s) => s.order);
  const pickerGroups = modelsForPicker(ctl.kind, {
    locked,
    codexAvailable,
    codexModels,
    hidden: hiddenModels,
    order: modelOrder,
    current: modelId,
  });
  // Account state per backend, for the picker's "not connected" badges (definitive
  // logged-out only — cf. useAccountsLoggedOut). Shared cached queries, cost ~nil.
  const loggedOut = useAccountsLoggedOut(claudeAvailable, codexAvailable);
  // Codex-only composer controls (per-conv, localStorage). Read unconditionally (hook
  // rules); only rendered/consumed when the conversation runs on Codex. Model + effort
  // live on the conversation record (shared picker/gauge); these are the Codex-only axes.
  const codexCtl = useCodexConvControls(session);
  // ⇧Tab walks the SAFE presets only (PRESET_CYCLE): "Full access" is excluded from
  // the blind cycle — a stray keystroke must never disarm the sandbox — and stays
  // reachable only through an explicit menu pick, mirroring Claude's PERM_CYCLE
  // excluding bypassPermissions. From danger, ⇧Tab steps back to the safest preset.
  const cyclePreset = () => {
    const i = PRESET_CYCLE.indexOf(codexCtl.preset);
    useCodexControls.getState().set(session, { preset: PRESET_CYCLE[(i + 1) % PRESET_CYCLE.length] });
  };
  const taRef = useRef<HTMLTextAreaElement>(null);

  // ---- Attachments (the "+" button, paste-an-image, a Finder drop) --------
  // Joined images for THIS conversation (in-memory, per-conv; see composerAttachments).
  const attachments = useConvAttachments(session);
  // Last attach failure (unreadable / too large / unsupported), shown inline in the
  // attachment row until the next attach attempt or send. Per-conversation store state,
  // not local: a file dropped on a Flight Deck card is read before this composer mounts.
  const attachErr = useAttachError(session);
  const setAttachErr = (message: string | null) =>
    useComposerAttachments.getState().setError(session, message);
  // Image reads in flight (disk / FileReader are async). While true the send is blocked
  // so a fast attach-then-Enter can't fire BEFORE the image lands (which would send
  // without it, then attach it to the NEXT message). Shown in the attachment row too:
  // a greyed-out send button with no visible reason reads as a broken composer.
  const attaching = useAttachReading(session);
  // Where the agent IS right now, which is what a path mention is made relative to:
  // after an EnterWorktree that's the worktree, NOT the spawn anchor `cwd` below (which
  // stays the --resume anchor). A mention rooted on the wrong directory resolves to a
  // DIFFERENT file, with no error anywhere. Same answer a Finder drop computes.
  //
  // ⚠️ Read from the stores at CALL time, not at render time: the native file panel can
  // stay open for minutes, and the agent may EnterWorktree while it is. A value captured
  // in the click's closure would root the mention on the directory the agent has since
  // left — the very bug the drop path was fixed for.
  const resolveMentionCwd = (): string | null => {
    const conv = useConversationsStore.getState().conversations.find((c) => c.id === session);
    if (!conv) return null;
    return effectiveCwd(conv, useConversationStore.getState().sessions[session]?.state) || null;
  };
  // The conversation may be deleted while a picked image is being read (the reply modal
  // closes, the card goes); attachments and drafts must not be written back for it.
  const convIsAlive = () =>
    useConversationsStore.getState().conversations.some((c) => c.id === session);

  // ---- Shell-style ↑/↓ history recall -------------------------------------
  // The user's own previously-sent messages, oldest→newest (see selector). The
  // navigation cursor is a ref (no re-render needed) and resets on remount — the
  // pane is keyed by conv.id, so switching conversations starts fresh.
  const history = useUserMessageHistory(session);
  const histNav = useRef<HistoryNav>(IDLE_NAV);

  // Let the conversation view focus the input on a background click (see
  // ConductorConversation). Skips a disabled textarea so a read-only session
  // can't be focused.
  useImperativeHandle(ref, () => ({
    focus: () => {
      const ta = taRef.current;
      if (ta && !ta.disabled) ta.focus();
    },
  }), []);

  // ---- Slash-command autocomplete (the `/` menu) --------------------------
  // Commands are keyed by the conversation's working folder, so the menu works
  // even before the session spawns (typing `/pickup` as the first thing).
  const cwd = useConversationsStore(
    (s) => s.conversations.find((c) => c.id === session)?.cwd ?? null,
  );
  // ...on the machine the conversation's repository lives on: a server's folder has the
  // server's commands, never the Mac's (and cannot be probed from here — see commandsStore).
  const machineId = useConversationsStore((s) => {
    const repoId = s.conversations.find((c) => c.id === session)?.repoId;
    return (repoId && s.repos.find((r) => r.id === repoId)?.machineId) || null;
  });
  const commandsPlace = useMemo<CommandsPlace | null>(
    () => (cwd ? { cwd, machineId } : null),
    [cwd, machineId],
  );
  // A model the conversation's `claude` can't hold is not offered as if it could: on a
  // server whose Claude Code (as its last alignment pass read it) predates a row's floor,
  // the row is disabled, saying why; and a pick the running CLI resolved to an older model
  // of the same family says so instead of falling back in silence.
  const serverName = useConversationsStore((s) => convServerName(s, session));
  const serverCli = serverClaudeVersion(useMachineAlign(machineId));
  const modelWhere = machineId ? (serverName ?? "the server") : `this ${MACHINE}`;
  const modelDrift =
    ctl.kind === "claude" && ctl.live ? modelDriftReason(ctl.model, state?.model ?? null, modelWhere) : null;
  const convName = useConversationsStore(
    (s) => s.conversations.find((c) => c.id === session)?.name ?? "Conversation",
  );
  const openExtensions = useExtensionsUi((s) => s.openManager);
  // The Extensions panel describes the RUNNING session (what it loaded, live MCP status):
  // until the first message starts one, there is nothing true to show — the chip says so.
  const sessionLive = useConversationsStore((s) => !!s.conversations.find((c) => c.id === session)?.handle);
  // Why a user-made "IDE view" button must grey itself out here, if it must: the
  // conversation's repository is remote, or the view is switched off in Settings.
  const repoIsRemote = useConversationsStore((s) => {
    const conv = s.conversations.find((c) => c.id === session);
    return !!s.repos.find((r) => r.id === conv?.repoId)?.machineId;
  });
  const ideViewEnabled = useDisplay((s) => s.ideView);
  const ideBlocked = openInIdeBlockedReason(
    repoIsRemote ? { machineId: "remote" } : null,
    ideViewEnabled,
  );
  // The `/` catalogue is backend-specific: Claude's comes from its `initialize`
  // response (per cwd); Codex's from `skills/list` (fetched only for a Codex conv).
  // Both share the same `SlashCommand` shape + insert/run behaviour (a `/name` in the
  // turn text invokes the skill — verified live on Codex).
  const isCodex = ctl.kind === "codex";
  const claudeCommands = useSlashCommands(commandsPlace);
  const codexSkills = useCodexSkills(isCodex ? cwd : null);
  const commands = isCodex ? codexSkills : claudeCommands;
  const [slashToken, setSlashToken] = useState<SlashToken | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActive, setSlashActive] = useState(0);

  // Load this repo's Claude commands up front (once) so the `/` menu is ready before the
  // first message spawns the session. Skipped for Codex (it has no `claude` initialize;
  // its skills load via `useCodexSkills`), so we never spawn `claude` for a Codex conv.
  // (A no-op for a server's folder: its menu fills from the session that runs there.)
  useEffect(() => {
    if (!isCodex) void prefetchSlashCommands(commandsPlace);
  }, [commandsPlace, isCodex]);

  const slashMatches = useMemo(
    () => filterSlashCommands(commands, slashToken?.query ?? ""),
    [commands, slashToken?.query],
  );
  const slashOpen = slashToken !== null && !slashDismissed && slashMatches.length > 0;
  // Clamp the active row to the (possibly shrunk) match list.
  const activeIdx = slashMatches.length ? Math.min(slashActive, slashMatches.length - 1) : 0;

  // Reset the highlight to the top whenever the filtered set changes.
  useEffect(() => {
    setSlashActive(0);
  }, [slashToken?.query, commands]);

  // Escape closes the menu. We also grab it at the window level (capture phase)
  // while the menu is open — the OS webview (WKWebView) can swallow Escape inside
  // a focused textarea before React's onKeyDown sees it, so the textarea handler
  // alone isn't reliable. Mirrors how the VS Code extension captures keys while
  // its command menu is open.
  useEffect(() => {
    if (!slashOpen) return;
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSlashDismissed(true);
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [slashOpen]);

  /** Recompute the `/` token from the live textarea (value + caret). */
  const syncSlashToken = (el: HTMLTextAreaElement) => {
    setSlashToken(slashTokenAt(el.value, el.selectionStart ?? el.value.length));
  };

  const busy = state?.busy ?? false;

  // ---- Prompt suggestion (ghost text) -------------------------------------
  // Claude's guess at the next message, offered in the EMPTY box between turns and taken
  // with Tab (filled in, not sent — like the terminal's agents view). Registering this
  // composer as on screen is what keeps the conversation's suggestions un-paused (see
  // PromptSuggestionPauseHost). Claude only: Codex has no equivalent.
  useEffect(() => usePromptSuggestions.getState().mountComposer(session), [session]);
  const suggestion = usePromptSuggestion(session);
  const suggestionsOn = useDisplay((s) => s.promptSuggestions);
  const ghost =
    !isCodex &&
    showsGhost({ suggestion, text, attachments: attachments.length, busy, enabled: suggestionsOn })
      ? suggestion
      : null;

  // ---- "Continue" after a stop --------------------------------------------
  // The turn the user stopped is the last thing in the thread and the box holds nothing to
  // send: the stop button's place offers to carry on rather than a send button with no use.
  const emptyBox = !text.trim() && attachments.length === 0 && !attaching;
  const continueOn = useDisplay((s) => s.continueAfterStop);
  const stopped = useLastTurnWasStopped(session);
  const offersContinue = continueOn && stopped && !busy && emptyBox;
  // When the turn ended under our eyes — see CONTINUE_GUARD_MS.
  const turnEndedAt = useRef(0);
  useLayoutEffect(() => {
    if (!busy) return;
    return () => {
      turnEndedAt.current = Date.now();
    };
  }, [busy]);

  // Escape dismisses the suggestion — while the box is focused, so Escape elsewhere still
  // reaches its own layer. Window CAPTURE for the same reason as the `/` menu above (the
  // webview can swallow Escape in a focused textarea before React sees it); consumed with
  // stopPropagation, so one Escape = one layer (the Flight Deck reply modal stays open).
  // The App's fullscreen guard sits on the same target, so it still runs. A plain clear
  // is enough: the next suggestion only comes with the next turn's result.
  useEffect(() => {
    if (!ghost) return;
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (document.activeElement !== taRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      clearPromptSuggestion(session);
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [ghost, session]);

  // The app-wide bypass opt-in. Subscribed, so flipping the Settings toggle updates the
  // chip and the open menu without a remount.
  const allowBypass = usePermissionPrefs((s) => s.allowBypassPermissions);
  // Permission DISPLAY: the mode the running process reports, else the one the next
  // spawn will start in (see shownPermissionMode) — never a mode the session isn't in.
  const permMode = shownPermissionMode(
    state,
    ctl.live,
    ctl.permissionMode,
    allowBypass,
    DEFAULT_PERMISSION_MODE,
  );
  const permLabel = PERM_LABEL[permMode] ?? PERM_LABEL[DEFAULT_PERMISSION_MODE];
  // Why "Bypass permissions" can't be picked (null = it can) — judged on what THIS
  // process can run (a remote one may not be a process this Mac started).
  const bypassBlocked = bypassBlockedReason(
    allowBypass,
    ctl.live,
    sessionAllowsBypass(state, ctl.live, ctl.bypassAllowed),
  );

  // "Clean output" is PER-CONVERSATION: the chip shows this conversation's EFFECTIVE
  // value (its own explicit choice, else the global default from Settings → General)
  // and, on toggle, writes an explicit override for THIS conversation only.
  const cleanOutput = useEffectiveCleanOutput(session);

  // Context fill (ring) — shared derivation keyed by stable id, reused by the
  // FlightDeck card's context bar (see useContextData).
  const { ctx: ctxData, plan: planData } = useContextData(session);

  // Real plan-usage % (account-global, NOT per-conversation) + the compact action.
  // The whole backend-aware wiring (usage source, Forfait label, open/refresh/compact)
  // lives in useBackendUsage, SHARED with the Flight Deck card's context meter
  // (CardContext) so the two surfaces can never drift. Claude's `/compact` rides the
  // composer's own send pipeline (optimistic bubble + scroll-to-bottom); `sendText` is
  // declared below — the closure only runs on click, well after initialization.
  // `enabled` guards the AUTOMATIC (background) Claude fetch only — it exists so that
  // merely selecting a never-spawned conversation can't read the OAuth credentials /
  // pop the macOS Keychain. Keyed on `usedKnown` (has this conversation ever reported
  // context tokens?) rather than the window: a first turn in flight, or a reloaded
  // transcript, is unambiguously a conversation the user has already run. Opening the
  // popover by hand still refetches while disabled — that path is a deliberate click.
  const usage = useBackendUsage(session, {
    enabled: ctxData.usedKnown,
    compactClaude: () => sendText("/compact"),
  });

  // Every control routes through the conversations store: it persists the choice
  // (so a pre-spawn pick survives and is applied at spawn) AND pushes it to the live
  // stream when running. The live get_settings read-back then confirms reality.
  const choosePerm = (mode: PermissionMode) =>
    useConversationsStore.getState().setConvPermission(session, mode);

  // Shift+Tab cycles the permission mode, like the Claude Code terminal.
  const cyclePermMode = () => {
    const idx = PERM_CYCLE.indexOf(permMode);
    choosePerm(PERM_CYCLE[(idx + 1) % PERM_CYCLE.length]);
  };

  // The blast must play ONLY when Ultracode really comes on — never eagerly on the
  // click. On a live session it arrives with the core's state event, not with the click,
  // and a switch that doesn't take must animate nothing. So we only record the INTENT
  // here and let the effect below fire iff Ultracode actually turns on.
  const pendingUltraFireRef = useRef(false);

  // Effort and Ultracode are independent (CLI 2.1.284+): neither setter touches the other.
  const applyEffort = (lvl: EffortLevel) =>
    useConversationsStore.getState().setConvEffort(session, lvl);

  const applyUltracode = (on: boolean) => {
    // Switching it off (or on while it already runs) cancels any pending intent.
    pendingUltraFireRef.current = on && !shown.ultracode;
    useConversationsStore.getState().setConvUltracode(session, on);
  };

  // Never let a pending intent leak across a conversation switch. Declared BEFORE the
  // fire-check on purpose: effects in one commit run in declaration order, so if `session`
  // ever changed under a live instance, the reset lands before the fire-check reads the
  // ref — the blast can't fire for the conversation just switched INTO. (Today the pane is
  // remounted per conversation via `key`, so this is defensive rather than load-bearing.)
  useEffect(() => {
    pendingUltraFireRef.current = false;
  }, [session]);

  // Fire the full-screen blast the moment Ultracode ACTUALLY comes on after the user
  // asked for it — driven by the same `shown.ultracode` the switch reads, so the
  // animation and the switch can never disagree. If the switch doesn't take, the intent
  // stays pending and nothing fires.
  useEffect(() => {
    if (shown.ultracode && pendingUltraFireRef.current) {
      pendingUltraFireRef.current = false;
      useUltraBlast.getState().fire();
    }
  }, [shown.ultracode]);

  const chooseModel = (value: string, optionBackend?: BackendKind) => {
    const store = useConversationsStore.getState();
    // The picked option's DECLARED backend is authoritative: the Codex section is fed
    // by the dynamic `model/list` inventory, whose ids owe nothing to our naming
    // heuristics — re-deriving from the id could flip/keep the wrong backend. The
    // `backendOfModel` heuristic remains only for ids arriving WITHOUT an option.
    const nextBackend = optionBackend ?? backendOfModel(value);
    // Picking a model from the OTHER backend on a fresh conversation IS how the
    // backend is chosen: flip kind + model in one shot (the store guards it to the
    // pre-spawn state). Otherwise it's a plain model change on the same backend.
    if (isFresh && nextBackend !== ctl.kind) {
      store.setConvBackend(session, nextBackend, value);
    } else {
      store.setConvModel(session, value);
    }
    // Clamp the effort into what the NEW model supports — for EITHER backend. Switching
    // a fresh Claude conv (effort=max) to a Codex model must drop that Claude-only rung
    // to the Codex model's real top (e.g. xhigh), else the gauge shows "low" while
    // buildCodexControls sends an effort the model rejects. Codex uses its data-driven
    // steps (from model/list); Claude derives them from the model id.
    const steps = nextBackend === "codex" ? codexEfforts[value] : undefined;
    const clamped = clampEffort(effortValue, value, steps);
    if (clamped !== effortValue) applyEffort(clamped);
    // A model that can't run Ultracode (Haiku, the 4.6 generation, any Codex model)
    // switches it off rather than carry a request it would silently drop.
    if ((ctl.ultracode || shown.ultracode) && !ultracodeSupportedFor(value)) applyUltracode(false);
  };
  const chooseEffort = (lvl: EffortLevel) => applyEffort(lvl);

  const autoGrow = () => {
    const ta = taRef.current;
    if (!ta) return;
    // The box scrolls only once its content passes the cap. Left on the default
    // `overflow: auto`, WebKit made it scrollable both ways at a zoom above 100 % even when
    // empty: it lays the placeholder out wider than the box. Measured with the scrollbar
    // off, so a stale one can't narrow the box and inflate the height.
    ta.style.overflowY = "hidden";
    ta.style.height = "auto";
    const needed = ta.scrollHeight;
    ta.style.height = `${Math.min(needed, 160)}px`;
    if (needed > 160) ta.style.overflowY = "auto";
  };

  // Focus the input with the caret at the very end (after appended file mentions).
  const focusAtEnd = () => {
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta || ta.disabled) return;
      ta.focus();
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
      autoGrow();
    });
  };

  // A file dropped from the Finder onto this conversation (FileDropHost) already went
  // through `attachPaths`; it only asks the composer to take the focus — once: the
  // request is consumed here, including when it was made just before we mounted.
  const focusRequest = useFileDrop((s) =>
    s.focusRequest?.convId === session ? s.focusRequest.seq : null,
  );
  useEffect(() => {
    if (focusRequest === null) return;
    useFileDrop.getState().consumeFocus(session);
    focusAtEnd();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest, session]);

  // The "+" button: native multi-file picker (any file / image). In the dev/browser
  // mock there's no native dialog, so fall back to a path prompt (mention only).
  // Routing (image → attachment, anything else → path mention) is `attachPaths`, shared
  // with a Finder drop — and with a paste, via its blob twin — so all three give the
  // same result.
  const pickAndAttach = async () => {
    // Clear the last failure on the CLICK, not when the dialog closes: the OS file panel
    // can be up for a long time, and a stale message sitting there the whole while reads
    // as a live one. Skipped while another batch is still reading — that message is
    // already on screen and is not this click's to erase (attachPaths applies the same
    // rule when it starts).
    if (!useComposerAttachments.getState().reading[session]) setAttachErr(null);
    let paths: string[] = [];
    if (isTauri) {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const sel = await open({ multiple: true, title: "Attach files or images" });
      paths = Array.isArray(sel) ? sel : sel ? [sel] : [];
    } else {
      const p = window.prompt("Path of the file to attach:", "");
      paths = p && p.trim() ? [p.trim()] : [];
    }
    // Resolved HERE, after the dialog settled — see resolveMentionCwd.
    const { mentions } = await attachPaths(session, paths, resolveMentionCwd(), {
      isAlive: convIsAlive,
      // On a paired server a non-image file is copied there and the server's path mentioned.
      upload: remoteUploadFor(session),
    });
    if (mentions > 0) focusAtEnd();
  };

  // Paste an image (screenshot / copied file) → attachment, through the SAME pipeline as
  // the "+" button and a Finder drop (send lock, deadline, size ceiling, merged errors):
  // a paste that read its own way would drift from the other two. Only preventDefault
  // when we actually consumed image data, so plain text paste is untouched.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const blobs: { blob: Blob; name: string }[] = [];
    for (const it of Array.from(items)) {
      if (it.kind === "file" && it.type.startsWith("image/")) {
        const f = it.getAsFile();
        if (f) blobs.push({ blob: f, name: f.name && f.name.trim() ? f.name : "Pasted image" });
      }
    }
    if (!blobs.length) return;
    e.preventDefault();
    void attachBlobs(session, blobs, { isAlive: convIsAlive });
  };

  // A restored/re-seeded draft can be multi-line; the textarea defaults to one row, so size
  // it to the content on mount, on conversation switch, AND whenever the draft text changes
  // out-of-band (a rewind re-seeds this same conversation's composer via the store, with no
  // DOM change event to trigger autoGrow) rather than leaving it clipped/scrolled. Typing
  // already calls autoGrow in onChange, so the extra run per keystroke is a harmless re-measure.
  useEffect(() => {
    autoGrow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, text]);

  // Core send: the typed text plus any joined images. Empty-empty is a no-op (the
  // send button is gated on it too), but text-empty-with-images IS a valid send.
  const sendMessageNow = (t: string, images: UserTurnImage[], opts?: { keepDraft?: boolean }) => {
    if (!t && images.length === 0) return;
    // NO busy gate: sending while the agent is working is supported and desirable.
    // The `claude` CLI natively queues a user message received mid-turn and injects
    // it at the next loop boundary (after a tool_result batch, before the next model
    // call), wrapped in "The user sent a new message while you were working: … /
    // IMPORTANT: After completing your current task, you MUST address the user's
    // message above." Holding it app-side until the turn ends would defeat that
    // mid-turn injection — the agent must see it in-flight, not only at the end.
    // Sending also (re)starts the stream lazily if the session is off/ended.
    // `/goal` handling splits by intent. A goal that SETS a condition is a substantive
    // instruction the user wants to SEE, so it shows in the thread as a "Goal set" card
    // (`goal: "set"` → optimistic bubble, but still no auto-title/summary — it's a directive,
    // not a topic). Clearing / bare-status stay pure chip plumbing (`goal: "plumbing"` → fully
    // silent, matching the reloaded thread which drops those). `markGoalSeen` arms the turn-edge
    // refetch so the target chip picks up a freshly set goal without every goalless conversation
    // paying a per-turn transcript read.
    // ⚠️ CLAUDE ONLY. `/goal` is a Claude-native local command: only there is its echo
    // masked (live and on reload) and only there does a goal chip stand in for it. On
    // Codex the very same text is an ordinary prompt the model answers, so the plumbing
    // must stay off — otherwise the silent path would swallow the bubble and leave an
    // assistant reply hanging under no visible question.
    const goalCmd = !isCodex && isGoalCommand(t);
    if (goalCmd) markGoalSeen(session);
    const goalKind = goalCmd
      ? parseGoalCommand(t)?.action === "set"
        ? ("set" as const)
        : ("plumbing" as const)
      : undefined;
    // (The optimistic placeholder name is set by the send path itself — see
    // `sendConversationMessage`, which skips it for a `/goal` exactly as this did.)
    // The worktree toggle only applies to the very first spawn of a conversation.
    // `queued`: busy at send time → the CLI will inject this mid-turn, so the
    // bubble shows a "pending" badge until the turn ends.
    // Never on a server folder (the toggle is refused there — see `worktree` below).
    send.mutate({
      text: t,
      images,
      worktree: useWorktree && isFresh && !repoIsRemote,
      queued: busy,
      goal: goalKind,
    });
    // `/reload-skills` makes the CLI re-scan on-disk skills; mirror that in the
    // `/` menu by re-fetching this cwd's catalogue (a fresh spawn reads disk
    // afresh), overwriting the once-per-session cache. Fire-and-forget.
    if (isReloadSkillsCommand(t)) void refetchSlashCommands(commandsPlace);
    // `keepDraft` is for a send that did NOT come from the input — a custom composer
    // button firing its own canned text. Clearing there would silently destroy whatever
    // the user was in the middle of typing, and nothing they did asked for that. Such a
    // send carries no images either, so the joined ones must survive too.
    if (!opts?.keepDraft) {
      setText("");
      // Joined images were consumed by this send — drop them so they don't ride the
      // next message.
      useComposerAttachments.getState().clear(session);
      setAttachErr(null);
      histNav.current = IDLE_NAV;
      setSlashToken(null);
      requestAnimationFrame(autoGrow);
    }
    // Sending always snaps the thread to the bottom, even if the user had scrolled
    // up — this re-engages stick-to-bottom so the incoming reply stays in view.
    onSent?.();
  };

  // Text-only send (slash-command run, `/compact`) — never carries attachments.
  const sendText = (raw: string) => sendMessageNow(raw.trim(), []);

  // ---- What a custom composer button is allowed to do -------------------------------

  /** Drop text in at the caret, leaving the draft (and the rest of the line) alone. */
  const insertAtCaret = (t: string, caretOffset: number | null) => {
    const ta = taRef.current;
    const from = ta ? ta.selectionStart : text.length;
    const to = ta ? ta.selectionEnd : text.length;
    const next = text.slice(0, from) + t + text.slice(to);
    const caret = from + (caretOffset ?? t.length);
    setText(next);
    setSlashDismissed(false);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
      autoGrow();
    });
  };

  const buttonHandlers: ActionHandlers = {
    insert: insertAtCaret,
    // A button's send never consumes the draft (see `keepDraft` in sendMessageNow).
    send: (t) => sendMessageNow(t.trim(), [], { keepDraft: true }),
    compact: () => usage.onCompact?.(),
    // The SAME mutation the composer's own stop button fires. Two buttons labelled
    // "stop" that behaved differently would be a trap.
    interrupt: () => interrupt.mutate(),
  };

  /** Apply a saved configuration. Each field routes through the SAME setter the chip
   *  uses, so a button and the menu can't diverge (and a model change still decides the
   *  backend exactly as picking it by hand would). */
  const applyConfig = (cfg: ConfigArg) => {
    if (cfg.model) chooseModel(cfg.model, backendOfModel(cfg.model));
    if (cfg.effort) chooseEffort(cfg.effort as EffortLevel);
    if (cfg.ultracode !== undefined) applyUltracode(cfg.ultracode);
    if (cfg.permission) choosePerm(cfg.permission);
  };

  // Everything the availability rules read, as data. `commands` stays null until the
  // catalogue for this cwd is known — "not looked yet" must not read as "missing".
  const actionEnv: ActionEnv = {
    backend,
    locked,
    live: ctl.live,
    // ⚠️ An EMPTY catalogue means "not loaded yet", not "this repo has no commands": a
    // loaded one always carries the built-ins. Mapping empty → null keeps a button from
    // being refused during the cold-start window before the catalogue arrives.
    commands: commands.length ? commands.map((c) => c.name) : null,
    effortsFor: (model) =>
      backendOfModel(model) === "codex"
        ? (codexEfforts[model] ?? effortLevelsForModel(model))
        : effortLevelsForModel(model),
    currentModel: modelId,
    bypassBlocked,
    // The reply modal mounts a bare pane with no side-panel region (same reason it
    // makes file mentions inert), so panel actions must refuse there rather than flip
    // the persisted layout flags invisibly.
    hostHasPanels: hasPanels,
    ideBlocked,
  };

  // The composer's primary send (button / Enter): text + this conversation's
  // joined images, stripped of their local ids for the wire + optimistic bubble.
  const doSend = () => {
    // A pasted image is still being read — don't send yet, or it would go out on the
    // NEXT message instead (the async add lands after this send's clear).
    if (attaching) return;
    sendMessageNow(
      text.trim(),
      attachmentsFor(session).map((a) => ({
        mediaType: a.mediaType,
        dataBase64: a.dataBase64,
        name: a.name,
      })),
    );
  };

  /**
   * Accept a slash command from the menu. Mirrors the VS Code extension:
   *  - a bare `/cmd` at the start of the input, taken with Enter/click → RUN it
   *    now (send `/cmd`);
   *  - taken with Tab, or with text before the `/` → INSERT `/cmd ` so arguments
   *    can be typed, caret placed right after.
   */
  const pickCommand = (cmd: SlashCommand, viaTab: boolean) => {
    if (!slashToken) return;
    const before = text.slice(0, slashToken.start);
    const after = text.slice(slashToken.end);
    const hasTextBefore = before.trim().length > 0;

    if (!viaTab && !hasTextBefore) {
      const rest = after.trim();
      sendText(rest ? `/${cmd.name} ${rest}` : `/${cmd.name}`);
      return;
    }

    const insert = `/${cmd.name} `;
    const next = before + insert + (after.startsWith(" ") ? after.slice(1) : after);
    const caret = before.length + insert.length;
    setText(next);
    setSlashToken(null);
    setSlashDismissed(false);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(caret, caret);
      autoGrow();
    });
  };

  /** Take the suggestion: it becomes the draft, caret at its end, ready to edit or send. */
  const acceptSuggestion = (t: string) => {
    histNav.current = IDLE_NAV;
    setText(t);
    setSlashToken(null);
    setSlashDismissed(false);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(t.length, t.length);
      autoGrow();
    });
  };

  /** Fill the composer with a recalled message and park the caret at its end. */
  const applyRecall = (res: RecallResult) => {
    histNav.current = res.nav;
    setText(res.text);
    setSlashToken(null);
    setSlashDismissed(false);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
      autoGrow();
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // While the `/` menu is open it owns the navigation/commit keys.
    if (slashOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashActive((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashActive((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        pickCommand(slashMatches[activeIdx], e.key === "Tab");
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }
    // ⇧Tab cycles the safety selector: Claude's permission mode, or Codex's
    // sandbox/approval PRESET — the same muscle-memory across both backends.
    if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      if (backend === "claude") cyclePermMode();
      else cyclePreset();
      return;
    }
    // Tab takes the suggestion. Only while it shows (an empty box), so Tab keeps moving
    // focus everywhere else, and the `/` menu above has already had its turn.
    const bareTab =
      e.key === "Tab" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
    if (bareTab && ghost && !e.nativeEvent.isComposing) {
      e.preventDefault();
      acceptSuggestion(ghost);
      return;
    }
    // ↑/↓ recall previously-sent messages, shell-style — but only at the field's
    // edge (caret on the first line for ↑, last line for ↓) so multi-line editing
    // and the modifier combos (⌥/⌘/⇧ + arrow = caret/selection) keep working.
    const bareArrow = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
    if (e.key === "ArrowUp" && bareArrow) {
      const ta = e.currentTarget;
      if (caretOnFirstLine(ta.value, ta.selectionStart ?? 0)) {
        const res = recallPrev(history, histNav.current, text);
        if (res) {
          e.preventDefault();
          applyRecall(res);
          return;
        }
      }
    }
    if (e.key === "ArrowDown" && bareArrow) {
      const ta = e.currentTarget;
      if (
        histNav.current.index !== null &&
        caretOnLastLine(ta.value, ta.selectionEnd ?? ta.value.length)
      ) {
        const res = recallNext(history, histNav.current);
        if (res) {
          e.preventDefault();
          applyRecall(res);
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      doSend();
    }
  };


  // ---- The bar, as data -------------------------------------------------------------
  // Every control keyed by id, so ONE table decides what renders, in which order and in
  // which display mode — and so Settings can mount THIS bar as its editable preview
  // instead of a mock-up that would drift from it.
  const compactLeft = useComposerBar((s) => s.compactLeft);
  const hiddenIds = useComposerBar(useShallow((s) => s.hidden));
  const rightOrder = useComposerBar(useShallow((s) => s.rightOrder));
  const customButtons = useComposerBar(useShallow((s) => s.customs));
  const [leftRun, leftRights] = leftGroups(backend);
  const rightIds = useMemo(
    () =>
      orderedRight(rightOrder, new Set(hiddenIds), customButtons).filter((id) => {
        const chip = chipById(id);
        return !chip || appliesToBackend(chip, backend);
      }),
    [rightOrder, hiddenIds, customButtons, backend],
  );
  const customById = useMemo(
    () => new Map(customButtons.map((c) => [c.id, c] as const)),
    [customButtons],
  );
  const chipNodes: Partial<Record<NativeChipId, ReactNode>> = {
    // Model picker — UNIFIED across backends: choosing a model IS how the backend
    // is chosen (a Codex model ⇒ a Codex conversation). Sections per backend
    // (Claude / Codex), the chip wears the matching brand mark. While fresh, both
    // backends are offered so the pick sets the backend; once a message is sent the
    // backend is frozen and the picker locks to it (see modelsForPicker).
    model: (
      <Menu
        up
        trigger={
          <ModelFace backend={backend} modelId={modelId} />
        }
      >
        {pickerGroups.map((g) => (
          <Fragment key={g.backend}>
            <MenuLabel>
              <span className="wf-mi-lbl-brand">
                {g.backend === "codex" ? <CodexMark /> : <ClaudeMark />}
                {g.label}
                {/* Definitive logged-out flag only (a failed probe shows nothing) —
                    picking a model of a disconnected backend WILL fail on send. */}
                {(g.backend === "codex" ? loggedOut.codex : loggedOut.claude) ? (
                  <span className="wf-mi-lbl-warn">not connected</span>
                ) : null}
              </span>
            </MenuLabel>
            {g.models.map((m) => {
              const floor = machineId && m.backend === "claude" ? modelFloorReason(m, serverCli, modelWhere) : null;
              return (
                <MenuItem
                  key={m.value}
                  on={modelFamily(modelId) === m.value}
                  disabled={!!floor && modelFamily(modelId) !== m.value}
                  hint={floor ? `needs ${m.minCli}` : undefined}
                  onClick={() => chooseModel(m.value, m.backend)}
                >
                  {m.label}
                </MenuItem>
              );
            })}
            {g.backend === "claude"
              ? (() => {
                  const floors = machineId
                    ? g.models.map((m) => modelFloorReason(m, serverCli, modelWhere)).filter((r): r is string => !!r)
                    : [];
                  const notes = [...(modelDrift ? [modelDrift] : []), ...floors.slice(0, 1)];
                  return notes.map((n) => (
                    <div key={n} className="cv-perm-note">
                      {n}
                    </div>
                  ));
                })()
              : null}
          </Fragment>
        ))}
        {/* Once locked, the other backend is gone from the list — say why, so a user
            who saw both sections before the first message understands. */}
        {locked && codexAvailable ? (
          <MenuItem disabled>Backend locked after the first message</MenuItem>
        ) : null}
      </Menu>

    ),
    // Effort gauge — BOTH backends (levels are backend-aware: Claude adds max, Codex is
    // low→xhigh, its top models add max+ultra; renders nothing when the model has no
    // effort, e.g. Haiku). Claude pushes it live; Codex applies it as the next turn's
    // override. The Ultracode switch under it is Claude-only.
    effort: (
      <EffortGauge
        model={modelId}
        value={effortValue}
        onChange={chooseEffort}
        ultracode={
          backend === "codex"
            ? undefined
            : {
                on: shown.ultracode,
                available: shown.ultracodeAvailable,
                unavailableReason: shown.ultracodeUnavailableReason,
                onChange: applyUltracode,
              }
        }
        efforts={
          backend === "codex"
            ? // Data-driven from the selected model; fall back to the per-model static
              // ladder (CODEX_EFFORTS, keyed per model id) so a Codex conv
              // shows the right rungs even if its persisted model id isn't in the dynamic
              // list — and never Claude-only tiers.
              (codexEfforts[modelId] ?? effortLevelsForModel(modelId))
            : undefined
        }
      />

    ),
    permission: (
      /* Claude permission mode (set_permission_mode). ⇧Tab cycles modes. Colour-coded. */
      <Menu
        up
        trigger={
          <PermissionFace mode={permMode} label={permLabel} title={chordLabel("Permission mode — ⇧Tab to change")} />
        }
      >
        <MenuLabel>{chordLabel("Permission mode · ⇧Tab")}</MenuLabel>
        {PERM_OPTS.map(([label, value]) => {
          const blocked = value === "bypassPermissions" && bypassBlocked;
          return (
            <MenuItem
              key={value}
              on={permMode === value}
              disabled={!!blocked}
              onClick={blocked ? undefined : () => choosePerm(value)}
            >
              <span className="cv-perm-dot" style={{ background: PERM_TONE[value] }} />
              {label}
            </MenuItem>
          );
        })}
        {/* The reason lives OUTSIDE the disabled row on purpose: a disabled button
            takes no pointer events (a `title` would never show) and is dimmed to
            .36 opacity, which would bury the one sentence that explains the refusal. */}
        {bypassBlocked ? <div className="cv-perm-note">{bypassBlocked}</div> : null}
      </Menu>
    ),
    // Safety PRESET = sandbox × approval, like OpenAI's VS Code dropdown. The
    // chip is colour-coded per preset (like Claude's permission mode), ⇧Tab
    // cycles (same muscle-memory).
    codexSafety: (
      <Menu
        up
        trigger={
          <CodexSafetyFace preset={codexCtl.preset} title={chordLabel("Codex safety (sandbox × approval) — ⇧Tab to change")} />
        }
      >
        <MenuLabel>{chordLabel("Codex safety · ⇧Tab")}</MenuLabel>
        {PRESET_ORDER.map((p) => (
          <MenuItem
            key={p}
            on={codexCtl.preset === p}
            hint={CODEX_PRESETS[p].hint}
            onClick={() => useCodexControls.getState().set(session, { preset: p })}
          >
            <span className="cv-perm-dot" style={{ background: CODEX_PRESETS[p].tone }} />
            {CODEX_PRESETS[p].label}
          </MenuItem>
        ))}
      </Menu>
    ),
    // Service tier ("Fast") — a per-turn speed/priority override, shown ONLY when the
    // selected model advertises a real choice (≥2 tiers). Parity with the Codex-native
    // Fast tier; the chip lights up when a non-default (faster) tier is active.
    codexSpeed: (() => {
        const tiers = codexTiers[modelId] ?? [];
        if (tiers.length < 2) return null;
        const defaultTier = codexDefaultTier[modelId] ?? null;
        const currentId = codexCtl.serviceTier ?? defaultTier;
        const current = tiers.find((t) => t.id === currentId) ?? null;
        const boosted = currentId != null && currentId !== defaultTier;
        return (
          <Menu
            up
            trigger={
              <CodexSpeedFace name={current?.name || "Speed"} boosted={boosted} title="Codex speed (service tier) — per-turn override" />
            }
          >
            <MenuLabel>Codex speed</MenuLabel>
            {tiers.map((t) => (
              <MenuItem
                key={t.id}
                on={currentId === t.id}
                hint={t.description || undefined}
                onClick={() =>
                  useCodexControls.getState().set(session, {
                    // Default tier → clear (follow the model default); else store the id.
                    serviceTier: t.id === defaultTier ? undefined : t.id,
                  })
                }
              >
                {t.name || t.id}
              </MenuItem>
            ))}
          </Menu>
        );
    })(),
    // The remaining Codex-only settings folded into ONE menu to keep the composer
    // tidy: network access (sandbox), reasoning-summary verbosity, personality.
    codexOptions: (
      <Menu
        up
        trigger={
          <CodexOptionsFace title="Codex options — network access, reasoning summary, personality" />
        }
      >
        <MenuLabel>Sandbox network</MenuLabel>
        <MenuItem
          on={codexCtl.network}
          icon="globe"
          onClick={() =>
            useCodexControls.getState().set(session, { network: !codexCtl.network })
          }
        >
          Network access
        </MenuItem>
        <MenuLabel>Reasoning summary</MenuLabel>
        {CODEX_SUMMARY_OPTS.map(([label, value]) => (
          <MenuItem
            key={value}
            on={codexCtl.summary === value}
            onClick={() => useCodexControls.getState().set(session, { summary: value })}
          >
            {label}
          </MenuItem>
        ))}
        <MenuLabel>Personality</MenuLabel>
        {CODEX_PERSONALITY_OPTS.map(([label, value]) => (
          <MenuItem
            key={value}
            on={codexCtl.personality === value}
            onClick={() => useCodexControls.getState().set(session, { personality: value })}
          >
            {label}
          </MenuItem>
        ))}
      </Menu>
    ),
    // Output style — how Claude writes its responses (Default / Concise / …). A
    // USER-GLOBAL Claude setting (not per-conversation): the chip reads and writes the one
    // global value, so picking here changes every conversation. Claude only — the bar's
    // backend filter keeps it off Codex, so no guard here.
    // Claude account — which subscription this conversation's turns are billed against.
    // Renders nothing while only one account exists, so a single-account setup is
    // untouched. Separate from the model picker on purpose (what answers ≠ who pays).
    account: <AccountChip session={session} />,
    outputStyle: <OutputStyleChip session={session} />,
    // Artifacts index — every artifact Claude published in THIS conversation, with its
    // versions. Renders only when there is ≥1 (Codex conversations never yield any).
    // Read-only toward claude.ai (surfaces the transcript; never republishes).
    artifacts: stateInPanel && artifactsOn ? null : (
      // `hasPanels` IS the "does this host have a side region?" signal the pane already
      // threads down (it is `!inertMentions`), so the chip is told rather than made to guess.
      <ArtifactsChip session={session} inert={!hasPanels} />
    ),
    // Extensions panel — what this conversation's Claude sees (MCP + live
    // status, plugins, skills, sub-agents), like /mcp. Scans the session's
    // current cwd so a worktree shows its own config.
    extensions: sessionLive ? (
      <ExtensionsFace
        onClick={() =>
          openExtensions({
            kind: "conversation",
            backend,
            path: state?.cwd ?? cwd ?? ".",
            title: convName,
            session,
          })
        }
        title="This conversation's extensions — MCP (live status), plugins, skills, sub-agents"
      />
    ) : (
      // A disabled button never shows its own title: the app's tooltip carries the reason.
      <Tooltip
        content={EXTENSIONS_NOT_STARTED}
        label="Extensions — available once the conversation has started"
      >
        <ExtensionsFace disabled />
      </Tooltip>
    ),
    // Clean-output toggle — fold each round's work behind a "Claude's work"
    // block so only the final message stays in clear. PER-CONVERSATION: the toggle
    // writes THIS conversation's explicit override (the global default lives in
    // Settings → General). On-state borrows the accent like the worktree checkbox.
    cleanOutput: (
      <CleanOutputFace
        on={cleanOutput}
        onClick={() =>
          useConversationsStore.getState().setConvCleanOutput(session, !cleanOutput)
        }
        title="Clean output (this conversation) — show only the final message of each response; fold the intermediate work (tools, thinking, steps)"
      />
    ),
    // Remote control — bridge this conversation to a phone/web. Backend-aware:
    // Claude rides its control channel (→ a claude.ai/code URL); Codex uses its native
    // `remoteControl/enable` (→ a device-pairing code). The chip adapts its active menu
    // to the backend.
    remoteControl: (
      <RemoteControlChip session={session} backend={backend} worktreeOnSpawn={useWorktree && isFresh && !repoIsRemote} />
    ),
    // Active `/goal` — a target button; click opens a popover with the condition + a clear
    // button. Renders nothing when no goal is active. Claude only (Codex has no `/goal`).
    goal: !isCodex && !(stateInPanel && goalOn) ? <GoalChip convId={session} /> : null,
    // Worktree checkbox — only before the session spawns (first message).
    // Explicit empty/checked box so the on/off state is unambiguous.
    // On a server folder it stays visible but refused, with the reason: the app creates
    // worktrees with this Mac's git, so it would branch the wrong machine.
    worktree: isFresh ? (
      repoIsRemote ? (
        <WorktreeFace
          checked={false}
          blocked
          onClick={() => {
            // Named at click time (a stable read, not one more subscription on the composer).
            const server = convServerName(useConversationsStore.getState(), session);
            useAppErrors
              .getState()
              .pushError(
                "Can't start this conversation in a new worktree",
                server ? worktreesUnavailable(server) : SERVER_WORKTREE_UNSUPPORTED,
              );
          }}
          title={SERVER_WORKTREE_UNSUPPORTED}
        />
      ) : (
        <WorktreeFace
          checked={useWorktree}
          onClick={() => setUseWorktree((v) => !v)}
          title="Start this conversation in a new git worktree"
        />
      )
    ) : null,
  };

  return (
    <div className="cv-composer">
      {/* This card's header band — at most one, picked by `ComposerBand`: an unreachable
          remote server, else the conversation's settled status (review / question / error /
          background). It also tints the card's border via CSS `:has()`. Its own leaf: the
          composer never re-renders on a status or machine-health change. */}
      <ComposerBand session={session} />
      {slashOpen ? (
        <SlashCommandMenu
          items={slashMatches}
          activeIndex={activeIdx}
          onHover={setSlashActive}
          onPick={(cmd) => pickCommand(cmd, false)}
        />
      ) : null}
      {/* `attaching` earns its own row even with nothing attached yet: while a read is in
          flight the send button is disabled, and a disabled control's tooltip never shows —
          without this line a stalled read would be a silently dead composer. */}
      {attachments.length > 0 || attachErr || attaching ? (
        <div className="cv-attach-row">
          {attachments.map((a) => (
            <div key={a.id} className="cv-attach" title={a.name}>
              <img className="cv-attach-thumb" src={imageDataUrl(a)} alt={a.name ?? "image"} />
              <span className="cv-attach-name">{a.name ?? "image"}</span>
              <button
                type="button"
                className="cv-attach-x"
                title="Remove"
                aria-label="Remove attachment"
                onClick={() => useComposerAttachments.getState().remove(session, a.id)}
              >
                <Ico name="x" className="sm" />
              </button>
            </div>
          ))}
          {attaching ? (
            <span className="cv-attach" aria-live="polite">
              <span className="cv-attach-name">
                {/* On a server the batch may be copying files there (minutes on a slow link):
                    name where they go. A stable read, not one more composer subscription. */}
                {attachingFor(convServerName(useConversationsStore.getState(), session))}
              </span>
            </span>
          ) : null}
          {attachErr ? <span className="cv-attach-err">{attachErr}</span> : null}
        </div>
      ) : null}
      <div className="cv-input">
        <button
          type="button"
          className="cv-add"
          onClick={() => void pickAndAttach()}
          title="Attach a file or image"
          aria-label="Attach a file or image"
        >
          <Ico name="plus" className="sm" />
        </button>
        <div className={styles.field}>
          <textarea
            ref={taRef}
            className={ghost ? `${styles.ta} ${styles.ghost}` : styles.ta}
            rows={1}
            value={text}
            placeholder={
              ghost ??
              (busy
                ? "The agent is working — your message will be picked up along the way…"
                : "Ask the agent, @ for a file, / for a command…")
            }
            onChange={(e) => {
              // Genuine typing exits history navigation: the edited text becomes the
              // new live draft (a later ↑ re-stashes it and starts from the newest).
              histNav.current = IDLE_NAV;
              setText(e.target.value);
              setSlashDismissed(false);
              syncSlashToken(e.currentTarget);
              autoGrow();
            }}
            onSelect={(e) => syncSlashToken(e.currentTarget)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            aria-label="Message"
          />
          {/* The suggestion is DRAWN here rather than by the placeholder (which stays, hidden,
              for screen readers), so the keys that take or drop it can sit right where its
              text ends — before the text they read as unrelated to it. A long suggestion
              ellipsizes and the keys stay pinned at the right edge. Clicks fall through to the
              textarea, except on the keys, which keep the focus in the box. */}
          {ghost ? (
            <div className={styles.ghostLine} aria-hidden="true">
              <span className={styles.ghostText}>{ghost}</span>
              <span className={styles.ghostKeys}>
                <button
                  type="button"
                  tabIndex={-1}
                  className={styles.keyHint}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => acceptSuggestion(ghost)}
                  title="Use this suggestion (Tab)"
                >
                  ⇥ Tab
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  className={styles.keyHint}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => clearPromptSuggestion(session)}
                  title="Dismiss this suggestion (Esc)"
                >
                  Esc
                </button>
              </span>
            </div>
          ) : null}
        </div>
        {/* While busy with an empty box (no text AND no attachments), the action is
            "interrupt". As soon as there is something to send — text or a joined image,
            busy or not — it's a send button: a message sent mid-turn is natively queued
            by the CLI and injected at the next loop boundary. Idle with an empty box right
            after a stop, it is "Continue" (see `offersContinue`). */}
        {busy && emptyBox ? (
          <button className="cv-send" onClick={() => interrupt.mutate()} title="Interrupt">
            <Ico name="stop" className="sm" />
          </button>
        ) : offersContinue ? (
          <button
            className={`cv-send ${styles.continue}`}
            onClick={() => {
              if (Date.now() - turnEndedAt.current < CONTINUE_GUARD_MS) return;
              sendText(CONTINUE_MESSAGE);
            }}
            title={`Send “${CONTINUE_MESSAGE}”`}
            aria-label={`Send “${CONTINUE_MESSAGE}”`}
          >
            <Ico name="play" className="sm" />
          </button>
        ) : (
          <button
            className="cv-send"
            onClick={doSend}
            disabled={(!text.trim() && attachments.length === 0) || attaching}
            title={busy ? "Send — the agent will handle it along the way" : "Send"}
          >
            <Ico name="send" className="sm" />
          </button>
        )}
      </div>

      <div className="cv-comp-foot">
        {leftRun.map((c) => (
          <ChipSlot key={c.id} compact={compactLeft[c.id] === true}>
            {chipNodes[c.id as NativeChipId]}
          </ChipSlot>
        ))}
        <span className="cv-foot-sep" />
        {leftRights.map((c) => (
          <ChipSlot key={c.id} compact={compactLeft[c.id] === true}>
            {chipNodes[c.id as NativeChipId]}
          </ChipSlot>
        ))}
        <span style={{ marginLeft: "auto" }} />
        {rightIds.map((id) => {
          const custom = customById.get(id);
          return custom ? (
            <CustomComposerButton
              key={id}
              button={custom}
              convId={session}
              env={actionEnv}
              handlers={buttonHandlers}
              applyConfig={applyConfig}
            />
          ) : (
            // ChipSlot carries the icon-only ("compact") flag; it is display:contents, so
            // the plain icon-only right chips are unaffected — only labelled ones (today
            // just outputStyle) collapse to their icon when the user compacts them.
            <ChipSlot key={id} compact={compactLeft[id] === true}>
              {chipNodes[id as NativeChipId]}
            </ChipSlot>
          );
        })}
        <ContextRing
          ctx={ctxData}
          plan={isCodex ? null : planData}
          onCompact={usage.onCompact}
          usage={usage.usage}
          usageLoading={usage.usageLoading}
          usageError={usage.usageError}
          usageUpdatedAt={usage.usageUpdatedAt}
          usageBackend={usage.usageBackend}
          onOpenUsage={usage.onOpenUsage}
          onRefreshUsage={usage.onRefreshUsage}
        />
      </div>
    </div>
  );
});

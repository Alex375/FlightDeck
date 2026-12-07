// Real conversation management: repos (working folders) and the conversations
// the user started in them. Each conversation IS a live `claude` session (one
// spawned process). Conversations are grouped by repo in the sidebar.
//
// Identity: a conversation's `id` is a STABLE uuid generated at creation and
// persisted — it is the identity the whole app keys off and never changes. The
// live Rust session handle (`session-N`) is a SEPARATE, in-memory-only field
// (`handle`) that is remapped on every restart and never persisted. Other
// services can therefore reference a conversation by an id independent of both
// SQL and the transport.
//
// Persistence: repos + conversation metadata (incl. the claude session_id for
// --resume) + the active selection live in the Rust core's SQLite db, behind the
// IPC commands. This store is the in-memory cache + the single persistence
// adapter: each mutation mirrors itself to the core (best-effort, off the hot
// path). The conversation MESSAGES are NOT stored here: on resume we rebuild them
// from Claude's own on-disk transcript via `loadSessionHistory`. `claude --resume`
// does NOT re-stream past messages, so the live event path delivers nothing for an
// existing conversation — reading the transcript is what fills it back in.
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { uid } from "../util/id";
import { commands } from "../ipc/client";
import { outcome, type Outcome } from "../ipc/outcome";
import type { AddressCandidate, ContextFill, ConversationItem, ConversationRecord, DiskConversation, ForkOutcome, GeneratedKey, MachineRecord, MachineRemoval, PermissionMode, FolderListing, RepoRecord, RewindOutcome } from "../ipc/client";
import { fileReadErrorText } from "../features/conversation/remoteRead";
import type { ReminderKind } from "../agent/status";
import { serverSessionOutlives } from "../agent/sessionEnd";
import { useConversationStore } from "./conversationStore";
import { useBackgroundTasksStore } from "./backgroundTasksStore";
import { useWorkflowLiveStore } from "./workflowLive";
import { useWorkflowJournalStore } from "./workflowJournal";
import { useWorkflowProgressStore } from "./workflowProgress";
import { useRemoteControlStore } from "./remoteControl";
import { refreshActiveGoal, useGoalStore } from "./goalStore";
import { useCodexPlanUsageStore } from "./codexPlanUsage";
import { useLastMessageSummaryStore } from "./lastMessageSummary";
import { clearPromptSuggestion, noteSuggestionsOptIn } from "./promptSuggestions";
// The user's configured defaults (Settings → Models) — per backend, so a Codex
// conversation is always seeded with a real Codex wire id (a Claude alias would be
// rejected at thread/start) and vice versa. Read through these helpers, never captured
// at module load: a conversation created after the setting changes must seed the NEW
// value. modelPrefs only imports `BackendKind` as a TYPE from here (erased at runtime),
// so this value edge is acyclic.
import { defaultEffortFor, defaultModelFor } from "./modelPrefs";
import { FACTORY_CLAUDE_MODEL, modelFamily } from "../features/conversation/models";
import { userMessagePreviewText } from "../features/conversation/userText";
import { isServerBusyError } from "../features/settings/serverBootstrapModel";
import { useAppErrors } from "./appErrors";
import { rewindForkUnavailable, serverLabel } from "./remoteGates";
import { announceFolderRoutingRepair } from "./folderRouting";
import {
  autoBackgroundTasksEnabled,
  bypassPermissionsAllowed,
  codeModeForNewConversations,
  denyInsteadOfPromptingEnabled,
} from "./permissions";
import { agentServerEnabled } from "./appControl";
import { beginAppStop, endAppStop } from "./stopIntent";
import { markConversationsBooted } from "./bootSignal";
import { probeMachine } from "./machineHealth";
import {
  defaultAccountForNewConversation,
  noteManualAccountPick,
  toAccountSummary,
  useClaudeAccountList,
  useClaudeAccountPrefs,
} from "./claudeAccounts";
import { getCachedWindow, clearCachedWindow, clearAllCachedWindows } from "./contextWindowCache";
import { clearAllRemoteStreams, forgetRemoteStream, remoteStreamMarks } from "./remoteStreams";
import { clearAllPermissionPicks, clearPermissionPick, markPermissionPick, permissionPickPending } from "./permissionPicks";
import { clearTodoBarOpen, clearAllTodoBarOpen } from "./todoBarUi";
import { clearComposerDraft, clearAllComposerDrafts, useComposerDrafts } from "./composerDrafts";
import {
  clearComposerAttachments,
  clearAllComposerAttachments,
} from "../features/conversation/composerAttachments";
import {
  clearArtifactsCache,
  clearAllArtifactsCache,
} from "../features/conversation/artifacts";
import { clearAllTelemetryCache, clearTelemetryCache } from "../features/conversation/telemetry";
import { clearAllLinkedCache, clearLinkedCache } from "../features/conversation/linkedConversations";
import { clearCodexControls, clearAllCodexControls } from "../features/conversation/codexControls";
import { clearAllPolicy, clearConvPolicy, sessionOverridesForConv } from "./mcpPolicy";
import { clearWorkFold, clearAllWorkFold } from "./workFold";
import {
  clearPlanAnnotations,
  clearAllPlanAnnotations,
  snapshotPlanAnnotations,
  restorePlanAnnotations,
  type PlanConvSnapshot,
} from "./planAnnotations";
import { clearSidebarFold, clearAllSidebarFold } from "./sidebarFold";
import {
  clearManualOrderConversation,
  clearManualOrderRepo,
  clearAllManualOrder,
  useOrderSlot,
  slotFor,
  manualIndex,
  manualConvIndex,
  manualComparator,
  type OrderBlob,
} from "./manualOrder";
import { useDisplay } from "./display";
import { disposeTerminal, disposeAllTerminals } from "../features/terminal/cleanup";
import { useGitViewStore } from "../features/git/gitViewStore";
import { clearMentionCache } from "../features/conversation/mentionCache";
import { worktreeCwdFromTranscript } from "../features/git/worktree";
import { useMemo } from "react";
import { MACHINE } from "../ui/platform";
import { abortLaunchFor, launchLockFor, launchLockedMessage } from "./launchLocks";

export const DEFAULT_CONV_NAME = "New conversation";

/**
 * C9: the title to thread into a REMOTE spawn's `attach --title` (Rust
 * `SpawnFlags.conversationTitle`) — `null` while the conversation is still on its
 * own untitled placeholder ({@link DEFAULT_CONV_NAME}). The daemon writes whatever
 * non-blank title it's given AUTHORITATIVELY (overwrites), including its own
 * ai-title backfill for a still-untitled conversation — stamping the placeholder
 * there at every spawn would permanently poison that backfill with a string no more
 * useful than what it already shows for an empty title. Exported for its own unit
 * test.
 */
export function conversationTitleForSpawn(name: string): string | null {
  return name === DEFAULT_CONV_NAME ? null : name;
}

// Product defaults for a conversation's controls — also the spawn defaults the
// Rust core falls back to. A conversation seeds these at creation; the composer
// uses the same values as its display fallback, so UI and stream never disagree.
//
// FACTORY values: what the app ships with. The user can move the model and the effort
// in Settings → Models, so anything seeding a conversation reads `defaultModelFor` /
// `defaultEffortFor` (store/modelPrefs) instead of these constants — which stay as the
// last-resort floor and as what "Reset" returns to.
//
// The newest Opus, via its family alias (`opus`) — derived from the catalogue, so it
// follows the next release on its own (see CLAUDE_MODELS). Keep in sync with the Rust
// spawn fallback in `ipc/commands.rs`.
export const DEFAULT_MODEL = FACTORY_CLAUDE_MODEL;
export const DEFAULT_EFFORT = "xhigh";
// "auto" is the product default, passed explicitly at every spawn (`ipc/commands.rs`) —
// the binary's own default without the flag has moved between releases; keeping the
// seed/fallback on "auto" makes the chip show "Auto mode" by default.
export const DEFAULT_PERMISSION_MODE = "auto";

/** Why a folder on a paired server cannot start a conversation in a NEW worktree: the
 *  app creates worktrees with this Mac's git, so it would land on the wrong machine. Shown
 *  wherever the option is refused (composer toggle, worktree manager, the spawn guard). */
export const SERVER_WORKTREE_UNSUPPORTED =
  `Worktrees aren't available yet for a folder on a server — Flight Deck creates them with this ${MACHINE}'s git.`;

/** A working folder / repository a conversation can be opened in. */
export interface Repo {
  id: string;
  /** Absolute path, or "." for the default local project. For a remote repo
   *  (`machineId` set) this is the path ON THAT SERVER. */
  path: string;
  addedAt: number;
  /** When set, this repo lives on a REMOTE server (a `Machine.id`): its
   *  conversations run their `claude` there over SSH. `undefined`/`null` is the
   *  unchanged local case — the UI keys "is this remote?" off this. */
  machineId?: string | null;
}

/** A paired remote server (SSH). Mirrors the persisted `MachineRecord`. */
export interface Machine {
  id: string;
  /** Human label shown in the UI. */
  label: string;
  host: string;
  port: number;
  user: string;
  /** Path to the private key on this Mac Flight Deck authenticates with. */
  identityFile?: string | null;
  addedAt: number;
  /** Every candidate address pairing discovered (or the user typed) for this server,
   *  `host` included — Tailscale name, LAN IP, hostname, … Carried for a later task
   *  (A6) to rotate through on a failed reconnect; today only `host` is dialed.
   *  Empty for a machine paired before this was recorded. */
  addresses: AddressCandidate[];
  /** This node's relay identity, straight off `flightdeckd whoami`. `null` until a
   *  daemon init/whoami round trip has succeeded for this machine. */
  daemonMacId?: string | null;
  /** This node's relay URL, straight off `flightdeckd whoami`. Same `null` discipline
   *  as {@link daemonMacId}. */
  daemonRelayUrl?: string | null;
  /** The label the daemon itself was initialized with — separate from {@link label}
   *  (the human-facing name Flight Deck shows), the two can drift. Same `null`
   *  discipline as {@link daemonMacId}. */
  daemonLabel?: string | null;
  /** Unix ms timestamp the phone (mobile relay) was last provisioned for this server,
   *  or `null`/`undefined` if it never has been. */
  phoneProvisionedAt?: number | null;
}

/** Which agent backend drives a conversation. Chosen at creation, immutable after
 *  — every per-conversation behaviour (transport, message rendering, composer
 *  controls, usage ring) branches on it. Mirrors the persisted
 *  `ConversationRecord.backend`; pre-existing rows decode as "claude". */
export type BackendKind = "claude" | "codex";

export interface Conversation {
  /** Stable uuid — the identity everything keys off. Persisted, never changes. */
  id: string;
  name: string;
  /** FK to Repo.id — the authoritative grouping key. */
  repoId: string;
  /** Absolute path the session was spawned in (== repo.path at creation). */
  cwd: string;
  createdAt: number;
  /**
   * Unix ms timestamp of the last activity — the last message sent OR received.
   * Drives the sidebar's most-recent-first ordering; bumped by `noteActivity`.
   */
  lastActivityAt: number;
  /** Claude's own session_id from system/init — used for --resume on restart. */
  sessionId: string | null;
  /**
   * Agent backend driving this conversation ("claude" | "codex"). PERSISTED,
   * chosen at creation, immutable after — the single discriminant every
   * backend-aware surface reads (transport, rendering, composer controls, usage).
   */
  kind: BackendKind;
  /**
   * Live Rust session handle (`session-N`) for IPC and live-state lookups.
   * In-memory ONLY — never persisted; set on spawn/resume, changes each launch.
   */
  handle: string | null;
  /**
   * The worktree the session moved INTO mid-conversation via the agent's
   * `EnterWorktree` tool (parsed from its result), or null when it is in its
   * spawn cwd. In-memory ONLY. Takes precedence over the spawn `cwd` for the
   * worktree indicator/badge so they follow the agent. Cleared on `ExitWorktree`.
   */
  liveCwd: string | null;
  /**
   * Whether the LIVE process was spawned with `--allow-dangerously-skip-permissions`,
   * i.e. whether it can actually honour "Bypass permissions". In-memory ONLY, and only
   * meaningful while {@link handle} is set: the flag exists solely at spawn, so a
   * session started before the user opted in can never gain it — it must be restarted.
   * The composer reads this to grey out the Bypass choice (with the reason) instead of
   * offering a pick the CLI would refuse on a process spawned without the unlock.
   */
  bypassAllowed: boolean;
  // ---- Per-conversation controls (persisted) -------------------------------
  // Last-known model / effort / ultracode / permission, persisted so they survive
  // a restart and are re-applied at the next (lazy) spawn. While a session is LIVE,
  // its own state (get_settings / system/init) is the source of truth for DISPLAY;
  // these are what we spawn/restore from and what a pre-spawn pick writes to.
  /** Model ALIAS chosen in the UI (e.g. "opus"); null → product default at spawn. */
  model: string | null;
  /** Reasoning-effort level (low/medium/high/xhigh/max); null → product default. */
  effort: string | null;
  /** Whether Ultracode (standing workflow orchestration) is switched on — independent
   *  of the effort since CLI 2.1.284, it runs at any level. Claude only. */
  ultracode: boolean;
  /** Permission mode (default/plan/acceptEdits/auto/…); null → product default. */
  permissionMode: string | null;
  /**
   * Per-conversation "clean output" display preference — a TRISTATE:
   *  - `null`  → inherit the GLOBAL default (the app-level `useDisplay().cleanOutput`);
   *  - `true`  → explicitly folded for THIS conversation;
   *  - `false` → explicitly verbose for THIS conversation.
   * The one display pref that is per-conversation, not global. New conversations
   * start `null` (follow the global default); the composer chip writes an explicit
   * boolean. Persisted, so each conversation keeps its own reading mode across a
   * restart. The effective value is resolved by `useEffectiveCleanOutput`.
   */
  cleanOutput: boolean | null;
  /**
   * An unacknowledged, non-blocking status reminder that must survive a restart:
   * `"review"` / `"error"` / `"openQuestion"`, or null when nothing is pending.
   * Persisted because a settled state is otherwise live-only — when the process is
   * off (`handle === null`), `deriveAgentStatus` falls back to this to re-display
   * the reminder. Armed by the event router on a finished turn; cleared by "Seen"
   * (`acknowledgeConversation`) or the next message. NOT for blocking states
   * (permission / questionnaire) — those exist only while live.
   */
  pendingReminder: ReminderKind | null;
  /**
   * The TOSSE task this conversation carries — written by the tasks view's "Start" /
   * "Discuss", or by the agent itself (the `link_tosse_task` app-control tool, e.g. from
   * `/pickup`); null otherwise. PERSISTED.
   *
   * It is what makes a second click on that task REOPEN this conversation instead of
   * starting a second agent on the same work — the thing the tasks view exists to
   * prevent.
   */
  tosseTaskId: string | null;
  /**
   * The linked task's title and status as of the last time the CRM could be read.
   * PERSISTED — deliberately DENORMALISED: the id alone leaves a linked conversation
   * mute offline (no name to show, no status), and the delete warning is a function of
   * precisely that status, so it would stop warning exactly when the network is down.
   * Both null when nothing is linked. Refreshed by {@link refreshLinkedTaskMeta}.
   */
  tosseTaskTitle: string | null;
  tosseTaskStatus: string | null;
  /**
   * Which Claude account this conversation runs on — a `ClaudeAccountRecord.id`, or null
   * for the default (un-scoped) account. PERSISTED, so it survives a relaunch, a resume,
   * a fork and a rewind.
   *
   * It can only take effect at the next SPAWN: the CLI reads its credentials once at
   * startup, so a live session keeps the account it started with until it is restarted.
   * The composer says so rather than pretending the change already applied. Meaningless
   * for a Codex conversation, which ignores it entirely.
   */
  claudeAccountId: string | null;
  /**
   * When this conversation was last moved to another account by the AUTO-switch (ms), or
   * null if never. Live-only (not persisted): it exists to enforce the cooldown that stops
   * two consecutive usage polls from bouncing a conversation between accounts, and a
   * relaunch is already a fresh start for that concern. Optional: absent means "never
   * switched", the state every conversation starts in.
   */
  lastAccountSwitchAt?: number | null;
  /**
   * The account the LIVE process was actually spawned with (`null` = the default one),
   * or absent when nothing is running. Live-only, set at spawn beside `bypassAllowed`
   * for the same reason: it is what the process can actually honour, as opposed to what
   * the record now asks for.
   *
   * When it differs from {@link claudeAccountId}, the choice is PENDING — the composer
   * says so rather than claiming an account the process is not using, and
   * `ClaudeAccountApplyHost` restarts the session at the next safe boundary.
   */
  liveClaudeAccountId?: string | null;
}

/** A TOSSE task as a conversation remembers it — the denormalised trio, kept together
 *  so linking and refreshing can't set one without the others. */
export interface LinkedTosseTask {
  id: string;
  title: string;
  /** Null only when an agent linked the task without the CRM to read it from and did not
   *  say — unknown, until the next CRM read re-stamps it. */
  status: string | null;
}

/** Coerce a persisted (untyped) reminder string back to the union, defaulting any
 *  unrecognised value to null — defensive against a stale/foreign DB row. */
function asReminderKind(s: string | null): ReminderKind | null {
  return s === "review" || s === "error" || s === "openQuestion" ? s : null;
}

/** Display name for a repo path — its basename. */
export function repoName(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || path;
}

function deriveName(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return DEFAULT_CONV_NAME;
  return t.length > 42 ? t.slice(0, 42) + "…" : t;
}

/** Clean a model-generated title: trim, collapse whitespace, cap length. */
function cleanTitle(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > 60 ? t.slice(0, 60) + "…" : t;
}

// Conversations whose name is an auto placeholder (the truncated first message) still
// eligible to be REPLACED by the binary's model-generated title — the VS Code
// extension's behavior. In-memory ONLY (the auto/custom distinction is intentionally
// NOT persisted, to avoid a schema column): a manual rename removes the conversation
// from this set so a late-arriving smart title never clobbers a title the user chose
// (the "onlyIfNoCustomTitle" guard). KNOWN LIMITATION of being in-memory: if the app
// quits before the async title arrives, the persisted placeholder (the truncated
// first message) stays as the name and is never re-titled on the next run — the
// placeholder is the graceful fallback, so this is cosmetic.
const autoTitlePending = new Set<string>();

// Auto-title REGENERATION (beyond the VS Code one-shot): the title is regenerated on
// each of the first few user messages, feeding the model the ACCUMULATED user intent
// — so a session that opens with "/list-tasks" and then "do task X" isn't stuck on
// "List tasks". `titleContext` holds the user messages so far (the description sent to
// the binary); `titleGenCount` caps the regenerations (and doubles as the monotonic
// `seq` we tag each request with); `lastAppliedSeq` lets `applyAutoTitle` drop an
// out-of-order (stale) response so an older-context title can't overwrite a fresher
// one. All in-memory, cleared on rename/remove/wipe.
const MAX_TITLE_REGENS = 3;
const titleContext = new Map<string, string[]>();
const titleGenCount = new Map<string, number>();
const lastAppliedSeq = new Map<string, number>();

// Undo stack for the friction-free conversation delete (the × on a row removes a
// conversation with no confirmation). `removeConversation` captures the full
// `Conversation` snapshot anyway, so undo is cheap: re-insert the row (and let the
// transcript reload from disk — the on-disk .jsonl is never touched by a delete).
// LIFO, in-memory ONLY (no SQLite/localStorage — same policy as the auto-title state):
// an accidental delete is undoable within the session, not across restarts. Cleared
// on wipe. Drained by ⌘Z via [undoRemoveConversation].
const removedConversations: Conversation[] = [];
// Parallel to the undo stack: a deleted conversation's plan annotations + notes (user-authored
// content), keyed by id so ⌘Z can re-seed them. Without this, clearPlanAnnotations on delete
// would silently lose the comments even though the row itself is restorable.
const removedPlanAnnotations = new Map<string, PlanConvSnapshot | null>();

// ---- Persistence adapter ----------------------------------------------------
// The ONE place that knows the SQL-facing DTO shape (snake_case `*Record`).
// Maps to/from the camelCase domain model and forwards to the core. If the
// storage layer changes, only this section moves.

const repoToRecord = (r: Repo): RepoRecord => ({
  id: r.id,
  path: r.path,
  added_at: r.addedAt,
  // NULL preserves an existing machine server-side (upsert_repo COALESCEs it), so a
  // rename/undo that round-trips a local Repo never blanks a remote repo.
  machine_id: r.machineId ?? null,
});

const recordToMachine = (m: MachineRecord): Machine => ({
  id: m.id,
  label: m.label,
  host: m.host,
  port: m.port,
  user: m.user,
  identityFile: m.identity_file,
  addedAt: m.added_at,
  // `?` in the generated type (from the Rust side's `#[serde(default)]`) is a
  // deserialization nicety only — the core always serializes a concrete `[]`, never
  // omits the field — but the `?? []` mirrors how `PersistedState.machines` is
  // already defaulted below, for the same reason.
  addresses: m.addresses ?? [],
  daemonMacId: m.daemon_mac_id,
  daemonRelayUrl: m.daemon_relay_url,
  daemonLabel: m.daemon_label,
  phoneProvisionedAt: m.phone_provisioned_at,
});

const convToRecord = (c: Conversation): ConversationRecord => ({
  id: c.id,
  name: c.name,
  repo_id: c.repoId,
  cwd: c.cwd,
  created_at: c.createdAt,
  last_activity_at: c.lastActivityAt,
  session_id: c.sessionId,
  model: c.model,
  effort: c.effort,
  ultracode: c.ultracode,
  permission_mode: c.permissionMode,
  pending_reminder: c.pendingReminder,
  clean_output: c.cleanOutput,
  backend: c.kind,
  tosse_task_id: c.tosseTaskId,
  tosse_task_title: c.tosseTaskTitle,
  tosse_task_status: c.tosseTaskStatus,
  claude_account_id: c.claudeAccountId,
});

const recordToRepo = (r: RepoRecord): Repo => ({
  id: r.id,
  path: r.path,
  addedAt: r.added_at,
  machineId: r.machine_id,
});

const recordToConv = (c: ConversationRecord): Conversation => ({
  id: c.id,
  name: c.name,
  repoId: c.repo_id,
  cwd: c.cwd,
  createdAt: c.created_at,
  lastActivityAt: c.last_activity_at,
  sessionId: c.session_id,
  handle: null,
  liveCwd: null,
  bypassAllowed: false,
  model: c.model,
  effort: c.effort,
  ultracode: c.ultracode,
  permissionMode: c.permission_mode,
  pendingReminder: asReminderKind(c.pending_reminder),
  cleanOutput: c.clean_output,
  // Defensive: any unexpected/legacy value decodes to "claude" (the default backend).
  kind: c.backend === "codex" ? "codex" : "claude",
  tosseTaskId: c.tosse_task_id,
  tosseTaskTitle: c.tosse_task_title,
  tosseTaskStatus: c.tosse_task_status,
  claudeAccountId: c.claude_account_id,
  // Live-only: a relaunch is a fresh start for the switch cooldown.
  lastAccountSwitchAt: null,
});

// The one user-facing message for any persistence failure (deduped in the banner),
// so a broken DB shows ONE clear warning, not a flood of per-write errors.
const PERSIST_FAILURE_MSG =
  "Couldn't save the conversation changes — they may not survive a restart.";

/** Fire a persistence command, logging AND surfacing (never throwing) on failure.
 *  Persistence is best-effort and off the hot path — a failed write must not break
 *  the UI — but it must NOT be silent: a lost rename/model/etc would vanish on the
 *  next restart with no warning, so it raises an app-level banner (deduped). */
function syncToCore(
  label: string,
  run: () => Promise<{ status: "ok"; data: unknown } | { status: "error"; error: string }>,
): void {
  void run()
    .then((res) => {
      if (res.status !== "ok") {
        console.error(`[persist] ${label} failed:`, res.error);
        useAppErrors.getState().pushError(PERSIST_FAILURE_MSG, `${label}: ${res.error}`);
      }
    })
    .catch((e) => {
      console.error(`[persist] ${label} threw:`, e);
      useAppErrors
        .getState()
        .pushError(PERSIST_FAILURE_MSG, `${label}: ${e instanceof Error ? e.message : String(e)}`);
    });
}

interface ConversationsState {
  repos: Repo[];
  conversations: Conversation[];
  activeId: string | null;
  /** Paired remote servers (SSH). */
  machines: Machine[];
  /** Generate a dedicated SSH key for a server (private key stays on this Mac).
   *  Returns the public key to authorize on the server + the identity path to save. */
  generateMachineKey: (
    label: string,
  ) => Promise<{ ok: true; key: GeneratedKey } | { ok: false; error: string }>;
  /** {@link generateMachineKey} for the "Connect an existing server" form: its own
   *  pending key slot, so it can never be handed the key a wizard run still holds. */
  generateConnectKey: (
    label: string,
  ) => Promise<{ ok: true; key: GeneratedKey } | { ok: false; error: string }>;
  /** Pair a remote server: probe it (SSH + `claude` + `flightdeckd`) and, on success,
   *  persist + add it. Returns the saved machine, or an actionable error the form
   *  shows. `addresses` is the full set of candidates the pairing ticket discovered
   *  (Tailscale name / LAN IP / hostname) — the core probes them in priority order
   *  and persists whichever one actually worked as `Machine.host`, the full set as
   *  `Machine.addresses`.
   *
   *  `matchedExisting: true` means this converged on an ALREADY-paired server (same
   *  host/port/user, or the working address matched one of that machine's other
   *  recorded addresses — see `Store::machine_by_any_address`) and UPDATED that row
   *  rather than adding a new one; the caller shows "Updated the existing server …"
   *  instead of implying a second server was added. `previousKeyDropped: true` means
   *  that server's Flight Deck key is no longer the one it uses (see
   *  `AddMachineOutcome.previous_key_dropped`) — the caller says so. A blank `label`
   *  keeps a matched server's name (a new one is named after its address). */
  addMachine: (input: {
    label: string;
    host: string;
    port: number;
    user: string;
    identityFile: string | null;
    addresses?: AddressCandidate[] | null;
    /** The host-key fingerprint the user checked (M12) — `add_machine` runs nothing
     *  keyed against any other key than a paired server's saved one or this one. */
    confirmedHostKey?: string | null;
    /** The key saved for that address was replaced in this attempt ("Trust the new key
     *  and retry"): a listed server sharing the address is then never updated — that key
     *  proves nothing about being it. */
    hostKeyReplaced?: boolean;
  }) => Promise<
    | { ok: true; machine: Machine; matchedExisting: boolean; previousKeyDropped: boolean }
    | { ok: false; error: string }
  >;
  /** Un-pair a server: removes it and every repo/conversation anchored to it.
   *  Resolves with what the core reports about this Mac's phone access on it (security
   *  review M10 — the caller warns when it could not be withdrawn), or `null` when the
   *  removal itself failed (already surfaced on the app banner). */
  removeMachine: (id: string) => Promise<MachineRemoval | null>;
  /** Register a repo that lives on a remote server (idempotent by path+machine). */
  addRemoteRepo: (machineId: string, path: string) => Repo;
  /** Detect git repositories on a paired server (over SSH) for the picker. A failed
   *  search says why — it is not the same answer as "no repository found". */
  listRemoteRepos: (machineId: string) => Promise<Outcome<string[]>>;
  /** List a directory's sub-folders on a server (folder browser). Empty path = $HOME.
   *  A missing folder is a listing (`exists: false`), not an error. */
  listRemoteDir: (machineId: string, path: string) => Promise<Outcome<FolderListing>>;
  /** Ensure a remote folder exists (mkdir the LEAF if its parent exists). */
  prepareRemoteDir: (
    machineId: string,
    path: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Register a folder on THIS Mac — idempotent by path among the LOCAL folders only:
   *  a server folder that happens to sit at the same path is a different folder (a
   *  folder is the pair machine + path), so it is never returned here. Server folders
   *  go through `addRemoteRepo`. */
  addRepo: (path: string) => Repo;
  /** Remove a repo (by id — two folders can share a path) and all of its conversations. */
  removeRepo: (id: string) => void;
  addConversation: (c: Conversation) => void;
  selectConversation: (id: string) => void;
  removeConversation: (id: string) => void;
  /**
   * Restore the most recently `removeConversation`-d conversation (LIFO) — the ⌘Z
   * undo of the no-confirmation × delete. Re-inserts the snapshot (with a cleared
   * live handle, the old process is gone) and re-selects it; the timeline reloads
   * from the on-disk transcript and the next message re-spawns via --resume. Returns
   * true if something was restored, false if the undo stack was empty (or the
   * snapshot's repo is gone) — the caller uses that to decide whether to consume the
   * key event.
   */
  undoRemoveConversation: () => boolean;
  /** Rename a conversation to a user-chosen title. Blank or unchanged names are ignored. */
  renameConversation: (id: string, name: string) => void;
  /**
   * On the first user message of an untitled conversation: set an optimistic
   * placeholder name (the truncated message) and mark it eligible for the binary's
   * model-generated title. No-op once the conversation has any non-default name.
   */
  noteFirstMessage: (id: string, text: string) => void;
  /**
   * Accumulate `text` (a user message) and ask the live session to (re)generate a
   * smart title from the user's intent SO FAR. Called on each send; regenerates up to
   * a small cap then freezes, so the title tracks the real topic as the conversation
   * evolves (e.g. "/list-tasks" → "do task X") without churning forever. No-op unless
   * still auto-title-eligible, under the cap, and live. Title arrives via
   * `SessionTitleEvent` → [`applyAutoTitle`].
   */
  triggerAutoTitle: (id: string, text: string) => void;
  /**
   * Apply a model-generated title (from `SessionTitleEvent`) as the conversation
   * name — but ONLY if it is still auto-title-eligible (the user has not renamed it
   * since) AND `seq` is newer than the last applied (drops out-of-order/stale
   * responses). Does NOT consume eligibility: later regenerations replace it until the
   * title settles. Persisted.
   */
  applyAutoTitle: (id: string, title: string, seq: number) => void;
  /** Store Claude's session_id on the conversation for --resume (keyed by stable id). */
  noteSessionId: (id: string, sessionId: string) => void;
  /** Bind a conversation (by stable id) to its live Rust session handle. In-memory only. */
  setHandle: (
    id: string,
    handle: string | null,
    bypassAllowed?: boolean,
    /** The Claude account the process was actually spawned with (`null` = the default
     *  one). Live-only, and the thing `claudeAccountId` is compared against to know a
     *  pending account change from an applied one. */
    liveClaudeAccountId?: string | null,
  ) => void;
  /** Set/clear the worktree the session moved into (EnterWorktree/ExitWorktree). In-memory only. */
  setLiveCwd: (id: string, cwd: string | null) => void;
  /** Repoint a conversation's working directory (e.g. into a freshly created worktree) and persist it. */
  repointCwd: (id: string, cwd: string) => void;
  /**
   * Mark a conversation active "now" — bumps `lastActivityAt`, which re-sorts the
   * sidebar (most recent first). Activity is the three meaningful edits to a
   * conversation: it is created, the user sends a message, or Claude FINISHES a
   * turn (`turn_result` — the end of its agentic loop, NOT each intermediate
   * message it emits while working). `persist` mirrors the new timestamp to the
   * core; we pass it on all three since they're rare/terminal, so the recency
   * order survives a restart.
   */
  noteActivity: (id: string, opts?: { persist?: boolean }) => void;
  // ---- Controls: persist + push to the live stream --------------------------
  // Each writes the conversation record (so a pre-spawn pick survives and is
  // re-applied at spawn) AND, if a session is live, pushes the change to it. A
  // live push failure is logged, never thrown — and the core's get_settings
  // read-back then re-aligns the indicator with reality, so the UI can't lie.
  /** Set this conversation's model (the clamp of effort is the composer's job). */
  setConvModel: (id: string, model: string) => void;
  /**
   * Flip a FRESH conversation's backend AND model in one shot — how the composer's
   * unified model picker selects the backend (picking a Codex model ⇒ a Codex
   * conversation). The backend is immutable once the session exists (incompatible
   * formats), so this is a NO-OP unless the conversation is still unspawned
   * (`sessionId` and `handle` both null). Nothing to push live — there is no handle.
   */
  setConvBackend: (id: string, kind: BackendKind, model: string) => void;
  /** Set the effort level. Leaves Ultracode as it is. */
  setConvEffort: (id: string, effort: string) => void;
  /** Switch Ultracode on or off. Leaves the effort as it is. */
  setConvUltracode: (id: string, on: boolean) => void;
  /** Set the permission mode. */
  setConvPermission: (id: string, mode: PermissionMode) => void;
  /**
   * A REMOTE session settled `mode` as its own (`SessionPermissionSettledEvent`): the pick
   * confirmed, the mode a process it re-joined runs in, or one it moved to on its own (a plan
   * approved from the phone). Written into the record only — never pushed back to the session
   * — so the next session starts from what the process runs; drops the pick's mark.
   */
  settleConvPermission: (id: string, mode: string) => void;
  /**
   * Set this conversation's explicit "clean output" override (persisted). Writes a
   * boolean — the chip only ever sets an explicit choice — so the conversation stops
   * inheriting the global default. Idempotent when unchanged. Purely a display pref,
   * so (unlike model/effort/permission) there is NOTHING to push to the live stream.
   */
  setConvCleanOutput: (id: string, enabled: boolean) => void;
  /** Point a Claude conversation at an account (`null` = the default one). Persisted, and
   *  applied by STOPPING any live session so the next turn re-spawns on the new account —
   *  a running process cannot change identity. `opts.auto` marks an automatic switch,
   *  which arms the anti-oscillation cooldown; a manual pick never does. */
  setConvClaudeAccount: (
    id: string,
    accountId: string | null,
    opts?: { auto?: boolean },
  ) => void;
  /**
   * Set (or clear with null) the conversation's persisted status reminder and
   * mirror it to the core. Idempotent: a no-op when the value is unchanged, so the
   * event router can call it freely on every settling edge without redundant writes.
   * Armed from the live status on a finished turn; cleared on "Seen" / next message.
   */
  setReminder: (id: string, reminder: ReminderKind | null) => void;
  /**
   * Link this conversation to a TOSSE task (or unlink it with null). Persisted with
   * the task's title and status alongside its id — see {@link Conversation.tosseTaskTitle}.
   *
   * Written when the tasks view opens a conversation on a task, or when the agent links
   * its own conversation (`link_tosse_task`, which refuses to move a link to a DIFFERENT
   * task unless asked to explicitly). Null unlinks — the agent's `unlink_tosse_task`, or
   * the task panel's per-conversation unlink.
   */
  linkConversationToTask: (id: string, task: LinkedTosseTask | null) => void;
}

/**
 * The conversations of `convs` this Mac may act on, on their server: Claude ones (Codex never
 * runs on a server) that no other device took over — one whose stream mark is `replaced` is
 * driven by that device, and removing it from this Mac does not take it from there. Read BEFORE
 * the teardown, which forgets the marks.
 */
function ownedOnServer(convs: Conversation[]): Conversation[] {
  const marks = remoteStreamMarks();
  return convs.filter((c) => c.kind !== "codex" && !marks[c.id]?.replaced);
}

/** {@link ownedOnServer}, those with NO live session on this Mac — no `stopSession` reaches
 *  them, so {@link stopOnServer} must stop them there. */
function detachedOnServer(convs: Conversation[]): Conversation[] {
  return ownedOnServer(convs).filter((c) => !c.handle);
}

/**
 * Stop, on server `machineId` (`serverName` for the user — read before a removal drops it), the
 * `claude` of `convs`, and with `archive` archive them there too.
 *
 * Without `archive`, `convs` are conversations with NO live session on this Mac (see
 * {@link detachedOnServer}): removing one used to send nothing — its process kept working, or
 * waiting on a prompt, under `flightdeckd`, invisible to this Mac once its row was gone, while the
 * same gesture on a conversation with a live session stopped it. With `archive` (the conversation
 * is REMOVED from this Mac), every one {@link ownedOnServer}, live session or not: the phone lists
 * every conversation its server has not archived, and could cold-start it out of this Mac's sight.
 *
 * Never rejects: a server that cannot be reached, or does not confirm, is surfaced, naming it, and
 * so is a daemon too old to archive.
 */
function stopOnServer(
  machineId: string,
  serverName: string,
  convs: Conversation[],
  opts: {
    archive?: boolean;
    /** What is still true while they could not be stopped, for one and for several. */
    stillRunning?: [string, string];
  } = {},
): Promise<void> {
  if (convs.length === 0) return Promise.resolve();
  const stillRunning = opts.stillRunning ?? ["it may still be running there", "they may still be running there"];
  const refs = convs.map((c) => ({ conversation_id: c.id, session_id: c.sessionId ?? null }));
  const named = (ids: string[], one: string, several: string) => {
    const hit = convs.filter((c) => ids.includes(c.id));
    return hit.length === 1 ? `"${hit[0].name}" ${one}` : `${hit.length} conversations ${several}`;
  };
  const fail = (error: string) => {
    console.error(`[remote] stopRemoteConversations on ${machineId} failed:`, error);
    useAppErrors
      .getState()
      .pushError(
        convs.length === 1
          ? `Couldn't stop "${convs[0].name}" on ${serverName}: ${stillRunning[0]}.`
          : `Couldn't stop ${convs.length} conversations on ${serverName}: ${stillRunning[1]}.`,
        error,
      );
  };
  return commands.stopRemoteConversations(machineId, refs, opts.archive === true).then(
    (res) => {
      if (res.status !== "ok") return fail(res.error);
      const notArchived = res.data.not_archived;
      if (notArchived.length > 0) {
        useAppErrors
          .getState()
          .pushError(
            `${named(notArchived, "is", "are")} still listed on your phone: flightdeckd on ${serverName} is too old to archive what this ${MACHINE} removes.`,
            `Update flightdeckd on ${serverName} so a conversation removed here leaves the phone too.`,
          );
      }
    },
    (e: unknown) => fail(e instanceof Error ? e.message : String(e)),
  );
}

/**
 * Full per-conversation teardown, shared by every cascade-delete path (one
 * conversation, a whole repo, or a whole server): stop the live `claude` process (if
 * any — the no-orphan policy) and drop every per-conversation store + persisted cache,
 * so nothing from a removed conversation lingers. `stopSession` failures are surfaced
 * (never silent) via `syncToCore`'s app-error banner, same as every other write here.
 *
 * Deliberately does NOT touch the conversations/repos arrays themselves, undo-stack
 * bookkeeping, or repo-scoped state (sidebar fold, manual repo order) — each caller
 * owns those at its own level (see `removeConversation`/`removeRepo`/`removeMachine`).
 */
function teardownConversationSession(id: string, handle: string | null): void {
  if (handle) {
    syncToCore("stopSession", () => commands.stopSession(handle));
  }
  // (A conversation on a server is also stopped — and, removed, archived — there by the caller:
  // see `stopOnServer`, whose caller must read what it needs before this forgets it.)
  useConversationStore.getState().dropSession(id);
  useBackgroundTasksStore.getState().dropSession(id);
  useWorkflowLiveStore.getState().drop(id);
  useWorkflowJournalStore.getState().drop(id);
  useWorkflowProgressStore.getState().drop(id);
  clearCachedWindow(id);
  forgetRemoteStream(id);
  clearPermissionPick(id);
  disposeTerminal(id);
  clearTodoBarOpen(id);
  clearComposerDraft(id);
  clearComposerAttachments(id);
  clearCodexControls(id);
  clearConvPolicy(id);
  clearWorkFold(id);
  clearPlanAnnotations(id);
  useGitViewStore.getState().clear(id);
  useRemoteControlStore.getState().clear(id);
  useGoalStore.getState().clear(id);
  // Drop the derived artifacts and telemetry memos: each pins this conversation's timeline +
  // tool results.
  clearArtifactsCache(id);
  clearTelemetryCache(id);
  clearLinkedCache(id);
  useLastMessageSummaryStore.getState().clear(id);
  clearPromptSuggestion(id);
  autoTitlePending.delete(id);
  titleContext.delete(id);
  titleGenCount.delete(id);
  lastAppliedSeq.delete(id);
}

export const useConversationsStore = create<ConversationsState>()((set, get) => ({
  repos: [],
  conversations: [],
  activeId: null,
  machines: [],

  generateMachineKey: async (label) => {
    const res = await commands.generateMachineKey(label);
    return res.status === "ok"
      ? { ok: true, key: res.data }
      : { ok: false, error: res.error };
  },

  generateConnectKey: async (label) => {
    const res = await commands.generateConnectKey(label);
    return res.status === "ok"
      ? { ok: true, key: res.data }
      : { ok: false, error: res.error };
  },

  addMachine: async (input) => {
    // The core probes the server (SSH reachable + `claude` + `flightdeckd` present,
    // `flightdeckd` current) BEFORE saving, so a bad host / key / paste / missing or
    // outdated tool surfaces as an error here.
    const res = await commands.addMachine(
      input.label,
      input.host,
      input.port,
      input.user,
      input.identityFile,
      input.addresses ?? null,
      input.confirmedHostKey ?? null,
      input.hostKeyReplaced ?? false,
    );
    if (res.status !== "ok") return { ok: false, error: res.error };
    const machine = recordToMachine(res.data.machine);
    set((s) => ({
      machines: [...s.machines.filter((m) => m.id !== machine.id), machine],
    }));
    return {
      ok: true,
      machine,
      matchedExisting: res.data.matched_existing,
      previousKeyDropped: res.data.previous_key_dropped,
    };
  },

  removeMachine: (id) => {
    // Remove the server and everything anchored to it (its repos + their conversations),
    // mirroring the core's cascade so the UI matches without a reload. The Rust
    // delete_machine only cascades DB rows (repos, conversations) — it never touches a
    // live process — so, same as removeRepo/removeConversation, we must stop every live
    // `claude` on this server ourselves (no orphan), once the core removed it.
    const machine = get().machines.find((m) => m.id === id) ?? null;
    const repos = get().repos.filter((r) => r.machineId === id);
    const repoIds = new Set(repos.map((r) => r.id));
    const convs = get().conversations.filter((c) => repoIds.has(c.repoId));
    const previousActive = get().activeId;
    // …and every one with NO live session here too, on the server itself — BEFORE the server's
    // row (and the key that reaches it) goes, below. A removal the core then refuses as busy
    // leaves those stopped: the user asked for the whole server to go.
    const serverName = serverLabel(get().machines, id);
    const detached = detachedOnServer(convs);
    // Everything kept per conversation (live session, draft, attachments, resume marks,
    // terminal, goal…) and per repo goes only once the core has ACCEPTED the removal
    // (review of audit sec-keys#2): it refuses one while another operation runs on the
    // server, which then stays listed — and used to come back without its drafts and
    // resume marks, its sessions stopped. Until the core answers, the server is only
    // hidden.
    const teardown = () => {
      for (const c of convs) teardownConversationSession(c.id, c.handle);
      for (const r of repos) {
        // Forget this repo's sidebar collapse state + manual drag order — same repo-scoped
        // cleanup removeRepo performs, so a removed server leaves nothing behind either.
        clearSidebarFold(r.id);
        clearManualOrderRepo(r.id);
      }
    };
    set((s) => {
      const conversations = s.conversations.filter((c) => !repoIds.has(c.repoId));
      return {
        machines: s.machines.filter((m) => m.id !== id),
        repos: s.repos.filter((r) => r.machineId !== id),
        conversations,
        // Same reselect-on-cascade as removeRepo: fall back to the last remaining
        // conversation (or none) when the active one was on this server.
        activeId: conversations.some((c) => c.id === s.activeId)
          ? s.activeId
          : (conversations[conversations.length - 1]?.id ?? null),
      };
    });
    const hiddenActive = get().activeId;
    // Same failure surfacing as `syncToCore`, but the outcome is handed back: whether
    // the server could be stripped of this Mac's phone pairing is the caller's to say.
    // After the stop above (it needs the server's row); a stop that failed is surfaced on its
    // own and never holds the removal back.
    const removal = stopOnServer(id, serverName, detached).then(() => commands.deleteMachine(id)).then(
      (res): MachineRemoval | null => {
        if (res.status === "ok") {
          teardown();
          return res.data ?? null;
        }
        if (isServerBusyError(res.error)) {
          // Refused before anything was touched (audit sec-keys#2): another operation
          // (a re-connect, an install, a repair) is running on this server. It is still
          // listed in the core, so put it back as it was — nothing of it was torn down —
          // with the selection, unless the user moved it since, and say why.
          const reselect = previousActive !== hiddenActive && get().activeId === hiddenActive;
          set((s) => ({
            machines: machine && !s.machines.some((m) => m.id === id) ? [...s.machines, machine] : s.machines,
            repos: [...s.repos, ...repos.filter((r) => !s.repos.some((x) => x.id === r.id))],
            conversations: [...s.conversations, ...convs.filter((c) => !s.conversations.some((x) => x.id === c.id))],
            activeId: reselect ? previousActive : s.activeId,
          }));
          if (reselect) syncToCore("setActive", () => commands.setActiveConversation(get().activeId));
          useAppErrors.getState().pushError(`“${machine?.label ?? "This server"}” was not removed: ${res.error}`);
          return null;
        }
        teardown();
        console.error("[persist] deleteMachine failed:", res.error);
        useAppErrors.getState().pushError(PERSIST_FAILURE_MSG, `deleteMachine: ${res.error}`);
        return null;
      },
      (e: unknown): MachineRemoval | null => {
        teardown();
        console.error("[persist] deleteMachine threw:", e);
        useAppErrors
          .getState()
          .pushError(PERSIST_FAILURE_MSG, `deleteMachine: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      },
    );
    syncToCore("setActive", () => commands.setActiveConversation(get().activeId));
    return removal;
  },

  addRemoteRepo: (machineId, path) => {
    const existing = get().repos.find(
      (r) => r.path === path && r.machineId === machineId,
    );
    if (existing) return existing;
    const repo: Repo = { id: uid(), path, addedAt: Date.now(), machineId };
    set((s) => ({ repos: [...s.repos, repo] }));
    syncToCore("upsertRepo", () => commands.upsertRepo(repoToRecord(repo)));
    return repo;
  },

  listRemoteRepos: (machineId) => outcome(() => commands.listRemoteRepos(machineId)),

  listRemoteDir: (machineId, path) => outcome(() => commands.listRemoteDir(machineId, path)),

  prepareRemoteDir: async (machineId, path) => {
    const res = await commands.prepareRemoteDir(machineId, path);
    return res.status === "ok" ? { ok: true } : { ok: false, error: res.error };
  },

  addRepo: (path) => {
    const existing = get().repos.find((r) => !r.machineId && r.path === path);
    if (existing) return existing;
    const repo: Repo = { id: uid(), path, addedAt: Date.now() };
    set((s) => ({ repos: [...s.repos, repo] }));
    syncToCore("upsertRepo", () => commands.upsertRepo(repoToRecord(repo)));
    return repo;
  },

  removeRepo: (id) => {
    const repo = get().repos.find((r) => r.id === id);
    if (!repo) return;
    // Forget this repo's sidebar collapse state (the group is about to disappear).
    clearSidebarFold(repo.id);
    // Forget any manual drag order for this repo (and its conversations, in every slot).
    clearManualOrderRepo(repo.id);
    // Cascade-delete every conversation under this repo. Mirror removeConversation's
    // full per-row teardown (shared helper below): the Rust delete_repo only cascades
    // DB rows, so we must stop each live `claude` process here (no orphan) and drop
    // every per-conversation store + persisted cache so nothing is leaked. On a server, they
    // are stopped and archived there too (read before the teardown) — see removeConversation.
    const onServer = repo.machineId ? ownedOnServer(get().conversations.filter((c) => c.repoId === repo.id)) : [];
    for (const c of get().conversations) {
      if (c.repoId !== repo.id) continue;
      abortLaunchFor(c.id);
      teardownConversationSession(c.id, c.handle);
    }
    if (repo.machineId) {
      void stopOnServer(repo.machineId, serverLabel(get().machines, repo.machineId), onServer, { archive: true });
    }
    set((s) => {
      const conversations = s.conversations.filter((c) => c.repoId !== repo.id);
      return {
        repos: s.repos.filter((r) => r.id !== repo.id),
        conversations,
        activeId: conversations.some((c) => c.id === s.activeId)
          ? s.activeId
          : (conversations[conversations.length - 1]?.id ?? null),
      };
    });
    // The db cascades the repo's conversations via the FK; just drop the repo
    // and re-sync the active selection.
    syncToCore("deleteRepo", () => commands.deleteRepo(repo.id));
    syncToCore("setActive", () => commands.setActiveConversation(get().activeId));
  },

  addConversation: (c) => {
    // A conversation entering the store with NO session id has no on-disk transcript
    // yet: everything it will ever show arrives LIVE. Mark it hydrated right away so
    // the select-time loader never replays a transcript ON TOP of turns already
    // streamed — `loadConversationHistory` is ADDITIVE (see its own doc), so a late
    // first open would append the whole past again: the same user prompt a second
    // time at the tail, and every assistant block duplicated inside its turn.
    //
    // ⚠️ Load-bearing for any conversation that runs BEFORE it is ever opened — the
    // TOSSE tasks view's "Start" is the everyday case (it stays on the tasks page by
    // default, so the thread is only opened once the agent has worked for a while).
    // It is the same order-of-operations the app-control `send_message` /
    // `read_conversation` paths get by pre-hydrating.
    //
    // NOT for a conversation that arrives WITH a session id (undo of a delete,
    // `reactivateDiskConversation`, a Codex fork): those have real history on disk
    // that the loader must still read.
    if (!c.sessionId) historyLoaded.add(c.id);
    set((s) => ({ conversations: [...s.conversations, c], activeId: c.id }));
    syncToCore("upsertConversation", () => commands.upsertConversation(convToRecord(c)));
    syncToCore("setActive", () => commands.setActiveConversation(c.id));
  },

  selectConversation: (id) => {
    set({ activeId: id });
    syncToCore("setActive", () => commands.setActiveConversation(id));
  },

  removeConversation: (id) => {
    // Being moved to a server: the move ends too, and removes what it made there.
    abortLaunchFor(id);
    const conv = get().conversations.find((c) => c.id === id);
    // Push the pre-teardown snapshot onto the undo stack BEFORE we mutate anything,
    // so ⌘Z (undoRemoveConversation) can restore the row exactly as it was. The delete
    // is friction-free (no confirm dialog), so this is the safety net.
    if (conv) {
      removedConversations.push(conv);
      // Capture the plan annotations/notes BEFORE clearing them below, so undo can restore
      // this user content (the row is restorable but the comments would otherwise be gone).
      removedPlanAnnotations.set(id, snapshotPlanAnnotations(id));
    }
    // On a server: stopped there even with no live session here, and archived there so its
    // phone stops listing it (read before the teardown).
    const machineId = conv ? convMachineId(get(), id) : null;
    const onServer = conv && machineId ? ownedOnServer([conv]) : [];
    set((s) => {
      const rest = s.conversations.filter((c) => c.id !== id);
      return {
        conversations: rest,
        activeId: s.activeId === id ? (rest[rest.length - 1]?.id ?? null) : s.activeId,
      };
    });
    // Full shared teardown (stop the live `claude` process — no orphan — plus every
    // per-conversation store/cache) — same helper removeRepo/removeMachine use.
    teardownConversationSession(id, conv?.handle ?? null);
    if (machineId) void stopOnServer(machineId, serverLabel(get().machines, machineId), onServer, { archive: true });
    // Forget any manual drag order for this one conversation — repo-level removal
    // clears its whole per-repo slot instead (see removeRepo/removeMachine).
    clearManualOrderConversation(id);
    syncToCore("deleteConversation", () => commands.deleteConversation(id));
    syncToCore("setActive", () => commands.setActiveConversation(get().activeId));
  },

  undoRemoveConversation: () => {
    const snapshot = removedConversations.pop();
    if (!snapshot) return false;
    // Already back (an out-of-band re-add): just focus it, don't duplicate the row.
    if (get().conversations.some((c) => c.id === snapshot.id)) {
      get().selectConversation(snapshot.id);
      return true;
    }
    // Already back under ANOTHER id — reopened from History (a fresh stable id, the same session
    // on the same machine): restoring the snapshot would make two conversations of one session,
    // both attaching to the same server process and replacing each other. Focus that one.
    if (snapshot.sessionId) {
      const s = get();
      const machine = s.repos.find((r) => r.id === snapshot.repoId)?.machineId ?? null;
      const twin = s.conversations.find(
        (c) => c.sessionId === snapshot.sessionId && convMachineId(s, c.id) === machine,
      );
      if (twin) {
        s.selectConversation(twin.id);
        removedPlanAnnotations.delete(snapshot.id);
        return true;
      }
    }
    // Its repo may have been removed since the delete (e.g. the whole repo was
    // dropped): a conversation under a missing repo would group nowhere and silently
    // vanish from the sidebar, so there is nothing useful to restore — discard it.
    if (!get().repos.some((r) => r.id === snapshot.repoId)) return false;
    // The live process was killed and the message timeline dropped on removal. Clear
    // the once-per-run history guard so the select-time loader actually re-reads the
    // on-disk transcript (otherwise the restored row would stay blank); re-insert a
    // CLEAN record (no stale handle — the old session is dead, the next message
    // re-spawns it via --resume). addConversation re-selects + re-persists the row.
    historyLoaded.delete(snapshot.id);
    get().addConversation({ ...snapshot, handle: null });
    // Re-seed the plan annotations/notes captured at delete time (user content).
    restorePlanAnnotations(snapshot.id, removedPlanAnnotations.get(snapshot.id) ?? null);
    removedPlanAnnotations.delete(snapshot.id);
    return true;
  },

  renameConversation: (id, name) => {
    const trimmed = name.trim().replace(/\s+/g, " ");
    const conv = get().conversations.find((c) => c.id === id);
    // Ignore a blank or unchanged title — an empty name would leave an unlabeled row.
    if (!conv || !trimmed || trimmed === conv.name) return;
    // A manual rename is a custom title: it takes the conversation out of auto-title
    // eligibility (and stops any further regeneration), so a late-arriving model title
    // never clobbers the user's choice.
    autoTitlePending.delete(id);
    titleContext.delete(id);
    titleGenCount.delete(id);
    lastAppliedSeq.delete(id);
    const updated = { ...conv, name: trimmed };
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conv.id ? updated : c)),
    }));
    syncToCore("upsertConversation(rename)", () =>
      commands.upsertConversation(convToRecord(updated)),
    );
    // C9 — idle-rename push: best-effort, only when this Mac ISN'T the one driving
    // the conversation right now. A LIVE session's own next reattach already
    // carries the current title forward (see `conversationTitleForSpawn`'s callers
    // in `ensureConversationSession`), so pushing here too would be redundant —
    // and, per `push_remote_conversation_title`'s safety contract, actively unsafe
    // (a fresh attach would evict the Mac's OWN live link). `sessionId` gates on
    // "the daemon has ever heard of this conversation" (nothing to `--resume`
    // otherwise); `repo.machineId` gates on "remote at all" (a local Claude has no
    // daemon-side title to push). `isSpawning` gates on "a resume-spawn for THIS
    // conversation is under way right now" — `conv.handle` stays null for the whole
    // duration `ensureConversationSession`'s spawn is in flight (set only once it
    // resolves), so without this a rename racing that window would pass the
    // `!conv.handle` check and could evict the just-landed live session. Never
    // awaited — a failure here must never block or fail the LOCAL rename, which has
    // already landed above.
    if (!conv.handle && !isSpawning(id) && conv.sessionId) {
      const machineId = get().repos.find((r) => r.id === conv.repoId)?.machineId;
      if (machineId) {
        void commands
          .pushRemoteConversationTitle(id, trimmed)
          .then((ok) => {
            // `push_remote_conversation_title` is infallible from the caller's point
            // of view — it resolves `false` (never rejects) for every documented
            // best-effort failure path (server unreachable, daemon too old, ssh
            // round trip failed). The `.catch()` below only ever fires on a genuine
            // Tauri IPC-level exception, so the common failure case needs its own
            // log here or it vanishes silently. Never blocking: the next spawn
            // carries the title anyway (see the doc above).
            if (!ok) {
              console.warn("pushRemoteConversationTitle: push did not land (daemon unreachable or too old)", id);
              // A round trip to this machine just failed. That is NOT a verdict —
              // "daemon too old" fails here on a perfectly reachable server — so it
              // triggers a real check rather than marking anything down itself. This is
              // what makes the badge react in seconds instead of waiting out the poll.
              void probeMachine(machineId);
            }
          })
          .catch((e) => console.error("pushRemoteConversationTitle failed:", e));
      }
    }
  },

  noteFirstMessage: (id, text) => {
    const conv = get().conversations.find((c) => c.id === id);
    // Only a still-untitled conversation auto-titles: a custom rename (or a resumed
    // conversation carrying a prior name) is left untouched.
    if (!conv || conv.name !== DEFAULT_CONV_NAME) return;
    // Optimistic placeholder (the truncated message), like the VS Code extension —
    // instant feedback and the fallback if title generation fails. Mark it eligible
    // for replacement by the model-generated title (see triggerAutoTitle).
    autoTitlePending.add(id);
    const updated = { ...conv, name: deriveName(text) };
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conv.id ? updated : c)),
    }));
    syncToCore("upsertConversation(rename)", () =>
      commands.upsertConversation(convToRecord(updated)),
    );
  },

  triggerAutoTitle: (id, text) => {
    // Eligible only if still an auto placeholder (not renamed/resumed).
    if (!autoTitlePending.has(id)) return;
    const count = titleGenCount.get(id) ?? 0;
    if (count >= MAX_TITLE_REGENS) return; // title has settled — stop regenerating
    // Accumulate the user's messages FIRST (before the live-handle gate) so the
    // intent stays complete even if the session is momentarily down — then regenerate
    // from the WHOLE intent so far, not just the first message ("/list-tasks" then
    // "do task X" lands on the task). The binary truncates to its own token budget.
    const ctx = [...(titleContext.get(id) ?? []), text];
    titleContext.set(id, ctx);
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv?.handle) return; // no live session to ask (the placeholder stays)
    const description = ctx.join("\n").trim();
    if (!description) return;
    // Tag this request with a monotonic seq so applyAutoTitle can drop a stale,
    // out-of-order response (older-context title arriving after a fresher one).
    const seq = count + 1;
    titleGenCount.set(id, seq);
    // Fire-and-forget: the title returns via SessionTitleEvent → applyAutoTitle. A
    // failure is non-fatal (the placeholder/last title stays) — log it, never surface it.
    void commands
      .generateConversationTitle(conv.handle, description, seq)
      .then((res) => {
        if (res.status === "error")
          console.error("[autoTitle] generateConversationTitle failed:", res.error);
      })
      .catch((e) => console.error("[autoTitle] generateConversationTitle threw:", e));
  },

  applyAutoTitle: (id, title, seq) => {
    // Apply only while still eligible (the user hasn't renamed since). NOT consumed:
    // later regenerations (up to the cap) replace it in turn until the title settles.
    if (!autoTitlePending.has(id)) return;
    // Drop a stale, out-of-order response: only ever move the title FORWARD in seq, so
    // an earlier (poorer-context) generation that resolves late can't clobber a fresher
    // one. Record the seq even when the name doesn't change, so a later older seq loses.
    if (seq <= (lastAppliedSeq.get(id) ?? 0)) return;
    lastAppliedSeq.set(id, seq);
    const conv = get().conversations.find((c) => c.id === id);
    const cleaned = cleanTitle(title);
    if (!conv || !cleaned || cleaned === conv.name) return;
    const updated = { ...conv, name: cleaned };
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conv.id ? updated : c)),
    }));
    syncToCore("upsertConversation(autoTitle)", () =>
      commands.upsertConversation(convToRecord(updated)),
    );
  },

  noteSessionId: (id, sessionId) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || conv.sessionId === sessionId) return;
    const updated = { ...conv, sessionId };
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === conv.id ? updated : c)),
    }));
    syncToCore("upsertConversation(sessionId)", () =>
      commands.upsertConversation(convToRecord(updated)),
    );
  },

  // `bypassAllowed` is a property of the PROCESS just spawned (it carries the unlock
  // flag or it doesn't), so it is set here alongside the handle and cleared with it: a
  // conversation with no live process has nothing to allow.
  setHandle: (id, handle, bypassAllowed = false, liveClaudeAccountId = null) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id
          ? {
              ...c,
              handle,
              bypassAllowed: handle ? bypassAllowed : false,
              // Remember WHICH account the process actually started on. Cleared with the
              // handle: with no process there is no live identity to be out of step with.
              liveClaudeAccountId: handle ? liveClaudeAccountId : null,
            }
          : c,
      ),
    })),

  setLiveCwd: (id, cwd) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id && c.liveCwd !== cwd ? { ...c, liveCwd: cwd } : c,
      ),
    })),

  repointCwd: (id, cwd) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || conv.cwd === cwd) return;
    const updated = { ...conv, cwd };
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === id ? updated : c)),
    }));
    syncToCore("upsertConversation(cwd)", () => commands.upsertConversation(convToRecord(updated)));
  },

  noteActivity: (id, opts) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv) return;
    const updated = { ...conv, lastActivityAt: Date.now() };
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === id ? updated : c)),
    }));
    if (opts?.persist) {
      syncToCore("upsertConversation(activity)", () =>
        commands.upsertConversation(convToRecord(updated)),
      );
    }
  },

  setConvModel: (id, model) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv) return;
    // Claude pushes the model live (set_model); Codex has no such channel — the model
    // rides the next turn as an override (see codexControls.buildCodexControls), so only
    // the persisted record matters there.
    const pushLive = !!conv.handle && conv.kind === "claude";
    // The record can already hold this model while the live session still reports
    // another (a switch the CLI refused, or a read-back that raced it): a pick must then
    // be pushed again, not swallowed because the RECORD already agrees — that left the
    // user clicking a model that "did nothing".
    const liveModel = pushLive ? useConversationStore.getState().sessions[id]?.state.model : null;
    // Compared as picker rows: the live id is the resolved one (`claude-fable-5-2`), the
    // pick an alias (`fable`). An id outside the catalogue compares as itself.
    const row = (m: string) => modelFamily(m) ?? m;
    const liveAgrees = !pushLive || (liveModel != null && row(liveModel) === row(model));
    if (conv.model === model && liveAgrees) return;
    if (conv.model !== model) {
      const updated = { ...conv, model };
      set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
      syncToCore("upsertConversation(model)", () => commands.upsertConversation(convToRecord(updated)));
    }
    if (pushLive) syncToCore("setModel(live)", () => commands.setModel(conv.handle!, model));
  },

  setConvBackend: (id, kind, model) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv) return;
    // Backend is fixed at creation: once a session exists (or ever existed), the
    // transport + message format are engaged and cannot switch. Only a pristine,
    // never-spawned conversation may flip. This guard is the safety net behind the
    // composer already hiding the other backend once the conversation is locked.
    if (conv.sessionId || conv.handle) return;
    // A spawn IN FLIGHT is engaged too: sessionId/handle only land at its end, but the
    // actor being started already reads the kind captured at send time. Flipping now
    // would persist kind=X with a session of backend Y — history invisible on reload,
    // resume permanently broken (review HIGH). The pick is refused, not queued.
    if (isSpawning(id)) return;
    if (conv.kind === kind && conv.model === model) return;
    const updated = { ...conv, kind, model };
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    // No live push (guarded above → no handle): persist the pick so the eventual
    // spawn starts on the chosen backend + model.
    syncToCore("upsertConversation(backend)", () => commands.upsertConversation(convToRecord(updated)));
  },

  setConvEffort: (id, effort) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv) return;
    const updated = { ...conv, effort };
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    syncToCore("upsertConversation(effort)", () => commands.upsertConversation(convToRecord(updated)));
    // Codex effort rides the next turn as an override, not a live command (see setConvModel).
    if (conv.handle && conv.kind === "claude")
      syncToCore("setEffortLevel(live)", () => commands.setEffortLevel(conv.handle!, effort));
  },

  setConvUltracode: (id, on) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv) return;
    // Claude only: Codex has no such flag — a stray `true` there would be persisted and
    // then shown nowhere. Switching OFF is always accepted: a fresh conversation just
    // flipped to Codex still has to drop the Claude-side request it carried.
    if (on && conv.kind !== "claude") return;
    if (conv.ultracode !== on) {
      const updated = { ...conv, ultracode: on };
      set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
      syncToCore("upsertConversation(ultracode)", () => commands.upsertConversation(convToRecord(updated)));
    }
    // Pushed even when the record already agrees: the live session can still disagree
    // (a refused switch, or one turned from elsewhere), and a click must not be swallowed.
    if (conv.handle && conv.kind === "claude")
      syncToCore("setUltracode(live)", () => commands.setUltracode(conv.handle!, on));
  },

  setConvPermission: (id, mode) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || conv.permissionMode === mode) return;
    const updated = { ...conv, permissionMode: mode };
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    syncToCore("upsertConversation(permission)", () => commands.upsertConversation(convToRecord(updated)));
    // On a server, the record alone cannot tell a pick from a mode the process left behind:
    // marked until a session confirms it (see `permissionPicks.ts`).
    if (convMachineId(get(), id)) markPermissionPick(id);
    if (conv.handle)
      syncToCore("setPermissionMode(live)", () => commands.setPermissionMode(conv.handle!, mode));
  },

  settleConvPermission: (id, mode) => {
    clearPermissionPick(id);
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || conv.permissionMode === mode) return;
    const updated = { ...conv, permissionMode: mode };
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    syncToCore("upsertConversation(permission settled)", () => commands.upsertConversation(convToRecord(updated)));
  },

  setConvCleanOutput: (id, enabled) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || conv.cleanOutput === enabled) return; // idempotent
    const updated = { ...conv, cleanOutput: enabled };
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    // Display-only: persist the per-conversation choice, but nothing to push to the
    // live stream (the renderer reads the record directly).
    syncToCore("upsertConversation(cleanOutput)", () =>
      commands.upsertConversation(convToRecord(updated)),
    );
  },

  setConvClaudeAccount: (id, accountId, opts) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || conv.kind !== "claude") return; // accounts are a Claude-side concept
    // A remote (SSH) conversation can only run on the server's own account: the core refuses
    // any other one at spawn, so accepting it here would leave the conversation unable to
    // send. Moving it back to the default is always allowed (that is the repair path).
    if (accountId !== null && get().repos.find((r) => r.id === conv.repoId)?.machineId) return;
    // A pick by the USER pins the conversation against the auto-switch (see
    // `autoSwitchSuspended`) — recorded even when it re-states the current account: choosing
    // to stay on a nearly-full account is as deliberate as choosing to leave one.
    if (!opts?.auto) noteManualAccountPick(id, accountId);
    if ((conv.claudeAccountId ?? null) === accountId) return; // idempotent
    const updated: Conversation = {
      ...conv,
      claudeAccountId: accountId,
      // Only an AUTOMATIC switch arms the cooldown. A manual pick is the user's explicit
      // intent and must never be throttled — nor should it postpone a later auto-switch.
      lastAccountSwitchAt: opts?.auto ? Date.now() : conv.lastAccountSwitchAt,
    };
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    // Through the DEDICATED command, never the wholesale upsert: the core only writes this
    // column there (a stale record re-upserted elsewhere must not resurrect a removed id).
    syncToCore("setConversationClaudeAccount", () =>
      commands.setConversationClaudeAccount(id, accountId),
    );
    // A LIVE process cannot change account — the CLI reads its credentials once at
    // startup — so applying the choice means stopping it and letting the next turn
    // re-spawn (lazily, with `--resume`, so the transcript continues untouched).
    //
    // That restart is deliberately NOT done here: this may be called mid-turn, and
    // killing a running turn to change account is exactly what the feature must never do.
    // `ClaudeAccountApplyHost` performs it at the next safe boundary instead, and until
    // then `liveClaudeAccountId` keeps the composer honest about which account is really
    // in use.
  },

  setReminder: (id, reminder) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || conv.pendingReminder === reminder) return; // idempotent: no churn
    const updated = { ...conv, pendingReminder: reminder };
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    syncToCore("upsertConversation(reminder)", () => commands.upsertConversation(convToRecord(updated)));
  },

  linkConversationToTask: (id, task) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv) return;
    const updated = {
      ...conv,
      tosseTaskId: task?.id ?? null,
      tosseTaskTitle: task?.title ?? null,
      tosseTaskStatus: task?.status ?? null,
    };
    // Idempotent: linking the same task twice must not queue a redundant write (the
    // tasks view calls this on every "Start", including the ones that reopen).
    if (
      conv.tosseTaskId === updated.tosseTaskId &&
      conv.tosseTaskTitle === updated.tosseTaskTitle &&
      conv.tosseTaskStatus === updated.tosseTaskStatus
    ) {
      return;
    }
    set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
    syncToCore("upsertConversation(tosseTask)", () =>
      commands.upsertConversation(convToRecord(updated)),
    );
  },
}));

/**
 * Re-stamp every linked conversation with its task's CURRENT title and status.
 *
 * Called whenever the CRM has just been read (the tasks view's briefing / backlog), so
 * the denormalised copy tracks reality while there IS a network — and stays legible,
 * frozen at its last-known value, when there is not. A task the CRM no longer returns
 * is deliberately LEFT ALONE rather than blanked: the briefing omits whole categories
 * of tasks on purpose (done, backlog, parked), and treating "absent from this payload"
 * as "gone" would erase the link the moment a task is finished — exactly when the user
 * still wants to see which conversation did it.
 *
 * Returns the number of conversations actually re-stamped (0 = nothing to do), which
 * is what makes it cheap to call on every refetch.
 */
export function refreshLinkedTaskMeta(tasks: LinkedTosseTask[]): number {
  if (tasks.length === 0) return 0;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const store = useConversationsStore.getState();
  const stale = store.conversations.filter((c) => {
    const task = c.tosseTaskId ? byId.get(c.tosseTaskId) : undefined;
    return task != null && (task.title !== c.tosseTaskTitle || task.status !== c.tosseTaskStatus);
  });
  for (const conv of stale) {
    store.linkConversationToTask(conv.id, byId.get(conv.tosseTaskId!)!);
  }
  return stale.length;
}

/**
 * Create a new conversation at the root of the registered folder `repoId`, with a
 * fresh stable id. Returns its stable id.
 *
 * By id, never by path: a folder is the pair (machine, path), and a local clone and a
 * server folder — or two servers — can share a path. Throws when the folder is no longer
 * registered: opening the conversation in some other folder would be worse than refusing.
 * To open a folder of THIS Mac by its path (registering it if new), use
 * [`createConversationInFolder`].
 *
 * Lazy policy: NO `claude` process is spawned here — only the metadata record is
 * created. The live session is spawned on the first message (see
 * [`ensureConversationSession`]).
 */
export function createConversationInRepo(
  repoId: string,
  // The backend is chosen HERE (the "+" selector) and immutable afterwards. Defaults
  // to Claude, so every existing caller and the no-Codex case are unchanged.
  kind: BackendKind = "claude",
): string {
  const repo = useConversationsStore.getState().repos.find((r) => r.id === repoId);
  if (!repo) throw new Error("This folder is no longer registered in Flight Deck.");
  return createConversationInWorktree(repo.id, repo.path, kind);
}

/**
 * Create a new conversation in the folder at `path` on THIS Mac, registering it first
 * if Flight Deck does not know it yet (see `addRepo`: a server folder at the same path
 * is never picked). For a folder the caller already holds by id, use
 * [`createConversationInRepo`].
 */
export function createConversationInFolder(path: string, kind: BackendKind = "claude"): string {
  return createConversationInRepo(useConversationsStore.getState().addRepo(path).id, kind);
}

/**
 * File a still-EMPTY conversation on this Mac under the server folder `folder` (registered if
 * Flight Deck does not know it yet) and root it at `cwd` there — the server launch's last step,
 * once its worktree exists. The SAME conversation, so its title, TOSSE task link, model and
 * permission choices, draft and selection all stay; what was this Mac's alone goes: its
 * terminal, and a Claude account of this Mac (a server runs on its own).
 *
 * Both writes are awaited and a failure throws: a conversation half-moved (filed under the
 * server here, not in the database) would come back on this Mac at the next launch.
 */
export async function moveConversationToServer(
  convId: string,
  machineId: string,
  folder: string,
  cwd: string,
): Promise<void> {
  const st = useConversationsStore.getState();
  const conv = st.conversations.find((c) => c.id === convId);
  if (!conv) throw new Error("This conversation no longer exists.");
  if (conv.sessionId || conv.handle) throw new Error(`This conversation already started on this ${MACHINE}.`);
  const existing = st.repos.find((r) => r.path === folder && r.machineId === machineId);
  const repo: Repo = existing ?? { id: uid(), path: folder, addedAt: Date.now(), machineId };
  // Removed while a write below was on its way: never written back (an upsert would bring
  // the deleted row back to life, filed under the server).
  const current = (): Conversation => {
    const c = useConversationsStore.getState().conversations.find((x) => x.id === convId);
    if (!c) throw new Error("This conversation was removed during the move.");
    return c;
  };
  if (!existing) {
    const res = await commands.upsertRepo(repoToRecord(repo));
    if (res.status === "error") throw new Error(`Couldn't save the server folder: ${res.error}`);
    useConversationsStore.setState((s) => ({ repos: [...s.repos, repo] }));
  }
  current();
  disposeTerminal(convId);
  if (conv.claudeAccountId) {
    const res = await commands.setConversationClaudeAccount(convId, null);
    if (res.status === "error") throw new Error(`Couldn't save the conversation's account: ${res.error}`);
  }
  const moved: Conversation = {
    ...current(),
    repoId: repo.id,
    cwd,
    liveCwd: null,
    bypassAllowed: false,
    claudeAccountId: null,
    lastActivityAt: Date.now(),
  };
  const res = await commands.upsertConversation(convToRecord(moved));
  if (res.status === "error") throw new Error(`Couldn't save the conversation: ${res.error}`);
  useConversationsStore.setState((s) => ({
    conversations: s.conversations.map((c) => (c.id === convId ? moved : c)),
  }));
}

/**
 * Create a new conversation in an EXISTING repo but rooted at `cwd` — typically a
 * git worktree of that repo (or the repo's own folder, for
 * [`createConversationInRepo`]). Reuses the repo's id (so the conversation still
 * groups under it in the sidebar) while spawning `claude` in the worktree
 * directory. Returns the new conversation's stable id.
 *
 * This is how the app starts an agent "directly in a worktree": same repo group,
 * a different working directory. The worktree indicator/badge resolve that cwd
 * and light up accordingly. Lazy as ever — no process is spawned here.
 */
export function createConversationInWorktree(
  repoId: string,
  cwd: string,
  kind: BackendKind = "claude",
): string {
  const id = uid();
  const now = Date.now();
  const remote = !!useConversationsStore.getState().repos.find((r) => r.id === repoId)?.machineId;
  useConversationsStore.getState().addConversation({
    id,
    name: DEFAULT_CONV_NAME,
    repoId,
    cwd,
    createdAt: now,
    // A brand-new conversation is the most recent activity → top of the list.
    lastActivityAt: now,
    sessionId: null,
    handle: null, // no live process until the first message
    liveCwd: null,
    bypassAllowed: false,
    // Seed the backend's OWN configured default (Settings → Models), so a Codex
    // conversation never carries a Claude alias its binary would reject at thread/start.
    model: defaultModelFor(kind),
    effort: defaultEffortFor(kind),
    ultracode: false,
    permissionMode: DEFAULT_PERMISSION_MODE,
    pendingReminder: null,
    // null = inherit the global "clean output" default; the composer chip sets an
    // explicit per-conversation override.
    cleanOutput: null,
    kind,
    // Not started from the TOSSE tasks view: that surface links the conversation
    // itself, right after creating it (linkConversationToTask).
    tosseTaskId: null,
    tosseTaskTitle: null,
    tosseTaskStatus: null,
    // Starts on the account chosen in Settings → Accounts (null = the default one, which
    // is the whole of a single-account setup). Codex has no account concept, and a REMOTE
    // repo always runs on the server's own account.
    claudeAccountId: kind === "claude" ? defaultAccountForNewConversation({ remote }) : null,
  });
  return id;
}

/** Branch/dir name for an app-created worktree when starting a conversation in one. */
function autoWorktreeBranch(): string {
  return `wt-${Date.now().toString(36)}`;
}

/** The existing LOCAL repo whose path is the longest prefix of `cwd`, or a freshly-added
 *  repo at `repoRoot` when the cwd belongs to a repo the app never opened. Mirrors
 *  the front's existing longest-prefix conversation↔repo association.
 *
 *  Local folders only: the transcripts this resolves come from THIS Mac's disk, and a
 *  server folder at the same path is another folder — attaching the conversation to it
 *  would resume it over SSH, where its transcript does not exist. */
/** The folder a conversation found in History lands in: the longest-prefix folder ON ITS
 *  MACHINE (`machineId` null = this Mac), else a new one at its repo root there. A folder is
 *  (machine, path): a server's transcript never lands in a local folder of the same path, nor a
 *  local one in a server's. */
function resolveOrCreateRepoForCwd(cwd: string, repoRoot: string, machineId: string | null): Repo {
  const store = useConversationsStore.getState();
  const match = store.repos
    .filter((r) => (r.machineId ?? null) === machineId)
    .filter((r) => cwd === r.path || cwd.startsWith(r.path.replace(/\/+$/, "") + "/"))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (match) return match;
  return machineId ? store.addRemoteRepo(machineId, repoRoot) : store.addRepo(repoRoot);
}

/**
 * The per-conversation controls a BRANCH inherits from the conversation it was forked
 * from. A fork continues the very same work, so it must run on the same model / effort /
 * permission mode: seeding it with the product defaults instead would silently move the
 * branch to another model (and another plan burn) with nothing on screen saying so.
 *
 * Optional everywhere it is accepted: re-activating a conversation picked from the
 * History panel has NO source conversation to copy from, and keeps the defaults.
 */
export interface InheritedControls {
  model: string | null;
  effort: string | null;
  ultracode: boolean;
  permissionMode: string | null;
  cleanOutput: boolean | null;
  /** The Claude account the source runs on (`null` = the default one). Inherited for the
   *  same reason as the model: a branch that silently jumped to another account would bill
   *  the work to a subscription the user never picked for it. */
  claudeAccountId: string | null;
}

/** Snapshot the controls a fork must carry over from its source conversation. Single
 *  definition shared by BOTH fork paths (Claude transcript copy + native Codex branch)
 *  so the two can't drift apart on what a branch inherits. */
export function inheritedControls(source: Conversation): InheritedControls {
  return {
    model: source.model,
    effort: source.effort,
    ultracode: source.ultracode,
    permissionMode: source.permissionMode,
    cleanOutput: source.cleanOutput,
    claudeAccountId: source.claudeAccountId,
  };
}

/**
 * Bring a conversation discovered on disk (the history panel) back into the app.
 *
 * Reuses the existing repo ON THE ROW'S MACHINE (this Mac, or the paired server its
 * transcript was listed on) whose path is the longest prefix of its cwd, else
 * AUTO-ADDS a repo at the derived repo root there (so a conversation from a folder the app
 * never opened still lands in the sidebar, grouped under its repo). Inserts the
 * conversation row with a FRESH stable id — the original was forgotten when it left
 * the app — while preserving Claude's `session_id` so the next message resumes it
 * (`--resume`). When the same `session_id` is already present (it was never actually
 * forgotten), just selects it instead of duplicating. Returns the stable id.
 *
 * Lazy as ever: NO `claude` process is spawned here; selection + the first message
 * drive the (re)spawn, and the thread fills from the on-disk transcript.
 *
 * `inherit` is for the Claude FORK path, which reuses this inserter to materialize a
 * branch: it carries the source conversation's controls over instead of the product
 * defaults. Omitted for the History panel, where there is no source to copy from.
 */
export function reactivateDiskConversation(
  d: DiskConversation,
  inherit?: InheritedControls,
): string {
  const store = useConversationsStore.getState();
  // A History row is (machine, session): the conversation already in the app is the one with
  // that session ON THAT MACHINE.
  const machineId = d.machine_id ?? null;
  const existing = store.conversations.find(
    (c) => c.sessionId === d.session_id && convMachineId(store, c.id) === machineId,
  );
  if (existing) {
    store.selectConversation(existing.id);
    return existing.id;
  }
  // A server's row comes back as a conversation running THERE: its folder is (machine, path),
  // its history is read on the server, and its first message re-joins the server's
  // `flightdeckd` by session id — the daemon resolves its row for that session (an archived
  // one included, which the attach un-archives) and resumes it, never starting a second one.
  const repo = resolveOrCreateRepoForCwd(d.cwd, d.repo_root, machineId);
  // Keep the original cwd as-is. If its worktree was since removed, the FIRST message's
  // spawn fails with a missing-cwd error and `ensureConversationSession`'s existing
  // fallback repoints to the repo's main checkout and starts a FRESH session (with a
  // notice) — the same graceful path an in-app conversation gets when its worktree is
  // deleted. Pre-resolving to repo_root here would instead let the spawn succeed and the
  // `--resume` fail silently (the fallback's `cwd` guard wouldn't trigger), so don't.
  const cwd = d.cwd;
  const id = uid();
  // Reactivate onto the SAME backend the conversation ran on (the disk row carries it),
  // so a Codex thread comes back as a Codex conversation — its cold history reads from the
  // rollout and the next message resumes via `thread/resume`, not `claude --resume`. Seed
  // the backend's own default model/effort so a Codex conversation never carries a Claude
  // alias its binary would reject at thread/start.
  const kind: BackendKind = d.backend === "codex" ? "codex" : "claude";
  const remote = !!repo.machineId;
  const controls: InheritedControls = inherit ?? {
    model: defaultModelFor(kind),
    effort: defaultEffortFor(kind),
    ultracode: false,
    permissionMode: DEFAULT_PERMISSION_MODE,
    // null = inherit the global "clean output" default; the composer chip sets an
    // explicit per-conversation override.
    cleanOutput: null,
    // No source to inherit from (a History-panel import), and a transcript records no
    // account: start on the configured default, like a new conversation.
    claudeAccountId: kind === "claude" ? defaultAccountForNewConversation({ remote }) : null,
  };
  useConversationsStore.getState().addConversation({
    id,
    // An untitled conversation falls back to its first prompt — cleaned up first, or a
    // conversation opened on a slash command would be NAMED with the CLI's raw
    // `<command-message>…<command-name>` wrapper.
    name: (d.title ?? "").trim() || userMessagePreviewText(d.excerpt).trim() || DEFAULT_CONV_NAME,
    repoId: repo.id,
    cwd,
    // The transcript's last-message time is the best available creation/activity proxy
    // (the real created_at was lost with the SQLite row), and keeps recency ordering sane.
    createdAt: d.mtime_ms,
    lastActivityAt: d.mtime_ms,
    sessionId: d.session_id,
    handle: null, // no live process until the first message (lazy)
    liveCwd: null,
    bypassAllowed: false,
    model: controls.model,
    effort: controls.effort,
    ultracode: controls.ultracode,
    permissionMode: controls.permissionMode,
    pendingReminder: null,
    cleanOutput: controls.cleanOutput,
    kind,
    // A conversation brought back from disk gets a FRESH stable id — the row that
    // carried any TOSSE link was forgotten with the old one, and the transcript holds
    // no trace of it. Relinking is a click away in the tasks view.
    tosseTaskId: null,
    tosseTaskTitle: null,
    tosseTaskStatus: null,
    // A FORK carries its source's account over; a History-panel import falls back to the
    // configured default (see `controls` above). A REMOTE repo runs on the server's own
    // account whatever the source said — the core would refuse any other one at spawn.
    claudeAccountId: kind === "claude" && !remote ? controls.claudeAccountId : null,
  });
  return id;
}

/**
 * Materialize a native Codex fork (a `thread/fork` result) as a real conversation. The Claude
 * fork path (`reactivateDiskConversation`) hardcodes `kind:"claude"` and takes a transcript
 * file, whereas a Codex branch is just a new thread id + resolved model — so it needs its own
 * inserter. Lands in the SOURCE conversation's repo + cwd, with the forked thread as its
 * `sessionId` (the resume key), so selecting it loads the branch's history via the
 * `conv.kind==="codex"` cold-load path. `addConversation` auto-selects it. Returns the new id.
 */
export function materializeCodexBranch(
  source: Conversation,
  forkThreadId: string,
  forkModel: string | null,
  name: string,
): string {
  const id = uid();
  const now = Date.now();
  // Same rule as the Claude fork: the branch runs on the controls of the conversation it
  // came from, never on the product defaults.
  const inherit = inheritedControls(source);
  useConversationsStore.getState().addConversation({
    id,
    name,
    repoId: source.repoId,
    cwd: source.liveCwd ?? source.cwd,
    createdAt: now,
    lastActivityAt: now,
    // The forked thread id IS the conversation's resume key (like Claude's session_id).
    sessionId: forkThreadId,
    handle: null,
    liveCwd: null,
    bypassAllowed: false,
    // The forked thread's resolved Codex model (fall back to the source's, then the default).
    model: forkModel ?? inherit.model ?? defaultModelFor("codex"),
    effort: inherit.effort ?? defaultEffortFor("codex"),
    // Ultracode is a Claude-only switch — a Codex branch never carries it, whatever
    // the source says (its own top rung is the `ultra` EFFORT, covered by `effort` above).
    ultracode: false,
    permissionMode: inherit.permissionMode,
    pendingReminder: null,
    cleanOutput: inherit.cleanOutput,
    kind: "codex",
    // A fork deliberately does NOT inherit the source's TOSSE link: one task keeps one
    // conversation, so two rows claiming the same task would make "reopen the linked
    // conversation" ambiguous. Link the branch by hand from the tasks view if it is the
    // one that should carry the work.
    tosseTaskId: null,
    tosseTaskTitle: null,
    tosseTaskStatus: null,
    // Codex has no Claude account.
    claudeAccountId: null,
  });
  return id;
}

/**
 * Boot: hydrate the store from the core's persisted state. Called once at App
 * mount. The store starts empty — persistence lives in the Rust core, not in the
 * webview — so nothing is in memory until this runs.
 *
 * Lazy policy: boot spawns NOTHING. Conversations are listed from their
 * metadata; a conversation's transcript is loaded on demand when it is shown
 * (see [`loadConversationHistory`]) and its `claude` process is spawned only when
 * the user sends a message. An empty store stays empty — no default conversation.
 */
/**
 * Mirror, in memory, the detach the core performed when a Claude account was removed:
 * every conversation that ran on it falls back to the default account. In memory only —
 * `delete_claude_account` already cleared the column, in the same transaction.
 *
 * Without it the in-memory copies keep the dead id: the composer names an account that
 * no longer exists and every spawn is refused until a relaunch. A LIVE session on it is
 * left to `ClaudeAccountApplyHost`, which restarts it on the default account at the next
 * safe boundary (the core refuses the removal while one is running anyway).
 */
export function detachClaudeAccount(accountId: string): void {
  useConversationsStore.setState((s) => ({
    conversations: s.conversations.map((c) =>
      c.claudeAccountId === accountId ? { ...c, claudeAccountId: null } : c,
    ),
  }));
  // Nor should it stay the default for NEW conversations.
  const prefs = useClaudeAccountPrefs.getState();
  if (prefs.defaultAccountId === accountId) prefs.set({ defaultAccountId: null });
}

export async function bootConversations(): Promise<void> {
  const res = await commands.loadPersistedState();
  if (res.status === "ok") {
    // Seed the account mirror BEFORE any conversation can be created: the "default account
    // for new conversations" preference is validated against it, and waiting for a
    // component to mount the account query left it unloaded at boot.
    useClaudeAccountList
      .getState()
      .setAccounts((res.data.claude_accounts ?? []).map(toAccountSummary));
    useConversationsStore.setState({
      machines: (res.data.machines ?? []).map(recordToMachine),
      repos: res.data.repos.map(recordToRepo),
      conversations: res.data.conversations.map(recordToConv),
      activeId: res.data.active_id,
    });
    markConversationsBooted();
    // The core may have re-filed conversations an older version ran on the wrong machine
    // (it ran before this load, so the rows above are already repaired): say what it did.
    void announceFolderRoutingRepair();
  } else {
    // A failed hydration leaves the store empty — INDISTINGUISHABLE from a fresh
    // install, so all the user's conversations would appear silently gone. Surface
    // it loudly: a corrupt/locked DB is a real problem, not "no conversations yet".
    console.error("loadPersistedState failed:", res.error);
    useAppErrors
      .getState()
      .pushError(
        "Couldn't load your conversations — the database may be corrupted or locked. Your data is not lost; restart the app.",
        res.error,
      );
  }
}

/**
 * Pick back up the sessions still running in the core as this front starts — once the persisted
 * conversations are in AND the session listeners are attached (the re-sent state would be lost
 * otherwise). None at a normal launch: no session outlives the app. All of them when the page was
 * reloaded under a live core — the window's web content process died (WebKit killed it) and was
 * reloaded, or a dev reload — while every `claude` kept running: each handle is bound back (or the
 * next send spawned a SECOND `claude` on the same transcript, and every event of the first was
 * dropped), and what the front had been told of it — its state, the prompts still waiting on the
 * user, its background work — is sent again. A session whose conversation is gone is stopped. A
 * crash of the window is said, once.
 */
export async function recoverLiveSessions(): Promise<void> {
  const fail = (what: string, e: unknown) => {
    console.error(`recoverLiveSessions: ${what} failed:`, e);
    useAppErrors
      .getState()
      .pushError(
        "Couldn't pick the running conversations back up after the window reloaded. Restart the app to see them.",
        e instanceof Error ? e.message : String(e),
      );
  };
  try {
    if ((await commands.takeViewCrashes()) > 0) {
      useAppErrors
        .getState()
        .pushError(
          "Flight Deck's window crashed and was reloaded.",
          "Conversations that were running kept running, and are picked back up here.",
        );
    }
  } catch (e) {
    console.error("takeViewCrashes failed:", e);
  }
  let live;
  try {
    live = await commands.listLiveSessions();
  } catch (e) {
    fail("listing the live sessions", e);
    return;
  }
  const store = useConversationsStore.getState();
  const rebound: string[] = [];
  for (const s of live) {
    const conv = store.conversations.find((c) => c.id === s.conversation_id);
    if (!conv) {
      syncToCore("stopSession", () => commands.stopSession(s.session));
      continue;
    }
    if (conv.handle) continue;
    store.setHandle(conv.id, s.session, s.allow_bypass, s.claude_account_id ?? null);
    rebound.push(s.session);
  }
  if (rebound.length === 0) return;
  try {
    await commands.resyncLiveSessions(rebound);
  } catch (e) {
    fail("re-sending their state", e);
  }
}

/** The paired server a conversation runs on (its folder's `machineId`), or `null` for this Mac /
 *  an unknown id. Pure over a store snapshot, so it serves selectors and imperative reads alike —
 *  the one discriminant for every surface that would otherwise read THIS Mac's disk for a session
 *  whose files live on that server. */
export function convMachineId(
  s: { conversations: { id: string; repoId: string }[]; repos: { id: string; machineId?: string | null }[] },
  convId: string,
): string | null {
  const conv = s.conversations.find((c) => c.id === convId);
  return conv ? (s.repos.find((r) => r.id === conv.repoId)?.machineId ?? null) : null;
}

/** The NAME of the paired server a conversation runs on — what a refusal says ("… on Base") —
 *  or `null` for this Mac / an unknown id. Never null for a folder whose machine is no longer
 *  paired: that folder is still on a server (see `serverLabel`). A string/null, so it serves as
 *  a stable selector. */
export function convServerName(
  s: {
    conversations: { id: string; repoId: string }[];
    repos: { id: string; machineId?: string | null }[];
    machines: { id: string; label: string }[];
  },
  convId: string,
): string | null {
  const machineId = convMachineId(s, convId);
  return machineId ? serverLabel(s.machines, machineId) : null;
}

/** A conversation's live Rust session handle, or null if it isn't spawned. */
export function liveHandle(convId: string): string | null {
  return (
    useConversationsStore.getState().conversations.find((c) => c.id === convId)?.handle ?? null
  );
}

/**
 * Acknowledge ("Seen") a conversation's reminder: mark the last turn seen in the
 * LIVE message store (so it drops to idle now) AND clear the PERSISTED reminder
 * (so the acknowledgement survives a restart). This is the single "Seen" entry point
 * the UI calls — distinct from the raw `markSeen`, which the history loaders use to
 * silence a replayed PAST completion WITHOUT touching the persisted reminder: an
 * unopened reminder must survive a restart, so merely OPENING a conversation can't
 * clear it — only this explicit acknowledgement (or the next message) does.
 */
export function acknowledgeConversation(convId: string): void {
  useConversationStore.getState().markSeen(convId);
  useConversationsStore.getState().setReminder(convId, null);
  // Tell remote clients the alert is gone — without this, a phone keeps showing
  // an attention state the desktop already dismissed. Single "Seen" entry point,
  // so every surface (row ✓, card button, remote tool) publishes exactly once.
  const conv = useConversationsStore.getState().conversations.find((c) => c.id === convId);
  void commands.publishControlEvent("attention_cleared", convId, conv?.name ?? "", {
    reason: "acknowledged",
  });
}

// In-flight spawns keyed by conversation id. Spawning is async (a round-trip to
// the core), so two concurrent callers — e.g. the "turn on" button and a message
// send firing at once — could both see a null handle and spawn TWO processes,
// leaking one as an orphan. Sharing the in-flight promise makes the spawn
// idempotent per conversation: concurrent callers await the same one.
const spawning = new Map<string, Promise<string>>();

/** Whether `convId` has a session spawn IN FLIGHT (worktree creation + process start).
 *  Consulted by the backend guard (`setConvBackend`) and the composer's picker lock:
 *  during this window the conversation has no sessionId/handle yet but is already
 *  engaged on the kind captured at send time. */
export function isSpawning(convId: string): boolean {
  return spawning.has(convId);
}

/**
 * Ensure a conversation has a LIVE `claude` session, spawning it lazily if not.
 * Returns the live handle. This is the single spawn point of the lazy policy —
 * called on the first message (and on any send after the session was stopped or
 * ended). A conversation with a `sessionId` is resumed (`--resume`) so the same
 * Claude session continues; a brand-new one starts fresh.
 *
 * The handle is bound synchronously before this resolves, so live events (which
 * the core keys by handle) route back to this conversation's stable id.
 */
export async function ensureConversationSession(
  convId: string,
  // `existingOnly`: REMOTE only — join the conversation's running claude on its server, never
  // start one (the resume pass, when the server's running daemon offers it).
  // `launch`: the server launch's own start of the conversation it moved (see `launchLocks`).
  opts?: { worktree?: boolean; historyTried?: boolean; existingOnly?: boolean; launch?: boolean },
): Promise<string> {
  let conv = useConversationsStore.getState().conversations.find((c) => c.id === convId);
  if (!conv) throw new Error(`conversation ${convId} not found`);
  if (conv.handle) return conv.handle;
  // Being moved to a server: a spawn now would start it on this Mac, in the folder the move
  // copies from. Refused, saying why — the launch starts it there itself.
  const movingTo = launchLockFor(convId);
  if (movingTo && !opts?.launch) throw new Error(launchLockedMessage(movingTo));
  const inflight = spawning.get(convId);
  if (inflight) return inflight;
  const promise = (async () => {
    const before = useConversationsStore.getState().conversations.find((c) => c.id === convId);
    if (!before) throw new Error(`conversation ${convId} not found`);
    let cwd = before.cwd;
    // First spawn requested in a fresh worktree: create one (app-managed, under
    // .claude/worktrees) and repoint the conversation's cwd into it BEFORE
    // spawning — so the session, its transcript, and `--resume` all live in the
    // worktree (cwd stays the single source of truth). Only on the very first
    // spawn (no sessionId yet); a later resume reuses the existing cwd and never
    // creates a second worktree. A failure throws so the send surfaces it.
    //
    // WHERE the process runs: the machine of this conversation's folder, read by id. A
    // folder is (machine, path), so the spawn carries both halves — the core used to guess
    // the machine from the path, and sent a local conversation over SSH whenever a server
    // folder sat at the same path. A conversation with no folder left refuses to spawn
    // rather than quietly running on this Mac. Resolved BEFORE the worktree step, which
    // must know it too.
    const spawnRepo = useConversationsStore.getState().repos.find((r) => r.id === before.repoId);
    if (!spawnRepo) throw new Error("This conversation's folder is no longer registered in Flight Deck.");
    const machineId = spawnRepo.machineId ?? null;
    // A REMOTE attach replays the daemon's ring INTO the thread, merging with what it already
    // shows: the server transcript's history must be in first, or it would land after the
    // replayed tail. And as it is NOW: a read from earlier in this run misses what the server did
    // since, and the ring may no longer hold it — a silent hole in the thread (see
    // `refreshHistoryForReattach`). Its own failure (the server out of reach) is surfaced by the
    // load, and the attach then has the same server to reach — it is not this spawn's to refuse.
    if (machineId && !opts?.historyTried) {
      await refreshHistoryForReattach(convId);
      // Deleted while its history was on its way: nothing left to spawn for.
      if (!useConversationsStore.getState().conversations.some((c) => c.id === convId)) {
        throw new Error(`conversation ${convId} not found`);
      }
    }
    if (opts?.worktree && !before.sessionId) {
      // `createWorktree` runs THIS Mac's git: on a server folder it would branch whatever
      // sits at that path here (a same-path clone, or nothing), and the conversation would
      // then spawn on the server in a folder that only exists on this Mac.
      if (machineId) throw new Error(SERVER_WORKTREE_UNSUPPORTED);
      const wt = await commands.createWorktree(spawnRepo.path, autoWorktreeBranch(), null, true);
      if (wt.status !== "ok") throw new Error(`could not create worktree: ${wt.error}`);
      useConversationsStore.getState().repointCwd(convId, wt.data.path);
      cwd = wt.data.path;
    }
    // Apply this conversation's persisted controls at spawn, so the live stream
    // starts in EXACTLY the model/effort/permission/ultracode the UI shows — never
    // the old hardcoded defaults. A pre-first-message pick is honored here too.
    // RE-READ the record here (not the `before` captured above): the worktree
    // creation can take seconds, and a control changed during that window must
    // reach the actor being started — most critically `kind` (belt to the
    // setConvBackend spawning guard: whatever kind spawns is the kind persisted).
    const atSpawn =
      useConversationsStore.getState().conversations.find((c) => c.id === convId) ?? before;
    // App-wide opt-in, read at spawn (the ONLY moment it can be applied): it unlocks
    // "Bypass permissions" as a choosable mode for this process without enabling it.
    // Remembered on the conversation below so the composer knows what this live session
    // can actually honour.
    const allowBypass = bypassPermissionsAllowed();
    const denyInsteadOfPrompting = denyInsteadOfPromptingEnabled();
    const autoBackgroundTasks = autoBackgroundTasksEnabled();
    // Code Mode for a NEW Claude session (the core ignores it on a resume, which keeps the mode
    // the session started in, and on a server folder, whose daemon can't run it).
    const codeMode = atSpawn.kind === "claude" && codeModeForNewConversations();
    // Same spawn-time read for the app-control policy: whether THIS session
    // advertises the in-process "flightdeck" MCP server (Settings → Control).
    const appControl = agentServerEnabled();
    // Which Claude account this process authenticates as. Read at spawn — the ONLY moment
    // it can be applied, since the CLI reads its credentials once at startup.
    const claudeAccountId = atSpawn.kind === "claude" ? (atSpawn.claudeAccountId ?? null) : null;
    // C9: the conversation's CURRENT title, so a REMOTE spawn's `attach --title`
    // carries it from the very first attach (gated + applied Rust-side — see
    // `spawn_session`). Omitted while the conversation is still on its own
    // placeholder name, so an untitled conversation never stamps that placeholder
    // as the daemon's authoritative title (see `conversationTitleForSpawn`'s doc).
    const conversationTitle = conversationTitleForSpawn(atSpawn.name);
    // Flight Deck's MCP permission / plugin cascade (Global → repository → this
    // conversation), resolved for this conversation: it lives in the process's flag layer,
    // so every spawn carries it to be re-applied right after `initialize`.
    const sessionOverrides =
      atSpawn.kind === "claude" ? sessionOverridesForConv(convId, atSpawn.repoId ?? null) : null;
    // Prompt suggestions ride the process's `initialize`, so they too are decided here.
    const promptSuggestions = atSpawn.kind === "claude" && useDisplay.getState().promptSuggestions;
    let res = await commands.spawnSession(
      cwd,
      atSpawn.sessionId ?? null,
      atSpawn.model,
      atSpawn.effort,
      atSpawn.permissionMode,
      // The backend is fixed at creation; the spawn routes to the Claude or Codex actor.
      atSpawn.kind,
      {
        ultracode: atSpawn.ultracode,
        allowBypassPermissions: allowBypass,
        denyInsteadOfPrompting,
        autoBackgroundTasks,
        codeMode,
        appControl,
        claudeAccountId,
        conversationTitle,
        sessionOverrides,
        promptSuggestions,
        machineId,
        // A remote spawn re-joins the server-side conversation this one ran under last
        // time, by its persisted id (see `daemon_conversation_for_spawn`).
        conversationId: convId,
        // Whether the mode above is a pick to apply to the process it re-joins, or what the
        // record last knew of it — kept only if the process still runs it (see
        // `permissionPicks.ts`).
        permissionPickPending: permissionPickPending(convId),
        existingOnly: !!machineId && !!opts?.existingOnly,
      },
    );
    // The first attempt's error, kept when the worktree fallback below retries (null =
    // no retry happened).
    let firstError: string | null = null;
    if (res.status !== "ok") {
      // The spawn may have failed because the conversation's cwd is GONE — its
      // worktree was removed. (A missing cwd and a missing `claude` binary both
      // surface as the same OS error.) If so, fall back to the repo's main
      // checkout and start FRESH there: resuming the old session would fail,
      // since its transcript lives under the deleted worktree's project, not the
      // main one (verified: `claude --resume` errors when the session isn't in
      // the current project). The user is told; prior turns already shown stay,
      // and the message they just sent goes to the new session.
      //
      // LOCAL conversations only: `pathExists` reads THIS Mac's disk, so for a server
      // conversation it answers about another folder — one that merely shares the path,
      // or none at all. A server spawn that failed (server unreachable, daemon too old…)
      // would otherwise be misread as a deleted worktree: a false notice, a rewritten cwd,
      // a dropped `--resume`, and the real error replaced by the retry's.
      const fallback = spawnRepo.path;
      if (
        !machineId &&
        fallback !== cwd &&
        !(await commands.pathExists(cwd)) &&
        (await commands.pathExists(fallback))
      ) {
        firstError = res.error;
        useConversationStore
          .getState()
          .addErrorTurn(
            convId,
            `⚠️ The worktree tied to this conversation was deleted. It is being restarted in the main working tree (${repoName(fallback)}) — new session.`,
          );
        useConversationsStore.getState().repointCwd(convId, fallback);
        res = await commands.spawnSession(
          fallback,
          null,
          atSpawn.model,
          atSpawn.effort,
          atSpawn.permissionMode,
          // Same backend on the fresh-worktree re-spawn.
          atSpawn.kind,
          {
            ultracode: atSpawn.ultracode,
            allowBypassPermissions: allowBypass,
            denyInsteadOfPrompting,
            autoBackgroundTasks,
            codeMode,
            appControl,
            // Same account too: a lost worktree must not silently change identity.
            claudeAccountId,
            conversationTitle,
            sessionOverrides,
            promptSuggestions,
            // Null by construction: the fallback only runs for a local folder (above).
            machineId,
            conversationId: convId,
            permissionPickPending: permissionPickPending(convId),
          },
        );
      }
    }
    if (res.status !== "ok") {
      // A spawn on a REMOTE repository failed — the strongest hint we ever get that a
      // server has gone away, and the one moment the user is definitely watching.
      // Deliberately a TRIGGER, not a verdict: this fails for plenty of reasons that
      // have nothing to do with reachability (a missing `claude`, a bad cwd), so the
      // real check decides, and the throw below is unaffected either way.
      if (machineId) void probeMachine(machineId);
      // The fallback re-spawn failed too: say so with BOTH causes — the retry's error
      // alone would hide what went wrong in the first place.
      throw new Error(
        firstError === null ? res.error : `${res.error} (first attempt: ${firstError})`,
      );
    }
    // Deleted while the spawn was out (a remote one waits on the daemon's version probe, up to
    // ~12 s on the first spawn of a run). Nothing maps this session to a conversation any more:
    // its events would all be dropped (a permission prompt unanswerable, an auto turn run
    // unseen) and nothing would ever stop it. Stop it — a remote one on its server too, as the
    // removal of a live conversation does — and refuse the send that asked for it.
    if (!useConversationsStore.getState().conversations.some((c) => c.id === convId)) {
      const orphan = res.data;
      syncToCore("stopSession", () => commands.stopSession(orphan));
      throw new Error(`conversation ${convId} not found`);
    }
    // Before setHandle: the pause host reacts to the new handle and must know already
    // whether this process can generate suggestions at all.
    noteSuggestionsOptIn(res.data, promptSuggestions);
    useConversationsStore
      .getState()
      .setHandle(convId, res.data, allowBypass, claudeAccountId);
    return res.data;
  })();
  spawning.set(convId, promise);
  try {
    return await promise;
  } finally {
    spawning.delete(convId);
  }
}

/**
 * Stop a conversation's live `claude` process (the "turn off" action). No-op if
 * it isn't running. The core also clears the handle via the terminal `ended`
 * event, but we drop it here too so the UI flips to "off" without waiting for the
 * round-trip. Distinct from `interrupt` (which only ends the current turn): this
 * kills the process. The on-disk transcript is untouched, so a later send (or
 * "turn on") resumes the same Claude session via `--resume`.
 */
export async function stopConversationSession(convId: string): Promise<void> {
  const conv = useConversationsStore.getState().conversations.find((c) => c.id === convId);
  if (!conv?.handle) return; // already off
  // Marked for the whole round trip: the core's `ended{stopped}` lands BEFORE stopSession
  // returns, and conversations watching this one must tell this app's own stop from a death.
  beginAppStop(convId);
  let res: Awaited<ReturnType<typeof commands.stopSession>>;
  try {
    res = await commands.stopSession(conv.handle);
    useConversationsStore.getState().setHandle(convId, null);
  } finally {
    endAppStop(convId);
  }
  // A remote Stop that could not reach its server (`link_failed` — the thread says so): its
  // `claude` may still run there, background work and bridge included. Neither is claimed gone,
  // and the stream mark stays, so the next launch or wake re-attaches it while it is at work —
  // where the user sees it and can stop it once the server is back.
  const outlives = res.status === "ok" && serverSessionOutlives(res.data);
  // Turned off on purpose: a remote one is not put back on at the next launch (its `ended`
  // event, which would say so, may be dropped — the handle was just cleared). After the unbind,
  // so a state still landing during the stop cannot write the mark back.
  if (!outlives) forgetRemoteStream(convId);
  // The core's terminal `ended` event is keyed by the (now-cleared) handle and
  // gets dropped, so the message store would keep the last live state (e.g.
  // busy=true) and the composer would stay locked. Reset it to idle so the
  // conversation reads as off and a new message can re-spawn it.
  useConversationStore.getState().clearState(convId);
  // Same reason: the bridge died with the process, but its `ended` clear won't fire
  // (handle already cleared) — drop the remote-control state here so the chip resets.
  if (!outlives) useRemoteControlStore.getState().clear(convId);
  if (res.status !== "ok") throw new Error(res.error);
}

/**
 * Turn a conversation's stream ON (the "turn on" action). Before spawning, it
 * re-syncs the timeline from Claude's on-disk transcript so any turns added
 * out-of-band — e.g. while the same session was resumed in a terminal
 * (`claude --resume`) — show up. `--resume` does not re-stream past messages, so
 * reading the transcript is the only way to pick them up.
 */
export async function startConversationSession(convId: string): Promise<string> {
  await reloadConversationHistory(convId);
  // The history was just read: not a second time by the spawn — nor, when that read failed (its
  // server out of reach), a second timeout and a second error before the attach even started.
  const handle = await ensureConversationSession(convId, { historyTried: true });
  // `reloadConversationHistory` marked the replayed turn seen, so the conversation is
  // now live + idle and its reminder bar is hidden. Reconcile the PERSISTED reminder
  // to match (clear it): otherwise a stale "review"/"error" would resurrect via the
  // off-branch the moment the stream is later stopped or the app is force-quit —
  // bringing the stream online IS engaging with it, like sending the next message.
  useConversationsStore.getState().setReminder(convId, null);
  return handle;
}

/**
 * Restart a conversation's stream (off→on): stop the live process if any, then
 * start it again. Clearing the handle in `stopConversationSession` first means
 * `ensureConversationSession` sees no live handle and genuinely re-spawns instead
 * of returning the dead one. Like "turn on", this re-syncs the on-disk transcript
 * (via `startConversationSession`) so externally-added turns appear.
 */
export async function restartConversationSession(convId: string): Promise<string> {
  await stopConversationSession(convId);
  return startConversationSession(convId);
}

/**
 * Put every conversation still set to "Bypass permissions" back to `default` — called
 * when the app-wide opt-in is turned OFF (Settings → General → Permissions).
 *
 * Withdrawing the permission to bypass has to take effect NOW, not at the next spawn:
 * a live session already running in bypass would otherwise keep skipping every prompt
 * until it is restarted, while the setting claims bypass is off. `setConvPermission`
 * both persists the demotion and pushes it to the live stream, so the two agree.
 * Conversations already on another mode are untouched (it is idempotent).
 *
 * A server conversation with NO live session here has no stream to push to, yet its process
 * may still be running in bypass under `flightdeckd` — a phone message, a queued turn or a
 * background agent would keep running every tool unasked while this Mac shows Default. It is
 * stopped on its server (`flightdeckd` never unlocks bypass for a process it starts itself);
 * a server that cannot be reached is surfaced as still running in Bypass. One another device
 * took over is that device's to stop (see `ownedOnServer`): it is not stopped from under it, but
 * the user is told it may still run in Bypass there, and how to end that.
 */
export function demoteBypassConversations(): void {
  const store = useConversationsStore.getState();
  const bypassing = store.conversations.filter((c) => c.permissionMode === "bypassPermissions");
  const byServer = (convs: Conversation[]) => {
    const grouped = new Map<string, Conversation[]>();
    for (const c of convs) {
      const machineId = convMachineId(store, c.id);
      if (machineId) grouped.set(machineId, [...(grouped.get(machineId) ?? []), c]);
    }
    return grouped;
  };
  for (const [machineId, convs] of byServer(detachedOnServer(bypassing))) {
    void stopOnServer(machineId, serverLabel(store.machines, machineId), convs, {
      stillRunning: [
        "it is still running in Bypass there until it can be reached",
        "they are still running in Bypass there until it can be reached",
      ],
    });
  }
  const owned = new Set(ownedOnServer(bypassing).map((c) => c.id));
  const heldElsewhere = bypassing.filter((c) => !c.handle && c.kind !== "codex" && !owned.has(c.id));
  for (const [machineId, convs] of byServer(heldElsewhere)) {
    const server = serverLabel(store.machines, machineId);
    useAppErrors
      .getState()
      .pushError(
        convs.length === 1
          ? `"${convs[0].name}" may still be running in Bypass on ${server}: another device took it over.`
          : `${convs.length} conversations may still be running in Bypass on ${server}: another device took them over.`,
        `This ${MACHINE} does not stop a conversation from under the device that holds it. Stop it from that device, or send it a message here to take it back: it then runs in Default.`,
      );
  }
  for (const c of bypassing) store.setConvPermission(c.id, "default");
}

// Conversations whose on-disk transcript has already been replayed this run — plus
// those BORN in this run (seeded by `addConversation` when the row has no session id),
// which never had a transcript to replay in the first place.
const historyLoaded = new Set<string>();
// The loads still in flight: a second caller awaits the SAME load instead of returning before
// it landed — a remote conversation's attach must not start replaying into a thread whose
// history is still on its way (the replay merges into what is already shown).
const historyLoading = new Map<string, Promise<void>>();

/** What a conversation's history read returned, whichever reader served it. */
type HistoryRead =
  | { ok: true; items: ConversationItem[]; context: ContextFill | null }
  | { ok: false };

/**
 * Read a conversation's history: Claude's transcript (and its context fill) or a Codex rollout —
 * on THIS Mac, or, for a conversation on a paired server, on that server (its transcript is
 * there: this Mac's disk has nothing of it, and the stream only replays what the daemon still
 * holds). A failure is surfaced here; `ok: false` leaves the timeline as it is.
 */
async function readConversationHistory(conv: Conversation, sessionId: string, verb: string): Promise<HistoryRead> {
  const store = useConversationsStore.getState();
  const machineId = convMachineId(store, conv.id);
  if (machineId && conv.kind !== "codex") {
    const res = await commands.loadConversationHistory(conv.id, sessionId);
    if (res.status !== "ok") {
      console.error(`${verb} remote history failed:`, res.error);
      useAppErrors
        .getState()
        .pushError(
          `Couldn't ${verb} a conversation's history from ${serverLabel(store.machines, machineId)}.`,
          fileReadErrorText(res.error),
        );
      return { ok: false };
    }
    return { ok: true, items: res.data.items, context: res.data.context };
  }
  const res =
    conv.kind === "codex" ? await commands.codexLoadHistory(sessionId) : await commands.loadSessionHistory(sessionId);
  // Distinguish a real failure from "nothing to show": a command-level error
  // (rare — the core itself rarely rejects; a corrupt transcript comes back as an
  // in-band history_error Notice item) is surfaced, an empty history is silent.
  if (res.status !== "ok") {
    console.error(`${verb} history failed:`, res.error);
    useAppErrors.getState().pushError(`Couldn't ${verb} a conversation's history.`, res.error);
    return { ok: false };
  }
  return { ok: true, items: res.data, context: null };
}

/**
 * Seed the context ring from what the history read brought (a server's transcript) or, for this
 * Mac's transcript, from its own reader. CLAUDE only — Codex has no cold context source (its ring
 * fills from the first live `thread/tokenUsage/updated` push). A missing/unreadable transcript is
 * NOT an error (the core returns an empty fill), so a status "error" here is a real failure worth
 * surfacing rather than swallowing.
 */
async function seedContextFill(convId: string, conv: Conversation, sessionId: string, read: ContextFill | null) {
  if (conv.kind === "codex") return;
  let fill = read;
  if (!fill) {
    const ctx = await commands.loadSessionContext(sessionId);
    if (ctx.status !== "ok") {
      console.error("loadSessionContext failed:", ctx.error);
      return;
    }
    fill = ctx.data;
  }
  // Tokens from the transcript; window from the persisted cache (the only place the real
  // 200k-vs-1M window is known before the first live turn).
  useConversationStore.getState().applyContextFill(convId, {
    context_tokens: fill.context_tokens,
    context_window: getCachedWindow(convId),
    context_usage: fill.context_usage ?? null,
  });
}

/**
 * Re-derive a conversation's active worktree from its transcript and restore it as
 * `liveCwd`, so the editor (and the worktree indicator/badge, which share
 * `effectiveCwd`) root on the RIGHT worktree even out of a live session and after
 * a restart — not the main checkout. `liveCwd` is in-memory only (no SQLite
 * column, no migration); the on-disk transcript is its durable source of truth.
 * Mirrors the live EnterWorktree/ExitWorktree interception in
 * `useGlobalSessionEvents`. A conversation that never touched a worktree (or last
 * did ExitWorktree) yields null → `effectiveCwd` falls back to `conv.cwd`.
 */
function rehydrateWorktreeCwd(convId: string, items: ConversationItem[]): void {
  useConversationsStore.getState().setLiveCwd(convId, worktreeCwdFromTranscript(items));
}

/**
 * Load a conversation's history from Claude's on-disk transcript into the message
 * store, keyed by its STABLE id — no process spawned (pure file IO). Idempotent
 * and run at most once per conversation per app run; `applyItem` also dedupes by
 * id, so a later live re-spawn never double-renders. A conversation with no
 * `sessionId` (never sent a message) has nothing to load.
 */
/**
 * Seed the side panel's session total (every agent's tokens) from disk: the transcript's last
 * `cost-state` line (Claude) or the rollout's last token count (Codex). LOCAL repos only — a
 * remote conversation's transcript lives on its server, and its CLI restores the total itself
 * (and a null seed here would wrongly mark the total "missing").
 */
async function seedSessionUsage(convId: string, conv: Conversation): Promise<void> {
  if (!conv.sessionId) return;
  const repo = useConversationsStore.getState().repos.find((r) => r.id === conv.repoId);
  if (repo?.machineId) return;
  const backend = conv.kind === "codex" ? "codex" : "claude";
  const res = await commands.loadSessionUsage(conv.sessionId, backend);
  if (res.status === "ok") useConversationStore.getState().applySessionUsageSeed(convId, res.data, backend);
  else console.error("loadSessionUsage failed:", res.error);
}

/**
 * Load a conversation's history from its transcript into the message store, keyed by its
 * STABLE id — no process spawned (file IO: this Mac's disk, or ONE read on the paired server a
 * remote conversation runs on). Run at most once per conversation per app run; a caller that
 * comes while it is in flight awaits that same load. `applyItem` also dedupes by id, so a later
 * live re-spawn (or a remote re-attach replaying the server's ring) never double-renders. A
 * conversation with no `sessionId` (never sent a message) has nothing to load. A read that FAILED
 * (a server out of reach) is not remembered as loaded: the next open tries again.
 */
export function loadConversationHistory(convId: string): Promise<void> {
  const inflight = historyLoading.get(convId);
  if (inflight) return inflight;
  if (historyLoaded.has(convId)) return Promise.resolve();
  historyLoaded.add(convId); // mark before awaiting to avoid a double-load race
  const load = loadConversationHistoryOnce(convId).finally(() => historyLoading.delete(convId));
  historyLoading.set(convId, load);
  return load;
}

async function loadConversationHistoryOnce(convId: string): Promise<void> {
  const conv = useConversationsStore.getState().conversations.find((c) => c.id === convId);
  if (!conv || !conv.sessionId) return;
  const sessionId = conv.sessionId;
  // Seed the active `/goal` (Claude only) from the transcript — INDEPENDENT of the history load
  // below, so it shows even when the RENDERED thread is empty: a conversation whose only on-disk
  // content is a goal still has one, since its `/goal` command echo is now dropped as noise. Goal
  // state is disk-only (not on the live stream).
  if (conv.kind !== "codex") void refreshActiveGoal(convId, sessionId);
  // Codex renders LIVE-only (a resumed thread re-streams nothing), so its cold history
  // comes from its on-disk ROLLOUT via a distinct reader (full tool fidelity); Claude
  // reads its transcript. Both return the same `ConversationItem[]` result shape.
  const read = await readConversationHistory(conv, sessionId, "load");
  if (!read.ok) {
    historyLoaded.delete(convId);
    return;
  }
  if (read.items.length === 0) return;
  const { ensureSession, applyItems, mergeHistory, markSeen, reanchorReplay } = useConversationStore.getState();
  ensureSession(convId);
  const shown = (useConversationStore.getState().sessions[convId]?.timeline.length ?? 0) > 0;
  if (shown) {
    // Something is already on screen: a message sent while this read was on its way (a remote
    // spawn waits for it), or a remote attach that went ahead after an earlier read failed. The
    // history goes around it — the older turns above — never all of it below.
    mergeHistory(convId, read.items);
  } else {
    // `hydrating: "history"` — a restored transcript has no wall-clock meaning, so suppress the
    // live tool/thinking duration stamps (else every reloaded tool shows a bogus "0ms"), and its
    // calls are never taken for the running turn's (see `Hydration`).
    // ONE commit for the whole history: subscribers derive once, not once per item.
    applyItems(convId, read.items, "history");
    // The transcript carries NO `turn_result`, so the remote-replay anchor was never
    // re-armed during hydration — pin it to the end now, so the FIRST live remote turn
    // splices at the tail of the restored history, not above it.
    reanchorReplay(convId);
  }
  // Root the editor on the worktree this conversation actually lives in, read back
  // from the transcript (its live cwd is in-memory only and lost on restart).
  rehydrateWorktreeCwd(convId, read.items);
  // Mark the restored history seen: a historical completion is not a fresh "Claude
  // just finished, go look", so only genuine LIVE completions surface as review. Not under a
  // live session: what it shows (a review, an open question) is its own, not history's.
  if (!liveHandle(convId)) markSeen(convId);
  // The side panel's session total (every agent's tokens), as the transcript last recorded it.
  await seedSessionUsage(convId, conv);
  // Seed the context ring from the transcript so it shows immediately on open, before any
  // new live turn reports usage.
  await seedContextFill(convId, conv, sessionId, read.context);
}

/**
 * Re-read a conversation's on-disk transcript and rebuild its timeline from
 * scratch. Unlike `loadConversationHistory` (additive, once per run), this RESETS
 * the session first, so it picks up turns appended out-of-band — e.g. the same
 * Claude session resumed in a terminal (`claude --resume`). The reset is required
 * for correctness: replaying an assistant message over an existing turn would
 * APPEND its blocks a second time (the reducer merges same-id blocks), duplicating
 * content. A failed or empty read leaves the current timeline untouched. Called
 * when the stream is (re)started from the UI; on a conversation that never sent a
 * message (no session_id) there is nothing to read.
 */
export async function reloadConversationHistory(convId: string): Promise<boolean> {
  // A first load still on its way would land on top of the rebuilt timeline: let it finish.
  await historyLoading.get(convId);
  const conv = useConversationsStore.getState().conversations.find((c) => c.id === convId);
  if (!conv?.sessionId) return true;
  const sessionId = conv.sessionId;
  // Re-seed the active `/goal` (Claude only) from the transcript — INDEPENDENT of the history reload
  // below, so it survives an empty rendered timeline (a conversation whose only on-disk content is
  // a goal, its command echo dropped as noise). Goal state is disk-only.
  if (conv.kind !== "codex") void refreshActiveGoal(convId, sessionId);
  // Codex cold history comes from its rollout reader; Claude from its transcript — this Mac's or
  // its server's (see loadConversationHistory). Same result shape either way.
  const read = await readConversationHistory(conv, sessionId, "reload");
  if (!read.ok) return false; // keep the current timeline
  if (read.items.length === 0) return true; // nothing on disk → keep timeline
  const { resetSession, applyItems, mergeHistory, markSeen, reanchorReplay } = useConversationStore.getState();
  // A session went live while the read was on its way (a remote conversation the launch resume
  // re-attached meanwhile): rebuilding would wipe what its replay already put on screen.
  if (liveHandle(convId) || isSpawning(convId)) {
    mergeHistory(convId, read.items);
    historyLoaded.add(convId);
    return true;
  }
  resetSession(convId);
  // `hydrating: "history"` — see loadConversationHistory: suppress live duration stamps on
  // replay; one commit for the whole history.
  applyItems(convId, read.items, "history");
  // Transcript carries no `turn_result` → pin the remote-replay anchor to the tail so
  // a later live remote turn splices at the end, not above the restored history.
  reanchorReplay(convId);
  // Re-root the editor on the conversation's actual worktree, re-derived from the
  // freshly re-read transcript (live cwd is in-memory only).
  rehydrateWorktreeCwd(convId, read.items);
  // Mark restored history seen so turning the stream on doesn't flash an old
  // conversation as "review" (only fresh LIVE completions should).
  markSeen(convId);
  // Re-seed the session total too — AFTER resetSession, which wiped it.
  await seedSessionUsage(convId, conv);
  // Re-seed the context ring from the transcript (resetSession cleared it); window from
  // the persisted cache (the real 200k-vs-1M value learned on a prior turn).
  await seedContextFill(convId, conv, sessionId, read.context);
  historyLoaded.add(convId); // the select-time loader is now satisfied for this run
  return true;
}

/**
 * Bring a conversation's thread up to date with its transcript before a remote session ATTACHES
 * (the launch / wake resume pass, or a send that starts its session): its server may have moved
 * on meanwhile — the conversation kept working from the phone, or its stream was on, while this
 * Mac was not watching. A history read earlier in this run is stale then: the attach replays only
 * what the daemon's ring still holds, and everything between that read and the ring's first line
 * would be missing from the thread with nothing saying so. So it is read again
 * ({@link reloadConversationHistory}, which merges around what a spawn under way already shows);
 * a first read of this run, or one still on its way, is fresh and is not doubled. A failed read
 * is surfaced by the reader.
 */
export async function refreshHistoryForReattach(convId: string): Promise<void> {
  const inflight = historyLoading.get(convId);
  if (inflight || !historyLoaded.has(convId)) {
    await (inflight ?? loadConversationHistory(convId));
    return;
  }
  await reloadConversationHistory(convId);
}

/** Throw (surfaced as an app error, like every other rewind/fork failure) when the conversation
 *  runs on a paired server — see `rewindForkUnavailable`. Touches nothing: no IPC, no stop. */
function refuseOnServer(convId: string, title: string): void {
  const server = convServerName(useConversationsStore.getState(), convId);
  if (!server) return;
  const reason = rewindForkUnavailable(server);
  useAppErrors.getState().pushError(title, reason);
  throw new Error(reason);
}

/**
 * Rewind a conversation IN PLACE to a chosen message ("resume from here") —
 * destructive: everything after the cut is dropped from Claude's on-disk transcript.
 *
 * `targetIsUser` selects the semantics (see `rewind_conversation` in the core):
 *  - a USER message → that prompt and everything after it are removed, and the prompt
 *    text is put back in the composer draft so it can be edited and re-sent;
 *  - a CLAUDE message → its whole response is kept and everything AFTER it is removed.
 *
 * Order matters: the target is VALIDATED first (read-only — killing a session for a rewind
 * that cannot resolve is not recoverable), then the live `claude` process is stopped (it
 * holds the full history in memory and would rewrite the transcript on its next turn,
 * undoing the cut), THEN the transcript is truncated, THEN the timeline is rebuilt. The
 * next message re-spawns `--resume` on the truncated transcript (VERIFIED: resume honours
 * the truncation). Returns the outcome, or `null` if the conversation has no session yet.
 */
export async function rewindConversation(
  convId: string,
  targetId: string,
  targetIsUser: boolean,
  targetText: string | null,
  occurrence: number | null,
  // Codex only: the Codex turn id to fork THROUGH (the new tip, inclusive); the thread
  // computes it from the boundary's turn ids. Ignored on Claude (which cuts by prompt text).
  codexLastTurnId: string | null = null,
): Promise<RewindOutcome | null> {
  // A conversation on a paired server: its transcript is THERE, and the cut below runs on this
  // Mac's disk. Refused FIRST — before the live session is stopped, which can't be undone — so a
  // rewind that was never going to work leaves the conversation exactly as it was. (The thread
  // doesn't offer it; this guards every other caller.)
  refuseOnServer(convId, "Couldn't rewind the conversation.");
  const conv = useConversationsStore.getState().conversations.find((c) => c.id === convId);
  if (!conv?.sessionId) return null;
  // The suggestion predicted a reply to the turn being cut away.
  clearPromptSuggestion(convId);
  if (conv.kind === "codex") {
    // Native Codex rewind: Codex has no in-place truncation, so FORK the thread THROUGH the
    // chosen turn (thread/fork{lastTurnId}, inclusive) and SWAP this conversation onto the
    // branch; the stale original thread is archived. ⚠️ Like the Claude rewind, this does NOT
    // revert on-disk file changes — history only. Stop any live session first so its in-memory
    // thread can't diverge from the swapped branch.
    await stopConversationSession(convId);
    const cwd = conv.liveCwd ?? conv.cwd;
    const res = await commands.codexFork(conv.sessionId, cwd, conv.model, codexLastTurnId);
    if (res.status !== "ok") {
      useAppErrors.getState().pushError("Couldn't rewind the Codex conversation.", res.error);
      throw new Error(res.error);
    }
    const staleThread = conv.sessionId;
    // Point the conversation at the rewound branch (its new resume key), then rebuild its
    // (now shorter) timeline from the branch's rollout.
    useConversationsStore.getState().noteSessionId(convId, res.data.threadId);
    await reloadConversationHistory(convId);
    // Best-effort: archive the abandoned original thread so it drops out of Codex's list.
    // A failure is surfaced (console) but never blocks the rewind (the branch is already live).
    void commands.codexArchive(staleThread, cwd).then((r) => {
      if (r.status !== "ok") console.warn("[codex-rewind] archive of stale thread failed:", r.error);
    });
    // A user rewind hands the removed prompt back to the composer to edit and re-send.
    if (targetIsUser && targetText) useComposerDrafts.getState().setDraft(convId, targetText);
    return { removed_prompt: targetIsUser ? targetText : null, removed_lines: 1 };
  }
  // 1. Check the target can actually be located — READ-ONLY, before anything destructive.
  //    The kill below can't be undone, and a target the locator can't find (a turn whose
  //    text no longer matches, a line the transcript never persisted) would otherwise take
  //    the live session down with it and still leave the message on screen.
  const check = await commands.checkRewindTarget(
    conv.sessionId,
    targetId,
    targetIsUser,
    targetText,
    occurrence,
  );
  if (check.status !== "ok") {
    useAppErrors.getState().pushError("Couldn't rewind the conversation.", check.error);
    throw new Error(check.error);
  }
  // 2. Kill the live process AND WAIT for it to be fully reaped (stopConversationSession →
  //    stop_session → shutdown_and_wait) so nothing re-writes the transcript from its
  //    in-memory state while / after we truncate.
  await stopConversationSession(convId);
  // 3. Truncate the on-disk transcript at the target. `targetText` + `occurrence` are the
  //    fallback locator for a LIVE turn (its synthetic front id isn't on disk — resolve_cut),
  //    occurrence disambiguating identical repeated prompts.
  const res = await commands.rewindConversation(conv.sessionId, targetId, targetIsUser, targetText, occurrence);
  if (res.status !== "ok") {
    useAppErrors.getState().pushError("Couldn't rewind the conversation.", res.error);
    throw new Error(res.error);
  }
  // 4. Rebuild the timeline from the (now shorter) transcript.
  await reloadConversationHistory(convId);
  // 5. A user rewind hands the removed prompt back to the composer so it can be edited
  //    and re-sent ("go back to this prompt, control returns to Claude").
  if (res.data.removed_prompt) {
    useComposerDrafts.getState().setDraft(convId, res.data.removed_prompt);
  }
  return res.data;
}

/**
 * Fork a NEW conversation branched at a message ("fork from here") — NON-destructive:
 * the original conversation is left untouched. The core copies the transcript up to the cut
 * into a fresh session file; we bring it into the app as a real conversation (which selects
 * it and loads its history), and seed its composer with the removed prompt for a user fork.
 * Returns the new conversation's stable id, or `null` if the source has no session yet.
 */
export async function forkConversation(
  convId: string,
  targetId: string,
  targetIsUser: boolean,
  targetText: string | null,
  occurrence: number | null,
  // Codex only: the Codex turn id to fork THROUGH (the branch tip, inclusive). Ignored on Claude.
  codexLastTurnId: string | null = null,
): Promise<string | null> {
  // Same as the rewind: the copy runs on this Mac's transcript — and the branch would then be
  // re-imported through `reactivateDiskConversation`, which files it under a LOCAL folder.
  refuseOnServer(convId, "Couldn't fork the conversation.");
  const conv = useConversationsStore.getState().conversations.find((c) => c.id === convId);
  if (!conv?.sessionId) return null;
  if (conv.kind === "codex") {
    // Native Codex fork: branch the thread THROUGH the chosen turn into a NEW thread, then
    // materialize it as a fresh Codex conversation (the source is left intact). Non-destructive.
    const cwd = conv.liveCwd ?? conv.cwd;
    const res = await commands.codexFork(conv.sessionId, cwd, conv.model, codexLastTurnId);
    if (res.status !== "ok") {
      useAppErrors.getState().pushError("Couldn't fork the Codex conversation.", res.error);
      throw new Error(res.error);
    }
    const newId = materializeCodexBranch(conv, res.data.threadId, res.data.model, `${conv.name} (fork)`);
    // A user fork seeds the new branch's composer with the removed prompt to edit and re-send.
    if (targetIsUser && targetText) useComposerDrafts.getState().setDraft(newId, targetText);
    return newId;
  }
  const res = await commands.forkConversation(conv.sessionId, targetId, targetIsUser, targetText, occurrence);
  if (res.status !== "ok") {
    useAppErrors.getState().pushError("Couldn't fork the conversation.", res.error);
    throw new Error(res.error);
  }
  const outcome: ForkOutcome = res.data;
  // Reuse the disk-conversation import path (creates the row, auto-selects it → its history
  // loads via ConductorConversation's effect). Name it after the source, marked as a branch.
  const branch: DiskConversation = {
    ...outcome.conversation,
    title: `${conv.name} (fork)`,
  };
  // Carry the source's controls over: that import path defaults them (it normally serves the
  // History panel, which has no source), and a branch that silently jumped to the default
  // model/effort would burn the plan on a model the user never picked for this work.
  const newId = reactivateDiskConversation(branch, inheritedControls(conv));
  if (outcome.removed_prompt) {
    useComposerDrafts.getState().setDraft(newId, outcome.removed_prompt);
  }
  return newId;
}

/**
 * Drop ALL data — persisted (the core's db) and in-memory — leaving an empty
 * slate (no default conversation). Wired to the Settings "drop all" button; also
 * handy during development since the SQL model is still in flux. Best-effort
 * stops every live `claude` session first so we don't orphan child processes.
 * Claude's on-disk transcripts are untouched.
 */
export async function wipeAllData(): Promise<void> {
  const state = useConversationsStore.getState();
  const { conversations } = state;
  // On each server, the conversations with no live session here are stopped there — before the
  // wipe drops the servers' rows and with them the way to reach them.
  const byServer = new Map<string, Conversation[]>();
  for (const c of detachedOnServer(conversations)) {
    const machineId = convMachineId(state, c.id);
    if (machineId) byServer.set(machineId, [...(byServer.get(machineId) ?? []), c]);
  }
  await Promise.all([
    ...conversations
      .filter((c): c is Conversation & { handle: string } => c.handle !== null)
      .map((c) => commands.stopSession(c.handle)),
    ...[...byServer].map(([machineId, convs]) =>
      stopOnServer(machineId, serverLabel(state.machines, machineId), convs),
    ),
  ]);
  // Kill every integrated terminal (PTY shells + xterm instances) before clearing.
  disposeAllTerminals();
  await commands.wipeAllData();
  historyLoaded.clear();
  historyLoading.clear();
  clearAllCachedWindows();
  clearAllRemoteStreams();
  clearAllPermissionPicks();
  clearAllTodoBarOpen();
  clearAllComposerDrafts();
  clearAllComposerAttachments();
  clearAllCodexControls();
  clearAllPolicy();
  clearAllWorkFold();
  clearAllPlanAnnotations();
  clearAllSidebarFold();
  clearAllManualOrder();
  autoTitlePending.clear();
  titleContext.clear();
  titleGenCount.clear();
  lastAppliedSeq.clear();
  removedConversations.length = 0; // nothing to "undo" back into a wiped slate
  removedPlanAnnotations.clear();
  clearMentionCache();
  useConversationsStore.setState({ machines: [], repos: [], conversations: [], activeId: null });
  useConversationStore.setState({ sessions: {} });
  useBackgroundTasksStore.getState().clear();
  useWorkflowLiveStore.getState().clear();
  useWorkflowJournalStore.getState().clear();
  useWorkflowProgressStore.getState().clear();
  useGitViewStore.getState().clearAll();
  useRemoteControlStore.getState().clearAll();
  useGoalStore.getState().clearAll();
  clearAllArtifactsCache();
  clearAllTelemetryCache();
  clearAllLinkedCache();
  useCodexPlanUsageStore.getState().clear();
  useLastMessageSummaryStore.getState().clearAll();
}

export const useConversations = () =>
  useConversationsStore(useShallow((s) => s.conversations));
export const useRepos = () => useConversationsStore(useShallow((s) => s.repos));
export const useMachines = () => useConversationsStore(useShallow((s) => s.machines));
export const useActiveConversationId = () => useConversationsStore((s) => s.activeId);

/**
 * Every conversation opened on a TOSSE task, most recently active FIRST.
 *
 * A task can carry several: a first pass, a second opinion, a retry after a rewind. The
 * ordering is what makes "open the one on this task" unambiguous when there are several —
 * the one being worked in is the one you meant.
 */
export function conversationsForTask(
  conversations: Conversation[],
  taskId: string | null | undefined,
): Conversation[] {
  if (!taskId) return [];
  return conversations
    .filter((c) => c.tosseTaskId === taskId)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

/** The most recently active conversation on a task, or null. */
export function conversationForTask(
  conversations: Conversation[],
  taskId: string | null | undefined,
): Conversation | null {
  return conversationsForTask(conversations, taskId)[0] ?? null;
}

/** Every conversation on `taskId`, live from the store (most recent first). */
export function useConversationsForTask(taskId: string | null | undefined): Conversation[] {
  return useConversationsStore(
    useShallow((s) => conversationsForTask(s.conversations, taskId)),
  );
}

/** The repo (working folder) a conversation belongs to. */
export function useConversationRepo(convId: string | null): Repo | null {
  return useConversationsStore((s) => {
    const conv = s.conversations.find((c) => c.id === convId);
    return conv ? (s.repos.find((r) => r.id === conv.repoId) ?? null) : null;
  });
}

export interface RepoGroup {
  repo: Repo;
  conversations: Conversation[];
}

/**
 * The grouping skeleton shared by the sidebar's recency order and the FlightDeck's
 * status-ordered lanes: bucket conversations under their repo, sort within each
 * repo (`sortConvs`), then order the groups (`sortRepos`). Pure + testable. The two
 * call sites differ ONLY in their comparators, so the grouping and empty-repo
 * handling never drift between them.
 */
export function groupByRepo(
  repos: Repo[],
  conversations: Conversation[],
  sortConvs: (a: Conversation, b: Conversation) => number,
  sortRepos: (a: RepoGroup, b: RepoGroup) => number,
): RepoGroup[] {
  const byRepo = new Map<string, Conversation[]>();
  for (const c of conversations) {
    const arr = byRepo.get(c.repoId) ?? [];
    arr.push(c);
    byRepo.set(c.repoId, arr);
  }
  for (const arr of byRepo.values()) arr.sort(sortConvs);
  return [...repos]
    .map((repo) => ({ repo, conversations: byRepo.get(repo.id) ?? [] }))
    .sort(sortRepos);
}

// NOTE: there is no separate recency-only `groupConversationsByRepo`. It became a second,
// unrendered spelling of the same order the day the sidebar and ⌘⌥↑/↓ both moved to
// `groupConversationsByRepoOrdered` — a function only its own test still called, where the
// recency comparator could be changed "safely green" against a code path nothing renders.
// Recency is that function with both `auto*` flags on.

/**
 * Group conversations by repo honouring the sidebar's MANUAL drag order per level. Each
 * level (conversations within a repo; the repos themselves) is either automatic
 * (recency, the historical behaviour) or manual, chosen independently via the two
 * `auto*` flags. In manual mode the order comes from `order`; items missing from it
 * (brand-new, or never dragged) sort to the top newest-first (see `manualComparator`).
 * Pure + testable — the sidebar hook and the ⌘⌥↑/↓ nav both call it.
 */
export function groupConversationsByRepoOrdered(
  repos: Repo[],
  conversations: Conversation[],
  order: OrderBlob,
  autoConvs: boolean,
  autoRepos: boolean,
): RepoGroup[] {
  const convIndex = autoConvs ? null : manualConvIndex(order.convOrder);
  const sortConvs = convIndex
    ? manualComparator<Conversation>(convIndex, (c) => c.id, (c) => c.createdAt)
    : (a: Conversation, b: Conversation) => b.lastActivityAt - a.lastActivityAt;
  // A repo's recency = the max activity across its conversations (order-independent, so
  // it's correct even when the conversations are in a manual, non-recency order); empty
  // repos fall back to when they were added.
  const repoRecency = (g: RepoGroup) =>
    g.conversations.length ? Math.max(...g.conversations.map((c) => c.lastActivityAt)) : g.repo.addedAt;
  const sortRepos = autoRepos
    ? (a: RepoGroup, b: RepoGroup) => repoRecency(b) - repoRecency(a)
    : manualComparator<RepoGroup>(manualIndex(order.repoOrder), (g) => g.repo.id, (g) => g.repo.addedAt);
  return groupByRepo(repos, conversations, sortConvs, sortRepos);
}

/** Reactive repo-grouped conversations, honouring the sidebar's manual drag order (or
 *  recency when the auto-order toggles are on). */
export function useConversationsByRepo(): RepoGroup[] {
  const repos = useRepos();
  const conversations = useConversations();
  const autoConvs = useDisplay((s) => s.autoOrderSidebarConvs);
  const autoRepos = useDisplay((s) => s.autoOrderSidebarRepos);
  const shared = useDisplay((s) => s.sharedManualOrder);
  const order = useOrderSlot(slotFor("sidebar", shared));
  return useMemo(
    () => groupConversationsByRepoOrdered(repos, conversations, order, autoConvs, autoRepos),
    [repos, conversations, order, autoConvs, autoRepos],
  );
}

// NOTE: the conversation status model now lives in `src/agent/status.ts`
// (`deriveAgentStatus` + `agentStatusToDot`), consumed via the `useAgentStatus`
// hook. It replaces the old flat `streamStatus(handle, state)` so the sidebar,
// the title-bar control, and the upcoming fleet view share one rich source of
// truth (running / idle / need-input / need-intervention / review / error / off).

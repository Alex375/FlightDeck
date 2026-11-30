// App-wide permission policy — today a single opt-in: may a conversation be put in
// "Bypass permissions" mode at all? Persisted to localStorage (same lightweight pattern
// as notifications.ts / caffeinate.ts) rather than the Rust core: it's a user policy,
// not domain data, so it doesn't belong in the SQLite metadata store.
//
// This store holds ONLY the policy. The mechanism is the `claude` spawn flag
// `--allow-dangerously-skip-permissions`, passed by `spawnSession` (see
// conversationsStore.ensureSession) and applied in the Rust transport.
import { create } from "zustand";

const STORAGE_KEY = "tosse:permissions";

export interface PermissionPrefs {
  /** Unlock "Bypass permissions" as a selectable mode in the composer's permission menu.
   *
   *  The mode itself has always existed in the CLI, but a RUNNING process can only switch
   *  to it when it was spawned with `--allow-dangerously-skip-permissions` — otherwise the
   *  CLI refuses the switch ("…was not launched with --dangerously-skip-permissions").
   *  And a process spawned straight in bypass RUNS it even without that flag (claude
   *  2.1.293), so the app never spawns one in bypass unless this is on: a saved Bypass is
   *  started as `default` instead (Rust `control::permission_mode_for_spawn`). So this
   *  flag is what makes the choice offerable, and the app passes it at spawn only while
   *  this is on.
   *
   *  ⚠️ Unlocking is not enabling: turning this on changes nothing until a conversation is
   *  explicitly switched to Bypass. Turning it OFF is immediate and total — every
   *  conversation still set to Bypass is demoted back to Default (see
   *  {@link demoteBypassConversations}), live sessions included.
   *
   *  OFF by default: an agent in bypass runs every tool without ever asking. */
  allowBypassPermissions: boolean;
  /** Spawn conversations with `permissions.denyInsteadOfPrompting`: a tool call that would
   *  wait for approval is refused at once and the turn carries on.
   *
   *  VERIFIED live (2.1.321, the app's own stream-json flags): the CLI then never sends
   *  `can_use_tool`, so no approval card appears anywhere, and `AskUserQuestion` is not offered
   *  to the model — its own schema adds plan mode's tools and MCP elicitations to that list.
   *  A spawn setting (`--settings`), so it reaches conversations started afterwards.
   *
   *  OFF by default: it takes the human out of every approval. */
  denyInsteadOfPrompting: boolean;
  /** Spawn conversations with the CLI's automatic backgrounding (`CLAUDE_AUTO_BACKGROUND_TASKS`,
   *  in the same `--settings` token): an MCP tool call still running after 2 minutes — or one
   *  the server runs as an MCP task — moves to the background and Claude keeps working; the
   *  result comes back when it ends. A sub-agent still running after ~2 minutes moves too (the
   *  CLI ties both to the one variable). A piloted session has it OFF otherwise (VERIFIED in
   *  the 2.1.332 binary), so a long MCP call blocks the turn. Lives here beside the other
   *  Claude Code → Behavior spawn prefs; read at spawn, so it reaches conversations started
   *  afterwards.
   *
   *  OFF by default: it changes when a turn ends. */
  autoBackgroundTasks: boolean;
  /** Start NEW local Claude conversations in Code Mode (CLI ≥ 2.1.323, experimental): the model
   *  writes JavaScript that makes several tool calls in one step. Read at a fresh spawn only —
   *  the mode is fixed by a session's first run (the CLI resumes a Code Mode session only in
   *  Code Mode, and ignores the switch for one that was not), and the core follows the
   *  transcript on a resume (`history::transcript_started_in_code_mode`).
   *
   *  OFF by default: experimental, and such a conversation has no Remote Control and no
   *  Artifact tool (the CLI runs Code Mode only as an Agent SDK host). */
  codeMode: boolean;
}

const DEFAULTS: PermissionPrefs = {
  allowBypassPermissions: false,
  denyInsteadOfPrompting: false,
  autoBackgroundTasks: false,
  codeMode: false,
};

function load(): PermissionPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    // Merge over defaults so a newly-added pref defaults sanely for existing users.
    return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<PermissionPrefs>) };
  } catch {
    return DEFAULTS;
  }
}

function save(prefs: PermissionPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* quota / disabled storage — best-effort, ignore */
  }
}

interface PermissionState extends PermissionPrefs {
  /** Patch one or more prefs and persist. */
  set: (patch: Partial<PermissionPrefs>) => void;
}

export const usePermissionPrefs = create<PermissionState>((set) => ({
  ...load(),
  set: (patch) =>
    set((s) => {
      const next: PermissionPrefs = {
        allowBypassPermissions: patch.allowBypassPermissions ?? s.allowBypassPermissions,
        denyInsteadOfPrompting: patch.denyInsteadOfPrompting ?? s.denyInsteadOfPrompting,
        autoBackgroundTasks: patch.autoBackgroundTasks ?? s.autoBackgroundTasks,
        codeMode: patch.codeMode ?? s.codeMode,
      };
      save(next);
      return next;
    }),
}));

/** Read the current opt-in outside React (spawn path). */
export function bypassPermissionsAllowed(): boolean {
  return usePermissionPrefs.getState().allowBypassPermissions;
}

/** Read "refuse instead of asking" outside React (spawn path). */
export function denyInsteadOfPromptingEnabled(): boolean {
  return usePermissionPrefs.getState().denyInsteadOfPrompting;
}

/** Read "move long tasks to the background" outside React (spawn path). */
export function autoBackgroundTasksEnabled(): boolean {
  return usePermissionPrefs.getState().autoBackgroundTasks;
}

/** Read "start new conversations in Code Mode" outside React (spawn path). */
export function codeModeForNewConversations(): boolean {
  return usePermissionPrefs.getState().codeMode;
}

/** Why "Bypass permissions" cannot be picked for a conversation right now — a short
 *  user-facing reason — or `null` when it can.
 *
 *  Two distinct blockers, and they must not be conflated: the app-wide opt-in is off, or
 *  it is on but THIS process was spawned before it was (the unlock is a spawn flag, so a
 *  running conversation can never gain it). Either way the pick must be refused rather
 *  than sent: the CLI would refuse the switch ("…was not launched with
 *  --dangerously-skip-permissions") and the menu would snap back. Pure — the composer
 *  renders the string, the tests assert it.
 *
 *  @param allowed       the app-wide opt-in (Settings → General → Permissions)
 *  @param live          is a process currently running for this conversation
 *  @param sessionAllows was THAT process spawned with the unlock flag */
export function bypassBlockedReason(
  allowed: boolean,
  live: boolean,
  sessionAllows: boolean,
): string | null {
  if (!allowed) return "Allow it in Settings → General → Permissions.";
  if (live && !sessionAllows) return "Restart this conversation to unlock it.";
  return null;
}

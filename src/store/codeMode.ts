// Whether a conversation runs in Code Mode — the CLI's experimental mode where Claude writes
// JavaScript that makes several tool calls in one step (see `transport::SpawnConfig::code_mode`
// on the Rust side). The mode is fixed by a session's FIRST run (only a resume without it, in a
// terminal say, ends it), so it is known:
//  - from the live session state (`code_mode`, set by the core at spawn) once a process runs;
//  - before the first spawn, from the switch the spawn will read (Settings → Claude Code →
//    Behavior), for a local Claude conversation that has no session yet.
// A conversation that already ran but has no live process is not guessed (its transcript
// decides at the next spawn): `false`, and anything the CLI then refuses surfaces as usual.

import { useConversationStore } from "./conversationStore";
import { useConversationsStore } from "./conversationsStore";
import { usePermissionPrefs } from "./permissions";

/** The one sentence the UI says about Code Mode wherever it shows it. */
export const CODE_MODE_NOTE =
  "Code Mode (experimental): Claude writes JavaScript that makes several tool calls in one step. " +
  "Claude can't publish artifacts in Code Mode.";

/** Pure core of {@link useCodeMode}. */
export function codeModeOf(input: {
  /** The live session state's `code_mode`, or `undefined` with no live state. */
  live: boolean | undefined;
  /** The conversation's backend, or `undefined` when unknown. */
  kind: "claude" | "codex" | undefined;
  /** Whether a Claude session already exists for it (its transcript then decides). */
  hasSession: boolean;
  /** Whether it lives on a server (whose daemon can't run Code Mode). */
  onServer: boolean;
  /** Settings → "Start new conversations in Code Mode". */
  newInCodeMode: boolean;
}): boolean {
  if (input.live !== undefined) return input.live;
  return input.kind === "claude" && !input.hasSession && !input.onServer && input.newInCodeMode;
}

/** Whether `convId` runs (or will start) in Code Mode. */
export function useCodeMode(convId: string, onServer: boolean): boolean {
  const live = useConversationStore((s) => s.sessions[convId]?.state?.code_mode);
  const kind = useConversationsStore((s) => s.conversations.find((c) => c.id === convId)?.kind);
  const hasSession = useConversationsStore(
    (s) => !!s.conversations.find((c) => c.id === convId)?.sessionId,
  );
  const newInCodeMode = usePermissionPrefs((s) => s.codeMode);
  return codeModeOf({ live, kind, hasSession, onServer, newInCodeMode });
}

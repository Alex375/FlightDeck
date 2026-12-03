// Settings → Claude Code → Behavior → "Auto-compact window": the pure part (choices, notes).
//
// Claude Code summarizes ("compacts") a conversation when its context nears a size it picks per
// model. Since claude 2.1.334 its "auto" size is near 400k on most 1M-context models — Anthropic
// tuned it down to save plan usage on long sessions (CHANGELOG 2.1.334; `/autocompact` and the
// `autoCompactWindow` setting keep the full window). This panel writes that setting for every
// model. The size is read when a session STARTS (verified on 2.1.335), so it reaches conversations
// started afterwards; each conversation's context ring shows where it really compacts.
import type { AutoCompactWindowSettings, ModelAutoCompactWindow } from "../../ipc/bindings";
import { fmtTokens } from "../../store/contextData";

/** The sizes offered besides "auto". 1M is the whole window of today's 1M-context models; the
 *  CLI caps any size to the model's own window. */
export const AUTO_COMPACT_PRESETS = [200_000, 400_000, 600_000, 1_000_000] as const;

/** A card id: "auto", or a size in tokens as a string. */
export type AutoCompactChoice = string;

export const AUTO_CHOICE = "auto";

export interface AutoCompactOption {
  id: AutoCompactChoice;
  label: string;
  desc: string;
  warning?: string;
  disabled?: boolean;
}

const PRESET_DESC: Record<number, string> = {
  200_000: "Compacts early. Lightest on your plan limits.",
  400_000: "Today's auto size on most 1M models, but fixed: it won't follow Anthropic's changes.",
  600_000: "Keeps more of a long session word for word before summarizing.",
  1_000_000: "The whole window of 1M-context models: compacts only near the limit.",
};

/** The card that should read as selected: the top-level size, else "auto". */
export function selectedChoice(s: AutoCompactWindowSettings | undefined): AutoCompactChoice {
  return s?.window != null ? String(s.window) : AUTO_CHOICE;
}

/** The size to write for a card: `null` = auto (the key is removed). */
export function choiceToWindow(id: AutoCompactChoice): number | null {
  if (id === AUTO_CHOICE) return null;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The cards: auto + the presets, plus the file's own size when it is none of them (written by
 *  hand) so the selection never silently falls on a card that isn't what the file says. All of
 *  them are disabled while the environment variable outranks the file. */
export function autoCompactOptions(s: AutoCompactWindowSettings | undefined): AutoCompactOption[] {
  const locked = s?.env_override != null;
  const opts: AutoCompactOption[] = [
    {
      id: AUTO_CHOICE,
      label: "Auto",
      desc: "Claude Code's size for each model, tuned by Anthropic for usage and speed. Near 400k on most 1M models since Claude Code 2.1.334.",
    },
    ...AUTO_COMPACT_PRESETS.map((n) => ({
      id: String(n),
      label: fmtTokens(n),
      desc: PRESET_DESC[n],
      warning:
        n === 1_000_000
          ? "Every message re-sends the whole conversation, so long sessions use your plan limits much faster."
          : undefined,
    })),
  ];
  const custom = s?.window;
  if (custom != null && !AUTO_COMPACT_PRESETS.some((n) => n === custom)) {
    opts.push({ id: String(custom), label: fmtTokens(custom), desc: "Set outside Flight Deck." });
  }
  return locked ? opts.map((o) => ({ ...o, disabled: true })) : opts;
}

/** Why the cards are disabled, or null. */
export function envOverrideNote(s: AutoCompactWindowSettings | undefined): string | null {
  const env = s?.env_override;
  if (!env) return null;
  const where =
    env.source === "settings"
      ? "in the env block of ~/.claude/settings.json"
      : "in this app's environment";
  return `CLAUDE_CODE_AUTO_COMPACT_WINDOW is set to ${env.value} ${where}, and it takes precedence over any choice here. Remove it to choose here.`;
}

/** A top-level value Claude Code ignores, said out loud, or null. */
export function ignoredValueNote(s: AutoCompactWindowSettings | undefined): string | null {
  if (!s?.ignored_value) return null;
  return `~/.claude/settings.json sets autoCompactWindow to ${s.ignored_value}, which Claude Code ignores: it needs a whole number of tokens, at least 100,000. Choosing here replaces it.`;
}

/** The per-model sizes `/autocompact` saved (they beat the choice above for their model), or
 *  null. `label` turns a model id into its display name. */
export function perModelNote(
  perModel: ModelAutoCompactWindow[] | undefined,
  label: (model: string) => string,
): string | null {
  if (!perModel || perModel.length === 0) return null;
  const list = perModel
    .map((m) => `${label(m.model)} → ${m.window == null ? "auto" : fmtTokens(m.window)}`)
    .join(", ");
  return `Set per model with /autocompact: ${list}. Each wins over the choice above for its model; choosing here clears them.`;
}

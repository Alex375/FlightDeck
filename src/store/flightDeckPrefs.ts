// The Flight Deck's own settings (Settings → Flight Deck). UI prefs, persisted to
// localStorage like `display.ts` — not domain data, so not SQLite.
//
// The opening prompt lives here too: it is a setting the user reads and edits, and an agent
// can change it through the `set_task_opening_prompt` tool (which runs in this front,
// see `agent/appControl.ts`).

import { create } from "zustand";
import type { DeckScope } from "../features/flightdeck/tasks/deckModel";

const STORAGE_KEY = "tosse:flightdeck";

/** The horizons the "Coming up" list can look ahead, in days. */
export const HORIZON_CHOICES = [1, 3, 7, 14, 30] as const;

export interface FlightDeckPrefs {
  /** The deck tracks TOSSE tasks (the in-progress ones, each with its conversation, and the
   *  ones coming up). Off — or with no TOSSE connection — it shows the conversation cards
   *  it always did. */
  tasksMode: boolean;
  /** A task that lands « En cours » gets its conversation opened automatically, with the
   *  opening prompt. Off, its card offers an « Open conversation » button instead. */
  autoOpen: boolean;
  /** A conversation whose task LEAVES « En cours » (done, postponed, blocked, deleted) is
   *  closed automatically — once its turn has finished. The transcript stays on disk and the
   *  conversation can be reopened from the history. */
  autoClose: boolean;
  /** How far ahead "Coming up" looks, in days. */
  horizonDays: number;
  /** Whose tasks the deck shows: the ones assigned to you (and to nobody), or everyone's. */
  scope: DeckScope;
  /** The opening prompt; null = the built-in default (`DEFAULT_OPENING_PROMPT`). */
  openingPrompt: string | null;
}

export const FLIGHT_DECK_DEFAULTS: FlightDeckPrefs = {
  tasksMode: true,
  autoOpen: true,
  autoClose: true,
  horizonDays: 7,
  scope: "mine",
  openingPrompt: null,
};

/** The longest opening prompt accepted — generous, but a bound: it is sent as a message. */
export const OPENING_PROMPT_MAX = 20_000;

/** Coerce a stored blob into valid prefs — anything malformed falls back to its default. */
export function sanitizeFlightDeckPrefs(raw: unknown): FlightDeckPrefs {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const bool = (k: keyof FlightDeckPrefs) =>
    typeof o[k] === "boolean" ? (o[k] as boolean) : (FLIGHT_DECK_DEFAULTS[k] as boolean);
  const horizon = Number(o.horizonDays);
  const prompt = typeof o.openingPrompt === "string" && o.openingPrompt.trim() ? o.openingPrompt : null;
  return {
    tasksMode: bool("tasksMode"),
    autoOpen: bool("autoOpen"),
    autoClose: bool("autoClose"),
    horizonDays:
      Number.isFinite(horizon) && horizon >= 1 && horizon <= 365 ? Math.round(horizon) : FLIGHT_DECK_DEFAULTS.horizonDays,
    scope: o.scope === "all" ? "all" : "mine",
    openingPrompt: prompt ? prompt.slice(0, OPENING_PROMPT_MAX) : null,
  };
}

function load(): FlightDeckPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return sanitizeFlightDeckPrefs(raw ? JSON.parse(raw) : {});
  } catch {
    return { ...FLIGHT_DECK_DEFAULTS };
  }
}

interface FlightDeckPrefsState extends FlightDeckPrefs {
  set: (patch: Partial<FlightDeckPrefs>) => void;
}

export const useFlightDeckPrefs = create<FlightDeckPrefsState>((set, get) => ({
  ...load(),
  set: (patch) => {
    const { set: _omit, ...current } = get();
    const next = sanitizeFlightDeckPrefs({ ...current, ...patch });
    set(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage full or unavailable: the setting still applies for this session.
    }
  },
}));

/** Snapshot outside React. */
export function flightDeckPrefs(): FlightDeckPrefs {
  const { set: _omit, ...prefs } = useFlightDeckPrefs.getState();
  return prefs;
}

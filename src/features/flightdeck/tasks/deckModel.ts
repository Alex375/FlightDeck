// The Flight Deck's task model — pure, so every rule of "which task is on the deck, and
// when" is tested without a CRM.
//
// The deck tracks TOSSE TASKS, not conversations: a task « En cours » is something to work
// on NOW and gets its own conversation; a task « À faire » whose start date is near is
// "coming up". A task leaves the deck in four ways only — postponed (back to « À faire »
// with a start date-time), blocked by another task, deleted (archived), or done.
//
// ⚠️ The CRM's `dueDate` is no longer a deadline: it is the moment work STARTS (« à traiter
// à partir du »), and the CRM moves the task to « En cours » on its own once it has passed.
// A legacy value is date-only (stored at 00:00 UTC) and is shown without an hour.

import type { TosseBriefing, TosseClientRef, TosseTask } from "../../../ipc/client";
import { priorityRank } from "../../tosse/tosseModel";

/** The status of a task being worked on now. */
export const IN_PROGRESS = "En cours";
/** Where a task goes back to when it is postponed or blocked. */
export const TO_DO = "À faire";
/** A finished task. */
export const DONE = "Fait";
/** A deleted task — the CRM archives rather than destroys. */
export const ARCHIVED = "Archivé";

/**
 * Whether a status means "being worked on now".
 *
 * « Review » is read as « En cours »: the CRM dropped that status (a task is in progress or
 * done, no limbo in between) and migrates its rows, but a CRM not yet updated — or an old
 * plugin — can still send it, and such a task is very much still open.
 */
export function isInProgress(status: string | null | undefined): boolean {
  return status === IN_PROGRESS || status === "Review";
}

/** A task with the project it belongs to, as the deck renders it. */
export interface DeckTask {
  task: TosseTask;
  projectId: string | null;
  projectName: string | null;
  client: TosseClientRef | null;
}

/**
 * Every task the briefing carries, flattened. Paused projects carry none (the briefing
 * reports them by name only), and tasks of no project come from the general band.
 */
export function deckTasks(briefing: TosseBriefing | undefined): DeckTask[] {
  if (!briefing) return [];
  return [
    ...briefing.projects.flatMap((p) =>
      p.tasks.map((task) => ({ task, projectId: p.id, projectName: p.name, client: p.client })),
    ),
    ...briefing.generalTasks.map((task) => ({ task, projectId: null, projectName: null, client: null })),
  ];
}

/** Whose tasks the deck shows. */
export type DeckScope = "mine" | "all";

/** « MCP de Alexandre » is how the CRM labels a change made through the MCP server. */
function personOf(label: string): string {
  return label.replace(/^MCP de /i, "").trim().toLocaleLowerCase();
}

/** The CRM's label for a task assigned to nobody (`UNASSIGNED_LABEL`). */
const UNASSIGNED = "Non assigné";

/**
 * Whether a name designates the signed-in person. The full name first; then the first name,
 * because the CRM's legacy labels (« Armand », « MCP de Armand ») carry only that while the
 * identity is the user's full name.
 */
function samePerson(name: string, me: string): boolean {
  const a = personOf(name);
  const b = personOf(me);
  if (a === b) return true;
  const first = (s: string) => s.split(/\s+/)[0] ?? s;
  return first(a) === first(b);
}

/**
 * Whether a task belongs on THIS person's deck.
 *
 * Kept: a task assigned to them (by name, or through the legacy « Les deux » label), and a
 * task assigned to nobody — an unowned task that is in progress is exactly what must not
 * fall between two decks. With no known identity (the CRM's identity probe failed) nothing
 * is hidden: an empty deck would read as "nothing to do".
 */
export function isMine(task: TosseTask, me: string | null | undefined, scope: DeckScope): boolean {
  if (scope === "all" || !me?.trim()) return true;
  const names = task.assignees ?? [];
  if (names.length > 0) return names.some((n) => samePerson(n, me));
  const label = task.assignedTo?.trim();
  if (!label || label === UNASSIGNED) return true;
  if (label === "Les deux") return true;
  return samePerson(label, me);
}

/** The epoch-ms a start date names, or null when there is none (or it does not parse). */
export function startInstant(dueDate: string | null | undefined): number | null {
  if (!dueDate) return null;
  const t = Date.parse(dueDate);
  return Number.isNaN(t) ? null : t;
}

/**
 * Whether a start date carries no hour — a legacy date-only value, which the CRM stores at
 * 00:00 UTC (a bare `YYYY-MM-DD` counts too).
 */
export function isDateOnly(dueDate: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(dueDate) || /T00:00(:00(\.0+)?)?(Z|[+-]00:?00)$/.test(dueDate);
}

/** Tasks in progress, on this person's deck: most urgent first, then the oldest start. */
export function inProgressTasks(all: DeckTask[], me: string | null | undefined, scope: DeckScope): DeckTask[] {
  return all
    .filter((d) => isInProgress(d.task.status) && isMine(d.task, me, scope))
    .sort(
      (a, b) =>
        priorityRank(a.task.priority) - priorityRank(b.task.priority) ||
        (startInstant(a.task.dueDate) ?? Infinity) - (startInstant(b.task.dueDate) ?? Infinity) ||
        a.task.title.localeCompare(b.task.title),
    );
}

/** A task coming up: « À faire », with a start date inside the horizon. */
export interface ComingUp extends DeckTask {
  startsAt: number;
  /** Its start has already passed — it should be in progress, and is not (a blocker holds it,
   *  or the CRM has not moved it yet). */
  due: boolean;
}

/**
 * The tasks whose start is near (within `horizonDays`), soonest first — the ones that will
 * land on the deck next. A start already passed stays listed (flagged `due`) rather than
 * vanishing: such a task is waiting on something, and the deck says so.
 */
export function comingUpTasks(
  all: DeckTask[],
  me: string | null | undefined,
  scope: DeckScope,
  now: number,
  horizonDays: number,
): ComingUp[] {
  const until = now + horizonDays * DAY_MS;
  const out: ComingUp[] = [];
  for (const d of all) {
    if (d.task.status !== TO_DO || !isMine(d.task, me, scope)) continue;
    const at = startInstant(d.task.dueDate);
    if (at == null || at > until) continue;
    out.push({ ...d, startsAt: at, due: at <= now });
  }
  return out.sort((a, b) => a.startsAt - b.startsAt || a.task.title.localeCompare(b.task.title));
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A start date as a person reads it, in local time: « Today 14:00 », « Tomorrow 09:00 »,
 * « Mon 22 Dec 09:00 » — the hour dropped for a legacy date-only value, the year added when
 * it is not this year's.
 */
export function formatStart(dueDate: string, now: number): string {
  const at = startInstant(dueDate);
  if (at == null) return dueDate;
  const dateOnly = isDateOnly(dueDate);
  // A date-only value names a CALENDAR day, stored at UTC midnight: read it in UTC, or it
  // shows the day before anywhere west of Greenwich.
  const u = new Date(at);
  const d = dateOnly ? new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate()) : u;
  const today = new Date(now);
  const tomorrow = new Date(now + DAY_MS);
  const yesterday = new Date(now - DAY_MS);
  const time = dateOnly ? "" : ` ${hhmm(d)}`;
  if (sameDay(d, today)) return `Today${time}`;
  if (sameDay(d, tomorrow)) return `Tomorrow${time}`;
  if (sameDay(d, yesterday)) return `Yesterday${time}`;
  const year = d.getFullYear() !== today.getFullYear() ? ` ${d.getFullYear()}` : "";
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year}${time}`;
}

/** « in 3 h », « in 25 min », « 2 d ago »… — the distance to a start, for the coming-up list. */
export function relativeStart(at: number, now: number): string {
  const delta = at - now;
  const abs = Math.abs(delta);
  const span =
    abs < HOUR_MS
      ? `${Math.max(1, Math.round(abs / MINUTE_MS))} min`
      : abs < DAY_MS
        ? `${Math.round(abs / HOUR_MS)} h`
        : `${Math.round(abs / DAY_MS)} d`;
  return delta >= 0 ? `in ${span}` : `${span} ago`;
}

// ── Postponing ───────────────────────────────────────────────────────────────────────

/** The hour a postponed task restarts at, when a preset names a day but not an hour. */
export const MORNING_HOUR = 9;

/** A one-click postpone choice. */
export interface PostponePreset {
  id: string;
  label: string;
  at: Date;
}

/**
 * The postpone shortcuts, from `now`: in an hour (rounded to the next quarter), tomorrow
 * morning, next Monday morning, in a week. A custom date-time is offered beside them.
 */
export function postponePresets(now: number): PostponePreset[] {
  const inAnHour = new Date(Math.ceil((now + HOUR_MS) / (15 * MINUTE_MS)) * 15 * MINUTE_MS);
  const morning = (days: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(MORNING_HOUR, 0, 0, 0);
    return d;
  };
  const today = new Date(now).getDay();
  // Next Monday, never today: on a Monday it means the one a week away.
  const toMonday = ((8 - today) % 7) || 7;
  return [
    { id: "hour", label: "In 1 hour", at: inAnHour },
    { id: "tomorrow", label: "Tomorrow 9:00", at: morning(1) },
    { id: "monday", label: "Monday 9:00", at: morning(toMonday) },
    { id: "week", label: "In 1 week", at: morning(7) },
  ];
}

/**
 * A local date-time as ISO 8601 WITH its offset (`2026-12-20T09:00:00+01:00`) — what the
 * CRM is sent. Never `toISOString()` alone: the offset is the only thing that tells the
 * server which 09:00 was meant.
 */
export function toIsoWithOffset(d: Date): string {
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:00` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}

/** The value of an `<input type="datetime-local">` for a date (local, minute precision). */
export function toLocalInputValue(d: Date): string {
  return toIsoWithOffset(d).slice(0, 16);
}

/** Parse an `<input type="datetime-local">` value as LOCAL time, or null when incomplete. */
export function fromLocalInputValue(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0, 0);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ── Blocker search ───────────────────────────────────────────────────────────────────

/** Fold a string for matching: case- and accent-insensitive. */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase();
}

/** A task the blocker picker can offer. */
export interface BlockerCandidate {
  id: string;
  title: string;
  status: string;
  projectName: string | null;
}

/**
 * The candidates matching `query`, best first: every word must appear in the title or the
 * project name; a title that STARTS with the query ranks first, then same-project tasks,
 * then the rest by title. The task being blocked, and finished ones, are never offered.
 */
export function searchBlockers(
  candidates: BlockerCandidate[],
  query: string,
  excludeId: string,
  sameProject: string | null,
  limit = 12,
): BlockerCandidate[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const q = fold(query.trim());
  const scored: { c: BlockerCandidate; score: number }[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (c.id === excludeId || seen.has(c.id) || c.status === DONE || c.status === ARCHIVED) continue;
    seen.add(c.id);
    const hay = fold(`${c.title} ${c.projectName ?? ""}`);
    if (!words.every((w) => hay.includes(w))) continue;
    let score = 0;
    if (q && fold(c.title).startsWith(q)) score -= 2;
    if (sameProject && c.projectName === sameProject) score -= 1;
    scored.push({ c, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.c.title.localeCompare(b.c.title))
    .slice(0, limit)
    .map((x) => x.c);
}

// The prompt a task's conversation opens with, when the task lands on the Flight Deck.
//
// Its job is a BRIEFING, not the work: a task can resurface months after it was written —
// or have been filed by Claude and never seen by the person now reading it — so the first
// answer explains what the task is, says what changed since (only if something did), and
// splits the plan between what only the human can do and what Claude will do alone.
//
// The text is the user's to change (Settings → Flight Deck, or an agent through the
// `set_task_opening_prompt` tool); this module holds the default and the rendering.

import type { DeckTask } from "./deckModel";
import { formatStart } from "./deckModel";

/** The default opening prompt. `{{task}}` is replaced by the task's facts. */
export const DEFAULT_OPENING_PROMPT = `Flight Deck opened this conversation because the TOSSE task below has just moved to « En cours ». Your first job is to brief me so I can decide in a few seconds — not to start the work.

{{task}}

First read the task in TOSSE (its context, notes, subtasks and blockers, and the contexts of its project), then check what actually happened since it was created: the repository's recent history, related tasks, the current state of the code. Then answer with these sections and nothing else:

**Goal** — what this task is about and why it matters, explained to someone who has never seen it (it may have been written weeks ago, or by Claude). Plain words, nothing left unexplained, as few words as possible: two to four sentences.

**What changed since** — ONLY if something relevant happened after the task was created (for example: "on 3 Dec, Alexandre committed a fix for part of it — what remains is deciding X"). Verified facts, with who and when. If nothing changed, or you are not sure, leave the whole section out: never invent, never pad.

**Plan**
- *You*: only the steps that truly cannot be delegated (a decision only I can take, an access to grant, a call, a payment…). Do not invent any. If there are none, write "Nothing — just approve."
- *Claude*: everything else, by default — the concrete steps you will carry out on your own once I approve.

Keep the whole answer short. Do not start the work, change no file and do not change the task's status before I approve. Write in the language the task is written in.`;

/** The placeholders the prompt can use. */
export const OPENING_PROMPT_PLACEHOLDERS = ["{{task}}", "{{task_id}}", "{{task_title}}", "{{project}}"] as const;

/** The task's identity as a block of facts — what `{{task}}` becomes. */
export function openingTaskFacts(d: DeckTask, now: number): string {
  const t = d.task;
  const lines = [`Task: ${t.title}`, `TOSSE id: ${t.id}`];
  if (d.projectName) lines.push(`Project: ${d.projectName}${d.client ? ` (client: ${d.client.name})` : ""}`);
  if (t.priority) lines.push(`Priority: ${t.priority}`);
  if (t.kind) lines.push(`Type: ${t.kind}`);
  const who = t.assignees?.length ? t.assignees.join(", ") : t.assignedTo;
  if (who) lines.push(`Assigned to: ${who}`);
  if (t.dueDate) lines.push(`Scheduled to start: ${formatStart(t.dueDate, now)}`);
  if (t.notes?.trim()) lines.push(`Notes: ${t.notes.trim()}`);
  return lines.join("\n");
}

/**
 * The message actually sent: the template (the default when `template` is empty) with its
 * placeholders filled in.
 *
 * A template that names the task NOWHERE (no `{{task}}` nor `{{task_id}}` — an edit may have
 * dropped them) still gets the facts, appended: a conversation that does not know which
 * task it is about cannot brief anyone.
 */
export function renderOpeningPrompt(template: string | null | undefined, d: DeckTask, now: number): string {
  const body = template?.trim() ? template : DEFAULT_OPENING_PROMPT;
  const facts = openingTaskFacts(d, now);
  const named = body.includes("{{task}}") || body.includes("{{task_id}}");
  const values: Record<string, string> = {
    "{{task}}": facts,
    "{{task_id}}": d.task.id,
    "{{task_title}}": d.task.title,
    "{{project}}": d.projectName ?? "no project",
  };
  // One pass, so a value that happens to contain a placeholder is never expanded again.
  const filled = body.replace(/\{\{(task|task_id|task_title|project)\}\}/g, (m) => values[m] ?? m);
  return named ? filled : `${filled.trimEnd()}\n\n${facts}`;
}

// Settings → Flight Deck: what the deck tracks, what it does on its own, and the prompt a
// task's conversation opens with.
//
// The opening prompt is shown in full and editable here because it is what Claude is told
// first in every task conversation — the user must be able to read it, not just trust it.
// An agent can change it too (`set_task_opening_prompt`); both write the same pref.
import { useEffect, useState } from "react";
import {
  FLIGHT_DECK_DEFAULTS,
  HORIZON_CHOICES,
  OPENING_PROMPT_MAX,
  useFlightDeckPrefs,
} from "../../store/flightDeckPrefs";
import { useDisplay } from "../../store/display";
import { useTosseConnection } from "../../ipc/useTosse";
import { useSettingsUi } from "../../store/settingsUi";
import {
  DEFAULT_OPENING_PROMPT,
  OPENING_PROMPT_PLACEHOLDERS,
} from "../flightdeck/tasks/openingPrompt";
import { PageHead, SettingsGroup, ToggleRow } from "./SettingsKit";
import s from "./FlightDeckSection.module.css";

const PLACEHOLDER_HINTS: Record<(typeof OPENING_PROMPT_PLACEHOLDERS)[number], string> = {
  "{{task}}": "the task's facts — title, TOSSE id, project, priority, assignees, start, notes",
  "{{task_id}}": "the TOSSE id alone",
  "{{task_title}}": "the title alone",
  "{{project}}": "the project's name",
};

export function FlightDeckSection() {
  const prefs = useFlightDeckPrefs();
  const tosseTasksView = useDisplay((d) => d.tosseTasksView);
  const connection = useTosseConnection().data;
  const openSettings = useSettingsUi((u) => u.openSettings);

  // Why the task deck isn't showing, said where the switch is.
  const blocked = !connection?.connected
    ? "Needs a TOSSE connection (Settings → TOSSE). Until then the deck shows your conversations."
    : !tosseTasksView
      ? "The TOSSE tasks view is turned off (Settings → TOSSE), so the deck shows your conversations."
      : null;

  return (
    <div>
      <PageHead
        title="Flight Deck"
        subtitle="The deck follows your TOSSE tasks: each task in progress gets its own conversation, and the tasks about to start are listed below them."
      />

      <SettingsGroup title="Tasks" icon="grid">
        <ToggleRow
          title="Track TOSSE tasks on the Flight Deck"
          hint={
            <>
              The deck shows the tasks « En cours », each with its conversation, and the tasks
              starting soon. Off, it shows one card per conversation, as before.
              {blocked ? (
                <>
                  {" "}
                  <button type="button" className={s.link} onClick={() => openSettings("tosse")}>
                    {blocked}
                  </button>
                </>
              ) : null}
            </>
          }
          checked={prefs.tasksMode}
          onChange={(v) => prefs.set({ tasksMode: v })}
        />
        <ToggleRow
          title="Open a conversation when a task starts"
          hint="When one of your tasks moves to « En cours » — by hand, by Claude, or because its start date arrived — its conversation opens on the deck with the opening prompt below. Only for tasks whose folder is known; the others get an « Open conversation » button."
          checked={prefs.autoOpen}
          disabled={!prefs.tasksMode}
          onChange={(v) => prefs.set({ autoOpen: v })}
        />
        <ToggleRow
          title="Close the conversation when its task leaves « En cours »"
          hint="Done, postponed, blocked or deleted: the conversation closes once its turn has finished. ⌘Z brings it back, and the transcript stays in the history."
          checked={prefs.autoClose}
          disabled={!prefs.tasksMode}
          onChange={(v) => prefs.set({ autoClose: v })}
        />
        <ToggleRow
          title="Whose tasks"
          hint="Yours includes the tasks assigned to nobody and the ones assigned to both of you."
          control={
            <select
              className={s.select}
              value={prefs.scope}
              disabled={!prefs.tasksMode}
              onChange={(e) => prefs.set({ scope: e.target.value === "all" ? "all" : "mine" })}
            >
              <option value="mine">My tasks</option>
              <option value="all">Everyone's</option>
            </select>
          }
        />
        <ToggleRow
          title="Coming up: how far ahead"
          hint="Tasks still « À faire » whose start date falls within this window are listed under the in-progress ones."
          control={
            <select
              className={s.select}
              value={prefs.horizonDays}
              disabled={!prefs.tasksMode}
              onChange={(e) => prefs.set({ horizonDays: Number(e.target.value) })}
            >
              {HORIZON_CHOICES.map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? "1 day" : `${d} days`}
                </option>
              ))}
            </select>
          }
        />
      </SettingsGroup>

      <OpeningPromptEditor />
    </div>
  );
}

/** The opening prompt, editable. A local draft is saved explicitly: a half-typed prompt must
 *  never be what a task that starts meanwhile gets sent. */
function OpeningPromptEditor() {
  const stored = useFlightDeckPrefs((p) => p.openingPrompt);
  const set = useFlightDeckPrefs((p) => p.set);
  const current = stored ?? DEFAULT_OPENING_PROMPT;
  const [draft, setDraft] = useState(current);
  const [dirty, setDirty] = useState(false);

  // An agent (or another window) changed it while the draft is clean: follow.
  useEffect(() => {
    if (!dirty) setDraft(current);
  }, [current, dirty]);

  const isDefault = stored === null;
  const tooLong = draft.length > OPENING_PROMPT_MAX;
  const empty = !draft.trim();

  const save = () => {
    if (tooLong) return;
    const v = draft.trim() === DEFAULT_OPENING_PROMPT.trim() || empty ? null : draft;
    set({ openingPrompt: v });
    setDirty(false);
  };

  return (
    <SettingsGroup title="Opening prompt" icon="chat">
      <div className={s.prompt}>
        <div className={s.promptHint}>
          The first message of every task conversation the deck opens. It asks Claude to brief
          you — the task's goal in plain words, what changed since it was written (only if
          something did), and who does what — before any work starts. Agents can change it
          too, through the Flight Deck tools.
        </div>
        <textarea
          className={s.textarea}
          value={draft}
          rows={16}
          spellCheck={false}
          onChange={(e) => {
            setDraft(e.target.value);
            setDirty(true);
          }}
          aria-label="Opening prompt"
        />
        <div className={s.placeholders}>
          {OPENING_PROMPT_PLACEHOLDERS.map((p) => (
            <div key={p}>
              <code>{p}</code> — {PLACEHOLDER_HINTS[p]}
            </div>
          ))}
          <div className={s.muted}>
            Without <code>{"{{task}}"}</code> or <code>{"{{task_id}}"}</code>, the task's facts are
            added at the end.
          </div>
        </div>
        {tooLong ? (
          <div className={s.error}>
            Too long: {draft.length.toLocaleString()} characters, the limit is{" "}
            {OPENING_PROMPT_MAX.toLocaleString()}.
          </div>
        ) : null}
        <div className={s.buttons}>
          <span className={s.state}>
            {dirty ? "Unsaved changes" : isDefault ? "Built-in prompt" : "Your prompt"}
          </span>
          {dirty ? (
            <button
              type="button"
              className={s.btn}
              onClick={() => {
                setDraft(current);
                setDirty(false);
              }}
            >
              Discard
            </button>
          ) : null}
          {!isDefault || dirty ? (
            <button
              type="button"
              className={s.btn}
              onClick={() => {
                set({ openingPrompt: FLIGHT_DECK_DEFAULTS.openingPrompt });
                setDraft(DEFAULT_OPENING_PROMPT);
                setDirty(false);
              }}
            >
              Restore the built-in prompt
            </button>
          ) : null}
          <button
            type="button"
            className={s.primary}
            disabled={!dirty || tooLong}
            onClick={save}
          >
            Save
          </button>
        </div>
      </div>
    </SettingsGroup>
  );
}

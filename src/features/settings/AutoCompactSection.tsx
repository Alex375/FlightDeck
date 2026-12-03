// Settings → Claude Code → Behavior → "Auto-compact window". Writes `autoCompactWindow` in
// `~/.claude/settings.json` through the `set_auto_compact_window` IPC; the choices and notes
// live in the pure `autoCompactWindow.ts`.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { commands } from "../../ipc/client";
import type { AutoCompactWindowSettings } from "../../ipc/bindings";
import { modelLabel } from "../conversation/models";
import { MACHINE } from "../../ui/platform";
import {
  autoCompactOptions,
  choiceToWindow,
  envOverrideNote,
  ignoredValueNote,
  perModelNote,
  selectedChoice,
} from "./autoCompactWindow";
import { OptionCardRail, SettingsGroup } from "./SettingsKit";
import styles from "./SettingsPanel.module.css";

const KEY = ["autoCompactWindow"] as const;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function AutoCompactPrefs() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: KEY,
    queryFn: async () => {
      const res = await commands.getAutoCompactWindow();
      if (res.status === "error") throw new Error(res.error);
      return res.data;
    },
  });
  // Optimistic, with rollback: the write CAN fail (a hand-broken settings.json, a read-only
  // home) and a card that stayed selected would then lie. `onSettled` re-reads the file, so the
  // panel ends on what actually landed.
  const save = useMutation({
    mutationFn: async (window: number | null) => {
      const res = await commands.setAutoCompactWindow(window);
      if (res.status === "error") throw new Error(res.error);
    },
    onMutate: async (window) => {
      await qc.cancelQueries({ queryKey: KEY });
      const prev = qc.getQueryData<AutoCompactWindowSettings>(KEY);
      if (prev) qc.setQueryData<AutoCompactWindowSettings>(KEY, { ...prev, window, ignored_value: null, per_model: [] });
      return { prev };
    },
    onError: (_e, _w, ctx) => {
      if (ctx?.prev) qc.setQueryData(KEY, ctx.prev);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: KEY }),
  });

  const data = query.data;
  const selected = selectedChoice(data);
  const notes = [envOverrideNote(data), ignoredValueNote(data), perModelNote(data?.per_model, modelLabel)].filter(
    (n): n is string => n !== null,
  );
  const problem = query.error
    ? `Couldn't read the auto-compact window: ${errText(query.error)}`
    : save.isError
      ? `Couldn't save the auto-compact window: ${errText(save.error)}`
      : null;

  return (
    <SettingsGroup title="Auto-compact window" icon="gauge">
      {notes.map((n) => (
        <div key={n} className={styles.thint} style={{ marginBottom: 8 }}>
          {n}
        </div>
      ))}
      <OptionCardRail
        className={styles.behaviorRail}
        options={autoCompactOptions(data)}
        selected={selected}
        onSelect={(id) => {
          if (id !== selected || data?.per_model.length || data?.ignored_value) save.mutate(choiceToWindow(id));
        }}
        ariaLabel="Auto-compact window"
      />
      <div className={styles.note} style={{ marginTop: 10 }}>
        Claude Code summarizes the conversation shortly before its context reaches this size
        (never past the model's own window). Applies to conversations started afterwards on this{" "}
        {MACHINE}: a running one keeps its size until you restart it from its stream menu (or type{" "}
        <code>/autocompact</code> in it, which saves a size for that model only). Each
        conversation's context ring shows where it will compact.
      </div>
      {problem ? (
        <div className={styles.thint} style={{ marginTop: 8, color: "var(--wf-err, #d66)" }}>
          {problem}
        </div>
      ) : null}
    </SettingsGroup>
  );
}

import type { BackendKind } from "../../store/conversationsStore";

/**
 * The unified model catalogue for the composer's picker. It spans BOTH backends —
 * choosing a model IS how the backend is chosen (a Codex model ⇒ a Codex
 * conversation). The backend is fixed at creation (formats are incompatible), so the
 * picker only offers cross-backend models while a conversation is FRESH; once the
 * first message spawns it, the picker locks to the current backend (see
 * `modelsForPicker`). Backend is carried on each option so a pick can flip
 * `conv.kind` in one shot.
 */
export interface ModelOption {
  /** Display label (matches the CLI's own naming). */
  label: string;
  /** Wire value — the alias/id sent verbatim to the backend at spawn. */
  value: string;
  backend: BackendKind;
  /**
   * The reasoning-effort capability tokens the CLI's OWN model registry declares for
   * this model (`capabilities:[…]` — see CLAUDE_MODELS). `effort` unlocks low/medium/
   * high, `max_effort` adds "max", `xhigh_effort` adds "xhigh"; a model declaring none
   * has no effort control at all. Absent = unknown (a dynamic Codex model, which
   * reports its own `supportedReasoningEfforts` instead). Read by `effortLevelsForModel`.
   */
  caps?: readonly ModelCap[];
  /** Who serves the model — shown as a column in Settings → Models. */
  provider?: ModelProvider;
  /** Claude model family, as the CLI registry names it. Drives the factory picker (the
   *  newest row of each family is shown out of the box — see FACTORY_HIDDEN_MODELS). */
  family?: ClaudeFamily;
  /**
   * The full model id this row runs, when `value` is a family ALIAS (`opus`) rather than
   * the id itself — i.e. what the binary resolved that alias to when the row was written.
   * It is the row's IDENTITY: the resolvers match a live resolved id against it, and the
   * picker preferences notice when an alias has moved on to a newer model (see
   * store/modelPrefs `seen`). Pinned rows omit it: their `value` already is the id.
   */
  modelId?: string;
  /**
   * The oldest `claude` CLI whose alias runs THIS row's model — an alias row only. Older
   * CLIs map the alias to the model before (`opus` was Opus 5 until 2.1.280), so on a
   * server known to run one the picker offers the row disabled, saying why, instead of
   * letting the pick fall back to the older model in silence (see `modelFloorReason`).
   */
  minCli?: string;
}

export type ClaudeFamily = "fable" | "opus" | "sonnet" | "haiku" | "mythos";

/** Effort capability tokens, verbatim from the CLI registry's `capabilities` array. */
export type ModelCap = "effort" | "max_effort" | "xhigh_effort";

export type ModelProvider = "Anthropic" | "OpenAI";

// Effort ladders, named once so the catalogue below reads as data. These are the CLI
// registry's own `capabilities` arrays, trimmed to the effort tokens.
const FULL: readonly ModelCap[] = ["effort", "max_effort", "xhigh_effort"]; // low→max
const NO_XHIGH: readonly ModelCap[] = ["effort", "max_effort"]; // low/medium/high + max
const NO_EFFORT: readonly ModelCap[] = []; // no effort control at all

/**
 * Every Claude model the CLI knows, transcribed from the model registry BAKED INTO the
 * binary (2.1.321 — a plain `{id,family,display_name,capabilities,default_effort,…}`
 * array; since ~2.1.340 the binary is compiled ahead of time and no longer readable, so the
 * 5.6 rows come from a live `list_models` on 2.1.354). That registry is the authority for two things we used to guess at:
 *   • the effort ladder (`caps`) — which is how we learn that Opus 4.6 and Sonnet 4.6
 *     take `max` but NOT `xhigh`, and that everything at 4.5 and below has no effort
 *     control whatsoever. A family-name heuristic could never get that right.
 *   • the exact display names, so a row here reads like the CLI's own `/model` picker.
 *
 * Wire value = the CLI alias for the LATEST of a family (`opus`, `sonnet`, `haiku`,
 * `fable`, resolved by the registry's `aliases` table — `latest_per_family` in the same
 * registry), and the FULL model name for every pinned older version — an alias always
 * follows the newest release, so it can't name a specific one. `--model` accepts both.
 * An alias row carries the id it resolves to in `modelId`, so its label stays honest.
 *
 * ⚠️ When the binary ships a new model, the alias silently moves on: the alias row then
 * RUNS the new model under the old label (Opus 5.5 ran as "Opus 5" for a CLI release,
 * and Sonnet 5.5 as "Sonnet 5" from 2.1.284).
 * The update is: relabel the alias row + bump its `modelId` and its `minCli` (the first
 * CLI release whose alias runs it), add a pinned row for the model it used to name, and
 * move the alias arm of the Rust `assembler.rs::model_label`.
 * Picker preferences reconcile on their own (store/modelPrefs).
 *
 * Only the newest model of each family is shown out of the box; the rest are opt-in from
 * Settings → Models (see FACTORY_HIDDEN_MODELS). Ordered newest-family-first, and
 * newest-version-first inside a family — that IS the default picker order, and "first row
 * of a family" is how the newest one is found.
 */
export const CLAUDE_MODELS: ModelOption[] = [
  // Fable: preview family with its own rate-limit window (surfaced by the usage ring as a
  // model-scoped cap). Same effort tier as Opus.
  { label: "Fable 5.2", value: "fable", modelId: "claude-fable-5-2", minCli: "2.1.321", family: "fable", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Fable 5.1", value: "claude-fable-5-1", family: "fable", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Fable 5", value: "claude-fable-5", family: "fable", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Opus 5.6", value: "opus", modelId: "claude-opus-5-6", minCli: "2.1.354", family: "opus", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Opus 5.5", value: "claude-opus-5-5", family: "opus", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Opus 5", value: "claude-opus-5", family: "opus", backend: "claude", caps: FULL, provider: "Anthropic" },
  // Verified live: a turn spawned with `--model claude-opus-4-8` reports
  // `claude-opus-4-8` in its modelUsage — a pinned full name is honoured as such.
  { label: "Opus 4.8", value: "claude-opus-4-8", family: "opus", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Opus 4.7", value: "claude-opus-4-7", family: "opus", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Opus 4.6", value: "claude-opus-4-6", family: "opus", backend: "claude", caps: NO_XHIGH, provider: "Anthropic" },
  { label: "Opus 4.5", value: "claude-opus-4-5", family: "opus", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Opus 4.1", value: "claude-opus-4-1", family: "opus", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Opus 4", value: "claude-opus-4-0", family: "opus", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Sonnet 5.6", value: "sonnet", modelId: "claude-sonnet-5-6", minCli: "2.1.354", family: "sonnet", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Sonnet 5.5", value: "claude-sonnet-5-5", family: "sonnet", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Sonnet 5", value: "claude-sonnet-5", family: "sonnet", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Sonnet 4.6", value: "claude-sonnet-4-6", family: "sonnet", backend: "claude", caps: NO_XHIGH, provider: "Anthropic" },
  { label: "Sonnet 4.5", value: "claude-sonnet-4-5", family: "sonnet", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Sonnet 4", value: "claude-sonnet-4-0", family: "sonnet", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Sonnet 3.7", value: "claude-3-7-sonnet", family: "sonnet", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Sonnet 3.5", value: "claude-3-5-sonnet", family: "sonnet", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Haiku 5.5", value: "haiku", modelId: "claude-haiku-5-5", minCli: "2.1.293", family: "haiku", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Haiku 4.5", value: "claude-haiku-4-5", family: "haiku", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  { label: "Haiku 3.5", value: "claude-3-5-haiku", family: "haiku", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
  // Mythos: first-party only (no Bedrock/Vertex ids in the registry), and NEVER offered
  // out of the box — see FACTORY_EXCLUDED_FAMILIES. No alias exists for the family, so
  // every row is pinned.
  { label: "Mythos 5.2", value: "claude-mythos-5-2", family: "mythos", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Mythos 5.1", value: "claude-mythos-5-1", family: "mythos", backend: "claude", caps: FULL, provider: "Anthropic" },
  { label: "Mythos 5", value: "claude-mythos-5", family: "mythos", backend: "claude", caps: NO_EFFORT, provider: "Anthropic" },
];

/** A catalogue row's identity: the model it actually runs (see `ModelOption.modelId`). */
export function modelIdentity(m: ModelOption): string {
  return m.modelId ?? m.value;
}

/** Families never shown by default, however new — the user opts in from Settings. */
const FACTORY_EXCLUDED_FAMILIES: readonly ClaudeFamily[] = ["mythos"];

/** The newest Claude model of `family` — the first row of that family in CLAUDE_MODELS. */
export function latestClaudeModel(family: ClaudeFamily): ModelOption | undefined {
  return CLAUDE_MODELS.find((m) => m.family === family);
}

/** The Claude half of FACTORY_HIDDEN_MODELS: everything but each family's newest row,
 *  and Mythos whatever its age. */
const FACTORY_HIDDEN_CLAUDE: readonly string[] = CLAUDE_MODELS.filter(
  (m) =>
    !m.family ||
    FACTORY_EXCLUDED_FAMILIES.includes(m.family) ||
    latestClaudeModel(m.family) !== m,
).map((m) => m.value);

/** The model a new Claude conversation starts on out of the box: the newest Opus. */
export const FACTORY_CLAUDE_MODEL: string = latestClaudeModel("opus")!.value;

// The real Codex models, as reported by `codex app-server`'s `model/list`. STATIC
// fallback used while the dynamic list loads or on error — the live `model/list` (see
// codexModels.ts) supersedes it and picks up each model's real `supportedReasoningEfforts`.
// Per-model effort ladders live in CODEX_EFFORTS (EffortGauge), transcribed from the same
// `model/list` response; they are per MODEL, not per family. The ids are the true wire ids,
// so a pick takes effect at `thread/start` (see the Rust `codex_model` plumbing).
//
// Transcribed verbatim from codex-cli 0.156.1, newest-first — which is also the order
// `model/list` itself returns. `gpt-5.4` and `gpt-5.4-mini` are deliberately ABSENT: the
// binary no longer offers them, and listing a model it would reject is how a pick during
// the dynamic list's loading window turns into a failed turn. They live on in
// RETIRED_CODEX_MODELS below, which the resolvers read but the picker never does — so a
// conversation still pinned to one keeps its real name instead of showing the raw wire id.
export const CODEX_MODELS: ModelOption[] = [
  // GPT-6 Astra: the binary's own `isDefault` model, and the first to declare a 2× "Fast"
  // service tier (the gpt-5.6 family is 1.5×). Effort ladder runs the full low→ultra.
  { label: "GPT-6 Astra", value: "gpt-6-astra", backend: "codex", provider: "OpenAI" },
  { label: "GPT-6 Sol", value: "gpt-6-sol", backend: "codex", provider: "OpenAI" },
  { label: "GPT-6 Luna", value: "gpt-6-luna", backend: "codex", provider: "OpenAI" },
  { label: "GPT-5.6 Sol", value: "gpt-5.6-sol", backend: "codex", provider: "OpenAI" },
  { label: "GPT-5.6 Terra", value: "gpt-5.6-terra", backend: "codex", provider: "OpenAI" },
  { label: "GPT-5.6 Luna", value: "gpt-5.6-luna", backend: "codex", provider: "OpenAI" },
  { label: "GPT-5.5", value: "gpt-5.5", backend: "codex", provider: "OpenAI" },
];

/** `gpt-5.6-sol` → version [5, 6], line "sol"; `gpt-5.5` → [5, 5], no line. `null` for an
 *  id that doesn't follow the `gpt-<version>[-<line>]` shape. */
function codexLineOf(id: string): { version: number[]; line: string | null } | null {
  const m = /^gpt-(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9]*))?$/.exec(id.toLowerCase());
  if (!m) return null;
  return { version: m[1].split(".").map(Number), line: m[2] ?? null };
}

const compareVersions = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

/**
 * The Codex models a fresh install keeps out of the picker: the newest model of each
 * LINE is shown — Astra, Sol, Terra, Luna, Mini read like Opus / Sonnet / Haiku — and a
 * line-less model (`gpt-5.5`) only while it is the newest generation of all, since a
 * later generation replaces it outright. An id of any other shape stays shown: nothing
 * is known about what supersedes it.
 *
 * Takes the list as an argument because the live one (`model/list`) is the authority —
 * the static CODEX_MODELS only stands in for it until it loads.
 */
export function codexFactoryHidden(models: readonly Pick<ModelOption, "value">[]): string[] {
  const parsed = models
    .map((m) => ({ value: m.value, id: codexLineOf(m.value) }))
    .filter((x): x is { value: string; id: { version: number[]; line: string | null } } => !!x.id);
  const newest = (xs: typeof parsed) =>
    xs.reduce<number[] | null>(
      (best, x) => (best === null || compareVersions(x.id.version, best) > 0 ? x.id.version : best),
      null,
    );
  const newestOverall = newest(parsed);
  return parsed
    .filter(({ id }) => {
      const peers = id.line === null ? parsed : parsed.filter((x) => x.id.line === id.line);
      const top = id.line === null ? newestOverall : newest(peers);
      return top !== null && compareVersions(id.version, top) < 0;
    })
    .map((x) => x.value);
}

/**
 * What the picker hides on a fresh install. Claude: all but the NEWEST model of each
 * family — today Fable 5.2, Opus 5.6, Sonnet 5.6, Haiku 5.5 are shown — and never Mythos.
 * Codex: all but the newest of each line (codexFactoryHidden), re-applied to the live list
 * when it loads. Derived, not listed, so a model added at the top of its family replaces
 * its predecessor in the factory picker with no other edit. Everything else starts in
 * Settings → Models' "Available" list, one click away.
 *
 * Stored as the HIDDEN set rather than the shown one, on purpose: a model added to the
 * catalogue later then appears on its own instead of staying invisible until someone
 * notices. The user's own choices are persisted the same way (see store/modelPrefs).
 */
export const FACTORY_HIDDEN_MODELS: readonly string[] = [
  ...FACTORY_HIDDEN_CLAUDE,
  ...codexFactoryHidden(CODEX_MODELS),
];

/** The Codex backend's default model — seeds a Codex conversation so its persisted
 *  `model` is always a real Codex id (never a Claude alias the binary would reject).
 *  gpt-6-astra: the model `model/list` itself flags `isDefault` (codex 0.153+), and the
 *  top of the ladder (full low→ultra effort range). Only NEW conversations are seeded
 *  from here; an existing one keeps the model persisted on its record. An older binary
 *  that doesn't offer it gets ITS OWN default instead (store/modelPrefs `codexOffered`). */
export const DEFAULT_CODEX_MODEL = "gpt-6-astra";

/**
 * Codex models the binary NO LONGER offers, kept for id→label resolution ONLY — never
 * offered by the picker, never in `ALL_MODELS`, so a pick can't send an id the binary
 * would reject. Dropping a retired id outright orphaned the conversations pinned to it:
 * `modelLabel` fell through to the raw wire id and `modelFamily` returned null, so the
 * composer highlighted no row. A retired row costs nothing and keeps those readable.
 */
export const RETIRED_CODEX_MODELS: ModelOption[] = [
  { label: "GPT-5.4 Mini", value: "gpt-5.4-mini", backend: "codex", provider: "OpenAI" },
  { label: "GPT-5.4", value: "gpt-5.4", backend: "codex", provider: "OpenAI" },
];

export const ALL_MODELS: ModelOption[] = [...CLAUDE_MODELS, ...CODEX_MODELS];

/** Every id the resolvers below can NAME — the offered catalogue plus the retired rows.
 *  Deliberately NOT `ALL_MODELS`: that one is what the app may OFFER. */
const RESOLVABLE_MODELS: ModelOption[] = [...ALL_MODELS, ...RETIRED_CODEX_MODELS];

/** Longest-first so `gpt-5.4-mini` matches before `gpt-5.4` in substring checks. */
const CODEX_BY_LEN = [...CODEX_MODELS, ...RETIRED_CODEX_MODELS].sort(
  (a, b) => b.value.length - a.value.length,
);

/** Same, for Claude — but keyed on each row's IDENTITY (the model it runs), never on a
 *  family alias: every resolved Opus id contains "opus", so an alias used as a substring
 *  labelled Opus 4.8 as "Opus 5" once, and Opus 5.5 as "Opus 5" after that. Driving the
 *  label / family lookups off the catalogue (rather than a hand-written ladder) also
 *  means adding a model stays a one-line edit above. */
const CLAUDE_BY_LEN = [...CLAUDE_MODELS].sort(
  (a, b) => modelIdentity(b).length - modelIdentity(a).length,
);

/**
 * Whether resolved id `s` names model `id` — `id` followed by nothing, a context suffix
 * (`[1m]`), a date stamp (`-20251001`), or a provider tail (`-v1`, `@…`, `:0`). The
 * boundary is what keeps `claude-opus-5` from claiming `claude-opus-5-5`: a newer point
 * release always EXTENDS its predecessor's id.
 */
function namesModel(s: string, id: string): boolean {
  const at = s.indexOf(id);
  if (at < 0) return false;
  const rest = s.slice(at + id.length);
  return rest === "" || /^(\[|@|:|-\d{8}(?!\d)|-v\d)/.test(rest);
}

/** The Claude row a live id names: an exact value (an alias like `opus`, or a pinned
 *  id), else the row whose identity the resolved id carries (`claude-opus-5-5[1m]`). */
function claudeRowFor(s: string): ModelOption | undefined {
  return (
    CLAUDE_MODELS.find((m) => m.value === s) ??
    CLAUDE_BY_LEN.find((m) => namesModel(s, modelIdentity(m)))
  );
}

/**
 * Which backend a model id belongs to. Matches an exact catalogue value first, then
 * falls back to family heuristics so a RESOLVED live id also classifies (Claude
 * reports e.g. `claude-opus-4-8[1m]`; Codex reports `gpt-5.5`). Defaults to "claude"
 * — the app's default backend and the pre-Codex behaviour for any unknown id.
 */
export function backendOfModel(id?: string | null): BackendKind {
  if (!id) return "claude";
  const s = id.toLowerCase();
  const exact = RESOLVABLE_MODELS.find((m) => m.value === s);
  if (exact) return exact.backend;
  if (CODEX_BY_LEN.some((m) => s.includes(m.value)) || /\bgpt|codex|^o\d/.test(s)) return "codex";
  return "claude";
}

/** Pretty label for a model id (matches a catalogue label; falls back per family so a
 *  resolved live id still reads well). */
export function modelLabel(id?: string | null): string {
  if (!id) return "Model";
  const s = id.toLowerCase();
  const exact = RESOLVABLE_MODELS.find((m) => m.value === s);
  if (exact) return exact.label;
  const claude = claudeRowFor(s);
  if (claude) return claude.label;
  const codex = CODEX_BY_LEN.find((m) => s.includes(m.value));
  if (codex) return codex.label;
  return id;
}

/** Map any model id (a UI alias OR a resolved id) to its picker VALUE so the menu can
 *  highlight the live model even when the core reports a long resolved id. */
export function modelFamily(id?: string | null): string | null {
  if (!id) return null;
  const s = id.toLowerCase();
  const exact = RESOLVABLE_MODELS.find((m) => m.value === s);
  if (exact) return exact.value;
  const codex = CODEX_BY_LEN.find((m) => s.includes(m.value));
  if (codex) return codex.value;
  const claude = claudeRowFor(s);
  if (claude) return claude.value;
  return null;
}

/**
 * The models to OFFER in the picker for a conversation.
 *  - `locked` (a message has been sent → backend engaged): only the current
 *    backend's models — the backend can't change mid-conversation.
 *  - fresh + Codex installed: both backends, so the pick chooses the backend.
 *  - fresh + no Codex: Claude only.
 * Returned grouped by backend (Claude first) so the menu can render sections.
 */
export function modelsForPicker(
  convKind: BackendKind,
  {
    locked,
    codexAvailable,
    codexModels = CODEX_MODELS,
    hidden,
    order,
    current,
  }: {
    locked: boolean;
    codexAvailable: boolean;
    codexModels?: ModelOption[];
    /** Values the user removed from the picker (Settings → Models). */
    hidden?: Iterable<string>;
    /** Values in the user's manual order; anything absent keeps its catalogue rank. */
    order?: readonly string[];
    /** The model this conversation is ON — kept in the menu even when hidden, so a
     *  conversation started before the model was hidden can still see (and get back to)
     *  what it is running. Accepts a resolved live id. */
    current?: string | null;
  } = { locked: false, codexAvailable: false },
): { backend: BackendKind; label: string; models: ModelOption[] }[] {
  const groups: { backend: BackendKind; label: string; models: ModelOption[] }[] = [];
  // Show a backend's section when the conversation can still switch to it (fresh, and
  // — for Codex — the binary is installed) OR it is already ON that backend (so a
  // locked conversation always shows its own models, even if the other backend / a
  // now-missing Codex binary is unavailable — never an empty picker). The Codex list is
  // dynamic (`model/list`) when supplied, else the static fallback.
  //
  // The CLAUDE list stays deliberately STATIC, even though the binary can report its own
  // catalogue (`list_models`, wired on the Rust side): what it returns is a menu meant
  // for the CLI — a "Default (recommended)" entry, plus the same model listed twice under
  // its alias and its 1M variant. CLAUDE_MODELS is transcribed from the binary's own
  // registry instead, which gives the same coverage in rows we control (and carries each
  // model's effort capabilities). Which of those rows a user actually sees is their call
  // — Settings → Models, applied here via `hidden`/`order`.
  const wantClaude = !locked || convKind === "claude";
  const wantCodex = (!locked && codexAvailable) || convKind === "codex";
  // Never hide the model the conversation is actually running.
  const keep = current ? modelFamily(current) : null;
  const hide = new Set(hidden ?? []);
  if (keep) hide.delete(keep);
  const shown = (models: ModelOption[]) => visibleModels(models, hide, order);
  if (wantClaude) groups.push({ backend: "claude", label: "Claude", models: shown(CLAUDE_MODELS) });
  if (wantCodex) groups.push({ backend: "codex", label: "Codex", models: shown(codexModels) });
  // A section that filtered down to nothing would render as an empty heading; drop it.
  // Both sections empty can't strand the user: Settings → Models is where they came from.
  return groups.filter((g) => g.models.length > 0);
}

/**
 * Apply the user's picker choices to a catalogue: drop `hidden`, then sort by `order`.
 * Pure, and the single place the two live — the Settings screen and the composer's menu
 * must agree on both, down to the ordering of a model the user never dragged.
 *
 * Values absent from `order` keep their catalogue position by sorting AFTER the ordered
 * ones: a newly added model appears at the end of the list rather than jumping to the
 * top of an arrangement the user made by hand.
 */
export function visibleModels(
  models: readonly ModelOption[],
  hidden?: Iterable<string>,
  order?: readonly string[],
): ModelOption[] {
  const hide = hidden instanceof Set ? hidden : new Set(hidden ?? []);
  const shown = models.filter((m) => !hide.has(m.value));
  if (!order || order.length === 0) return shown;
  const rank = new Map(order.map((v, i) => [v, i]));
  return shown
    .map((m, i) => ({ m, i }))
    .sort((a, b) => {
      const ra = rank.get(a.m.value);
      const rb = rank.get(b.m.value);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.i - b.i; // both unranked → catalogue order, stable
    })
    .map((x) => x.m);
}

/** Look a model up in the static catalogue (exact value). */
export function modelOption(value: string): ModelOption | undefined {
  return ALL_MODELS.find((m) => m.value === value);
}

/** `a` ≥ `b`, numerically, on their first `X.Y.Z` (`"2.1.278 (Claude Code)"` reads as 2.1.278).
 *  `null` when either has none. */
export function cliAtLeast(a: string, b: string): boolean | null {
  const parse = (s: string) => s.match(/\d+\.\d+\.\d+/)?.[0].split(".").map(Number) ?? null;
  const [x, y] = [parse(a), parse(b)];
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

/** Why `m` can't be held by a `claude` CLI at `cliVersion` (on `where`, a server's name) — the
 *  alias there still names an older model — or `null` when it can, or nothing is known. */
export function modelFloorReason(m: ModelOption, cliVersion: string | null, where: string): string | null {
  if (!m.minCli || !cliVersion || cliAtLeast(cliVersion, m.minCli) !== false) return null;
  return `${m.label} needs Claude Code ${m.minCli} or later on ${where}, which runs ${cliVersion} — sync the server (Settings → Servers → Sync now)`;
}

/** Why the model a conversation RUNS (`running`, the CLI's own resolved id) is not the one
 *  picked (`picked`, an alias like `opus`): the CLI resolved the alias to an older model of
 *  the same family — its Claude Code (on `where`) predates the pick. `null` otherwise (no
 *  pick, the same model, another family — a switch still in flight). */
export function modelDriftReason(picked: string | null, running: string | null, where: string): string | null {
  if (!picked || !running) return null;
  const pick = CLAUDE_MODELS.find((m) => m.value === picked.toLowerCase());
  const run = claudeRowFor(running.toLowerCase());
  if (!pick || !run || pick === run || !pick.family || pick.family !== run.family) return null;
  return `${pick.label} was picked, but Claude Code on ${where} runs ${run.label} for it — it is older than the pick needs`;
}

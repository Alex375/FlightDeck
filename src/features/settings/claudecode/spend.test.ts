import { describe, expect, it } from "vitest";

import type { SpendBucket } from "../../../ipc/bindings";
import {
  applyFilter,
  catalogueIdForTranscriptModel,
  continuousDays,
  costAtModel,
  breakdown,
  costOfBucket,
  dailyByModel,
  dailySeries,
  DEFAULT_CACHE_RATIOS,
  DEFAULT_RATES,
  findDrift,
  formatCost,
  formatShare,
  groupSpend,
  helperBuckets,
  labelForTranscriptModel,
  modelsByRepo,
  prettifyModelId,
  pricingKeyForTranscriptModel,
  roleOf,
  splitByRole,
  stripDateSuffix,
  summarizeByRole,
  transcriptIdForLabel,
  unpricedKeys,
  type RateCard,
} from "./spend";

const CARD: RateCard = { rates: DEFAULT_RATES, cache: DEFAULT_CACHE_RATIOS };

function bucket(over: Partial<SpendBucket> = {}): SpendBucket {
  return {
    day: "2026-09-01",
    repo: "/r/app",
    repo_label: "app",
    thread: "helper",
    agent: "Explore",
    model: "claude-opus-4-8",
    workflow: false,
    turns: 1,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    ...over,
  };
}

describe("matching a transcript model id to the catalogue", () => {
  // The six model ids that actually appear in the real corpus on this machine.
  it("resolves every model id observed in real transcripts", () => {
    expect(catalogueIdForTranscriptModel("claude-fable-5-2")).toBe("fable");
    // Fable 5.1 ran under the `fable` alias until 2.1.321 — its history stays on its own row.
    expect(catalogueIdForTranscriptModel("claude-fable-5-1")).toBe("claude-fable-5-1");
    expect(catalogueIdForTranscriptModel("claude-opus-5-6")).toBe("opus");
    // Opus 5.5 ran under the `opus` alias until it moved on to Opus 5.6 (2.1.354), and Opus 5
    // before it — their history lands on their own pinned rows, never on the alias.
    expect(catalogueIdForTranscriptModel("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(pricingKeyForTranscriptModel("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(catalogueIdForTranscriptModel("claude-opus-5")).toBe("claude-opus-5");
    expect(catalogueIdForTranscriptModel("claude-opus-4-8")).toBe("claude-opus-4-8");
    // Same story for Sonnet 5.5 and Sonnet 5.
    expect(catalogueIdForTranscriptModel("claude-sonnet-5-6")).toBe("sonnet");
    expect(catalogueIdForTranscriptModel("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(pricingKeyForTranscriptModel("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(catalogueIdForTranscriptModel("claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(pricingKeyForTranscriptModel("claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(catalogueIdForTranscriptModel("claude-haiku-5-5")).toBe("haiku");
    expect(catalogueIdForTranscriptModel("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(catalogueIdForTranscriptModel("claude-fable-5")).toBe("claude-fable-5");
    expect(pricingKeyForTranscriptModel("claude-fable-5")).toBe("claude-fable-5");
  });

  it("keeps Opus 5 and Opus 5.5 apart (the same prefix trap as Fable)", () => {
    expect(labelForTranscriptModel("claude-opus-5")).toBe("Opus 5");
    expect(labelForTranscriptModel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(labelForTranscriptModel("claude-sonnet-5")).toBe("Sonnet 5");
    expect(labelForTranscriptModel("claude-sonnet-5-5")).toBe("Sonnet 5.5");
  });

  it("returns null for a model the catalogue has never heard of", () => {
    expect(catalogueIdForTranscriptModel("claude-opus-9")).toBeNull();
  });

  it("keeps Fable 5 and Fable 5.1 apart", () => {
    // The trap: `claude-fable-5` is a PREFIX of `claude-fable-5-1`. Matching loosely folds
    // thousands of Fable 5.1 turns into Fable 5 — both are large, real rows.
    expect(labelForTranscriptModel("claude-fable-5-1")).toBe("Fable 5.1");
    expect(labelForTranscriptModel("claude-fable-5")).toBe("Fable 5");
    expect(pricingKeyForTranscriptModel("claude-fable-5-1")).not.toBe(
      pricingKeyForTranscriptModel("claude-fable-5"),
    );
  });

  it("prices and names a model the picker does not offer", () => {
    // The failure this prevents: a dash and a blank next to a third of the spend.
    const cost = costOfBucket(bucket({ model: "claude-fable-5", output_tokens: 1_000_000 }), CARD);
    expect(cost).toBeCloseTo(50, 6);
    expect(prettifyModelId("claude-fable-5")).toBe("Fable 5");
    expect(prettifyModelId("claude-sonnet-4-6")).toBe("Sonnet 4.6");
    expect(prettifyModelId("claude-3-7-sonnet")).toBe("claude-3-7-sonnet");
  });

  it("strips a date suffix", () => {
    expect(stripDateSuffix("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(stripDateSuffix("claude-opus-4-8")).toBe("claude-opus-4-8");
  });

  it("derives the transcript id a label would have", () => {
    expect(transcriptIdForLabel("Fable 5.1")).toBe("claude-fable-5-1");
    expect(transcriptIdForLabel("Opus 4.8")).toBe("claude-opus-4-8");
    expect(transcriptIdForLabel("Haiku 4.5")).toBe("claude-haiku-4-5");
  });

  it("still names and counts a model the catalogue has never heard of", () => {
    // A model released after this build must never vanish from the dashboard — it gets a
    // derived name and its own pricing key, so its turns stay visible and countable.
    expect(catalogueIdForTranscriptModel("claude-unreleased-9")).toBeNull();
    expect(labelForTranscriptModel("claude-unreleased-9")).toBe("Unreleased 9");
    expect(pricingKeyForTranscriptModel("claude-unreleased-9")).toBe("claude-unreleased-9");
    // …but with no rate on the card, its cost is unknown rather than zero.
    expect(costOfBucket(bucket({ model: "claude-unreleased-9", output_tokens: 9 }), CARD)).toBeNull();
  });
});

describe("costing", () => {
  it("prices input, output and both kinds of cache token", () => {
    const cost = costOfBucket(
      bucket({
        model: "claude-opus-4-8", // $5 in / $25 out
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cache_read_tokens: 1_000_000, // 0.1 × 5 = $0.50
        cache_creation_tokens: 1_000_000, // 1.25 × 5 = $6.25
      }),
      CARD,
    );
    expect(cost).toBeCloseTo(5 + 25 + 0.5 + 6.25, 6);
  });

  it("reports an unpriced model as unknown, never as free", () => {
    // A zero here would quietly shrink the total and make an expensive unknown model
    // look like it cost nothing.
    const cost = costOfBucket(bucket({ model: "claude-unreleased-9", output_tokens: 5_000_000 }), CARD);
    expect(cost).toBeNull();
  });

  it("propagates an unpriced model to the row it lands in", () => {
    const rows = groupSpend(
      [bucket({ model: "claude-unreleased-9", output_tokens: 10 })],
      "model",
      CARD,
    );
    expect(rows[0]!.cost).toBeNull();
  });

  it("costs the same volume at another model's rates", () => {
    const buckets = [bucket({ output_tokens: 1_000_000 })];
    // Fable 5.2 output is $40/M; Sonnet 5.6 is $10/M.
    expect(costAtModel(buckets, "fable", CARD)).toBeCloseTo(40, 6);
    expect(costAtModel(buckets, "sonnet", CARD)).toBeCloseTo(10, 6);
    expect(costAtModel(buckets, "nope", CARD)).toBeNull();
  });

  it("matches the published rate card for every priced model", () => {
    expect(DEFAULT_RATES["fable"]).toEqual({ input: 8, output: 40 });
    expect(DEFAULT_RATES["claude-fable-5-1"]).toEqual({ input: 10, output: 50 });
    expect(DEFAULT_RATES["claude-fable-5"]).toEqual({ input: 10, output: 50 });
    expect(DEFAULT_RATES["opus"]).toEqual({ input: 4, output: 20 }); // Opus 5.6
    expect(DEFAULT_RATES["claude-opus-5-5"]).toEqual({ input: 4, output: 20 });
    expect(DEFAULT_RATES["claude-sonnet-5-5"]).toEqual({ input: 2, output: 10 });
    expect(DEFAULT_RATES["claude-opus-5"]).toEqual({ input: 5, output: 25 });
    expect(DEFAULT_RATES["claude-opus-4-8"]).toEqual({ input: 5, output: 25 });
    expect(DEFAULT_RATES["claude-opus-4-7"]).toEqual({ input: 5, output: 25 });
    expect(DEFAULT_RATES["sonnet"]).toEqual({ input: 2, output: 10 });
    expect(DEFAULT_RATES["claude-sonnet-4-6"]).toEqual({ input: 3, output: 15 });
    expect(DEFAULT_RATES["haiku"]).toEqual({ input: 0.1, output: 0.5 });
    expect(DEFAULT_RATES["claude-haiku-4-5"]).toEqual({ input: 1, output: 5 });
  });
});

describe("grouping and filtering", () => {
  const corpus = [
    bucket({ day: "2026-09-01", repo: "/r/a", repo_label: "a", agent: "Explore", model: "claude-opus-4-8", output_tokens: 100, turns: 3 }),
    bucket({ day: "2026-09-02", repo: "/r/a", repo_label: "a", agent: "Explore", model: "claude-opus-4-8", output_tokens: 50, turns: 2 }),
    bucket({ day: "2026-09-02", repo: "/r/b", repo_label: "b", agent: "workflow-subagent", model: "claude-fable-5-1", output_tokens: 900, turns: 9, workflow: true }),
  ];

  it("folds by model, biggest first", () => {
    const rows = groupSpend(corpus, "model", CARD);
    expect(rows.map((r) => r.label)).toEqual(["Fable 5.1", "Opus 4.8"]);
    expect(rows[1]!.turns).toBe(5);
    expect(rows[1]!.outputTokens).toBe(150);
  });

  it("folds by agent and by repo", () => {
    expect(groupSpend(corpus, "agent", CARD).map((r) => r.label)).toEqual([
      "workflow-subagent",
      "Explore",
    ]);
    expect(groupSpend(corpus, "repo", CARD).map((r) => r.label)).toEqual(["b", "a"]);
  });

  it("filters by date, repo and workflow", () => {
    expect(applyFilter(corpus, { since: "2026-09-02", repo: null, includeWorkflow: true })).toHaveLength(2);
    expect(applyFilter(corpus, { since: null, repo: "/r/a", includeWorkflow: true })).toHaveLength(2);
    // Excluding workflow runs must remove the bulk — that is the whole point of the toggle.
    const noWf = applyFilter(corpus, { since: null, repo: null, includeWorkflow: false });
    expect(noWf).toHaveLength(2);
    expect(noWf.every((b) => !b.workflow)).toBe(true);
  });
});

describe("chart shaping", () => {
  it("fills gaps between days instead of compressing them", () => {
    // A quiet stretch must read as quiet, not vanish.
    expect(continuousDays("2026-09-01", "2026-09-04")).toEqual([
      "2026-09-01",
      "2026-09-02",
      "2026-09-03",
      "2026-09-04",
    ]);
    expect(continuousDays("2026-09-01", "2026-09-01")).toEqual(["2026-09-01"]);
  });

  it("builds one index-aligned series per model", () => {
    const series = dailyByModel(
      [
        bucket({ day: "2026-09-01", model: "claude-opus-4-8", output_tokens: 10 }),
        bucket({ day: "2026-09-03", model: "claude-opus-4-8", output_tokens: 30 }),
        bucket({ day: "2026-09-03", model: "claude-sonnet-5", output_tokens: 5 }),
      ],
      CARD,
      "output",
    );
    expect(series.days).toEqual(["2026-09-01", "2026-09-02", "2026-09-03"]);
    const opus = series.series.find((s) => s.label === "Opus 4.8")!;
    expect(opus.values).toEqual([10, 0, 30]);
    const sonnet = series.series.find((s) => s.label === "Sonnet 5")!;
    expect(sonnet.values).toEqual([0, 0, 5]);
  });

  it("returns nothing for an empty corpus rather than throwing", () => {
    expect(dailyByModel([], CARD)).toEqual({ days: [], series: [] });
    expect(modelsByRepo([], CARD)).toEqual([]);
    expect(groupSpend([], "model", CARD)).toEqual([]);
  });

  it("breaks each repo down by model, biggest repo first", () => {
    const rows = modelsByRepo(
      [
        bucket({ repo: "/r/a", repo_label: "a", model: "claude-opus-4-8", output_tokens: 1_000_000 }),
        bucket({ repo: "/r/a", repo_label: "a", model: "haiku", output_tokens: 1_000 }),
        bucket({ repo: "/r/b", repo_label: "b", model: "claude-opus-4-8", output_tokens: 10 }),
      ],
      CARD,
    );
    expect(rows.map((r) => r.label)).toEqual(["a", "b"]);
    expect(rows[0]!.parts[0]!.label).toBe("Opus 4.8");
    expect(rows[0]!.total).toBeGreaterThan(rows[1]!.total);
  });

  it("carries an unpriced model through to the folder instead of costing it $0", () => {
    const rows = modelsByRepo(
      [
        bucket({ repo: "/r/a", repo_label: "a", model: "claude-opus-4-8", output_tokens: 1_000_000 }),
        bucket({ repo: "/r/a", repo_label: "a", model: "claude-unreleased-9", output_tokens: 5 }),
        bucket({ repo: "/r/b", repo_label: "b", model: "claude-unreleased-9", output_tokens: 5 }),
      ],
      CARD,
    );
    const a = rows.find((r) => r.repo === "/r/a")!;
    expect(a.parts.find((p) => p.key === "claude-opus-4-8")!.unpriced).toBe(false);
    expect(a.parts.find((p) => p.key === "claude-unreleased-9")!.unpriced).toBe(true);
    const b = rows.find((r) => r.repo === "/r/b")!;
    expect(b.parts.every((p) => p.unpriced)).toBe(true);
  });

  it("lists the pricing keys the report holds that the card cannot price", () => {
    expect(
      unpricedKeys(
        [
          bucket({ model: "claude-opus-4-8" }),
          bucket({ model: "claude-unreleased-9-20260101" }),
          bucket({ model: "claude-unreleased-9" }),
        ],
        CARD,
      ),
    ).toEqual(["claude-unreleased-9"]);
  });
});

describe("the drift canary", () => {
  it("stays silent when the alias and the resolved id are the same model", () => {
    // Configured `haiku`, transcripts say `claude-haiku-5-5`. Same model, two spellings —
    // flagging this would cry wolf on every correctly configured agent.
    const findings = findDrift(
      [bucket({ agent: "Explore", model: "claude-haiku-5-5", turns: 40 })],
      [{ name: "Explore", model: "haiku" }],
    );
    expect(findings).toEqual([]);
  });

  it("fires when an agent runs on something other than what it is set to", () => {
    const findings = findDrift(
      [
        bucket({ agent: "Explore", model: "claude-opus-4-8", turns: 12 }),
        bucket({ agent: "Explore", model: "claude-haiku-5-5", turns: 3 }),
      ],
      [{ name: "Explore", model: "haiku" }],
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      agent: "Explore",
      configuredLabel: "Haiku 5.5",
      observedLabel: "Opus 4.8",
      turns: 12,
    });
  });

  it("ignores agents that have no configured model", () => {
    // "Inherit the conversation" cannot disagree with anything.
    expect(
      findDrift([bucket({ agent: "Plan", model: "claude-opus-4-8" })], [{ name: "Plan", model: null }]),
    ).toEqual([]);
  });

  it("ignores `model: inherit` — it names no model to contradict", () => {
    expect(
      findDrift([bucket({ agent: "Explore", model: "claude-opus-4-8", turns: 9 })], [
        { name: "Explore", model: "inherit" },
      ]),
    ).toEqual([]);
  });

  it("ignores rows the budget lock overrides", () => {
    // With the lock on every run uses the forced model; the row's own setting is not
    // supposed to apply, so a mismatch is the lock working, not the setting failing.
    expect(
      findDrift([bucket({ agent: "Explore", model: "claude-opus-4-8", turns: 9 })], [
        { name: "Explore", model: "haiku", overriddenByForce: true },
      ]),
    ).toEqual([]);
  });

  it("ignores agents the dashboard has no setting for", () => {
    expect(
      findDrift([bucket({ agent: "workflow-subagent", model: "claude-fable-5-1" })], [
        { name: "Explore", model: "haiku" },
      ]),
    ).toEqual([]);
  });

  it("ignores turns that ran BEFORE the setting was changed", () => {
    // The bug this fixes: setting Code search to Haiku today made the banner fire
    // immediately, because the whole week behind it ran on Opus — under the old setting.
    // A warning at the exact moment you change something is how a canary loses its
    // credibility.
    const changedAt = Date.parse("2026-09-05T10:00:00Z");
    const findings = findDrift(
      [
        bucket({ day: "2026-09-03", agent: "Explore", model: "claude-opus-4-8", turns: 500 }),
        bucket({ day: "2026-09-05", agent: "Explore", model: "claude-opus-4-8", turns: 40 }),
      ],
      [{ name: "Explore", model: "haiku", configuredAtMs: changedAt }],
    );
    expect(findings).toEqual([]);
  });

  it("still fires for turns that ran after the change, and says since when", () => {
    const changedAt = Date.parse("2026-09-05T10:00:00Z");
    const findings = findDrift(
      [
        bucket({ day: "2026-09-04", agent: "Explore", model: "claude-opus-4-8", turns: 500 }),
        bucket({ day: "2026-09-07", agent: "Explore", model: "claude-opus-4-8", turns: 6 }),
      ],
      [{ name: "Explore", model: "haiku", configuredAtMs: changedAt }],
    );
    expect(findings).toHaveLength(1);
    // Only the turns after the change are counted — the 500 before it are not evidence.
    expect(findings[0]!.turns).toBe(6);
    expect(findings[0]!.since).toBe("2026-09-05");
  });

  it("falls back to the whole window when the change date is unknown", () => {
    const findings = findDrift(
      [bucket({ agent: "Explore", model: "claude-opus-4-8", turns: 3 })],
      [{ name: "Explore", model: "haiku", configuredAtMs: null }],
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.since).toBeNull();
  });

  it("ranks the worst offender first", () => {
    const findings = findDrift(
      [
        bucket({ agent: "Explore", model: "claude-opus-4-8", turns: 2 }),
        bucket({ agent: "Explore", model: "claude-fable-5-1", turns: 90 }),
      ],
      [{ name: "Explore", model: "haiku" }],
    );
    expect(findings.map((f) => f.observedLabel)).toEqual(["Fable 5.1", "Opus 4.8"]);
  });
});

describe("formatting", () => {
  it("never rounds a real cost down to nothing", () => {
    expect(formatCost(null)).toBe("—");
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(12.345)).toBe("$12.35");
    expect(formatCost(1234.5)).toBe("$1,235");
  });
});

describe("main agents vs helpers", () => {
  const main = (over: Partial<SpendBucket> = {}) =>
    bucket({ thread: "main", agent: "", model: "claude-opus-5-5", ...over });

  it("tells the three roles apart", () => {
    expect(roleOf(main())).toBe("main");
    expect(roleOf(bucket())).toBe("helper");
    expect(roleOf(bucket({ workflow: true }))).toBe("workflow");
  });

  it("keeps only helper turns for the Helpers page", () => {
    const all = [main({ output_tokens: 500 }), bucket({ output_tokens: 5 })];
    expect(helperBuckets(all)).toEqual([all[1]]);
  });

  it("summarises every role, in delegation order, even at zero", () => {
    const rows = summarizeByRole(
      [
        main({ turns: 2, input_tokens: 10, cache_read_tokens: 1_990, output_tokens: 300 }),
        bucket({ turns: 4, input_tokens: 100, cache_read_tokens: 100, output_tokens: 100 }),
      ],
      CARD,
    );
    expect(rows.map((r) => r.role)).toEqual(["main", "helper", "workflow"]);
    const [m, h, w] = rows;
    expect(m!.contextPerTurn).toBe(1_000);
    expect(m!.cacheReuse).toBeCloseTo(0.995);
    expect(h!.contextPerTurn).toBe(50);
    expect(h!.cacheReuse).toBe(0.5);
    expect(w!.turns).toBe(0);
    expect(w!.cacheReuse).toBeNull();
    expect(w!.cost).toBe(0);
  });

  it("never prices a role that ran on an unpriced model as a smaller figure", () => {
    const rows = summarizeByRole([main({ model: "claude-unknown-9", output_tokens: 10 })], CARD);
    expect(rows[0]!.cost).toBeNull();
  });

  it("splits each model's output between main agents and helpers", () => {
    const rows = splitByRole(
      [
        main({ model: "claude-opus-4-8", output_tokens: 300 }),
        bucket({ model: "claude-opus-4-8", output_tokens: 100 }),
        bucket({ model: "claude-opus-4-8", output_tokens: 100, workflow: true }),
        bucket({ model: "claude-haiku-4-5", output_tokens: 50 }),
      ],
      "model",
      CARD,
    );
    expect(rows.map((r) => r.label)).toEqual(["Opus 4.8", "Haiku 4.5"]);
    expect(rows[0]).toMatchObject({ mainOutput: 300, helperOutput: 200, helperShare: 0.4, turns: 3 });
    expect(rows[1]!.helperShare).toBe(1);
  });

  it("stacks the daily role series in delegation order, whatever their size", () => {
    const series = dailySeries(
      [main({ output_tokens: 1 }), bucket({ output_tokens: 900, workflow: true }), bucket({ output_tokens: 50 })],
      CARD,
      "output",
      "role",
    );
    expect(series.series.map((s) => s.key)).toEqual(["main", "helper", "workflow"]);
    expect(series.series.map((s) => s.label)).toEqual(["Main agents", "Helpers", "Workflow helpers"]);
  });

  it("breaks folders down by role, roles in order inside each bar", () => {
    const rows = breakdown(
      [
        bucket({ repo: "/r/a", repo_label: "a", output_tokens: 1_000_000, workflow: true }),
        main({ repo: "/r/a", repo_label: "a", output_tokens: 1_000 }),
      ],
      "repo",
      "role",
      CARD,
      "cost",
    );
    expect(rows[0]!.parts.map((p) => p.key)).toEqual(["main", "workflow"]);
    expect(rows[0]!.parts.map((p) => p.label)).toEqual(["Main agents", "Workflow helpers"]);
  });

  it("measures the bars in output tokens or in API cost", () => {
    const buckets = [
      bucket({ model: "claude-opus-4-8", output_tokens: 1_000_000 }),
      bucket({ model: "claude-haiku-4-5", output_tokens: 3_000_000 }),
    ];
    const tokens = breakdown(buckets, "repo", "model", CARD, "output")[0]!;
    expect(tokens.total).toBe(4_000_000);
    expect(tokens.parts.map((p) => [p.label, p.value])).toEqual([
      ["Haiku 4.5", 3_000_000],
      ["Opus 4.8", 1_000_000],
    ]);
    // At $25/M vs $5/M the order flips: the same bar reads differently in money.
    const cost = breakdown(buckets, "repo", "model", CARD, "cost")[0]!;
    expect(cost.parts.map((p) => [p.label, p.value])).toEqual([
      ["Opus 4.8", 25],
      ["Haiku 4.5", 15],
    ]);
  });

  it("never marks a token count as unpriced — only a cost can lack a price", () => {
    const rows = breakdown([bucket({ model: "claude-unknown-9", output_tokens: 7 })], "repo", "model", CARD, "output");
    expect(rows[0]!.parts[0]).toMatchObject({ value: 7, unpriced: false });
    const costRows = breakdown([bucket({ model: "claude-unknown-9", output_tokens: 7 })], "repo", "model", CARD, "cost");
    expect(costRows[0]!.parts[0]).toMatchObject({ value: 0, unpriced: true });
  });

  it("keeps modelsByRepo's shape for the Helpers page", () => {
    const rows = modelsByRepo([bucket({ output_tokens: 1_000_000 })], CARD);
    expect(rows[0]).toMatchObject({ repo: "/r/app", label: "app" });
    expect(rows[0]!.parts[0]!.key).toBe("claude-opus-4-8");
    expect(modelsByRepo([bucket({ output_tokens: 9 })], CARD, "output")[0]!.total).toBe(9);
  });

  it("formats shares without rounding a sliver onto its neighbour", () => {
    expect(formatShare(null)).toBe("—");
    expect(formatShare(0)).toBe("0%");
    expect(formatShare(0.004)).toBe("<1%");
    expect(formatShare(0.996)).toBe(">99%");
    expect(formatShare(1)).toBe("100%");
    expect(formatShare(0.426)).toBe("43%");
  });
});

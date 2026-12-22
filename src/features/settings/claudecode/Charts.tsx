// Inline SVG charts for the sub-agent spend dashboard.
//
// No charting library: three small charts on one settings page do not justify a dependency
// in an app whose stated first principle is speed, and the whole corpus folds to ~50
// buckets, so everything is computed client-side from one payload.
//
// ## Colour
//
// Series identity is the MODEL, and each model keeps its hue no matter what is filtered or
// how the rows sort — colour follows the entity, never its rank, so narrowing to one repo
// never repaints the survivors. The eight hues are the validated dark-mode categorical
// palette, checked against this app's own card surface (#15151b) rather than assumed:
// lightness band, chroma floor, CVD separation (worst adjacent ΔE 8.4), normal-vision
// floor (19.3) and 3:1 contrast all pass. A ninth model is never a generated hue — it
// folds into "Other".
//
// Every chart carries a legend and a hover tooltip, and the tables beside them are the
// table view, so identity is never colour-alone.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { pricingKeyForTranscriptModel } from "./spend";

/**
 * The categorical slots, in fixed order. Validated as a SET for the dark surface; the
 * ordering is the colourblind-safety mechanism, not decoration — do not re-order to make a
 * particular chart prettier without re-running the validator.
 */
const SERIES_HUES = [
  "#3987e5", // blue
  "#d95926", // orange
  "#199e70", // aqua
  "#c98500", // yellow
  "#d55181", // magenta
  "#008300", // green
  "#9085e9", // violet
  "#e66767", // red
] as const;

/** Anything past the eight slots. Neutral on purpose: "Other" is not an identity. */
const OTHER_HUE = "#6a6a76";

/**
 * Model → slot, assigned from a FIXED list rather than from the order a model happens to
 * appear in the data. Two consequences that matter: a model keeps its colour between the
 * charts and across sessions, and a filter that drops a model never shifts the others.
 */
const SLOT_ORDER = [
  "fable",
  // Fable 5.1 took this slot from Fable 5 when the `fable` alias moved on to Fable 5.2
  // (2.1.321): the most recent history outweighs Fable 5's, and ONE swap shifts no other hue.
  "claude-fable-5-1",
  "opus",
  // Opus 5.5 took this slot from Opus 4.8 when `opus` moved on to Opus 5.6 (2.1.354): three
  // months of Opus 5.5 history outweigh 4.8's, and swapping ONE slot shifts no other hue.
  "claude-opus-5-5",
  "sonnet",
  "haiku",
  // Opus 5 took this slot from Opus 4.7 when the `opus` alias moved on to Opus 5.5: a
  // month of Opus 5 history outweighs 4.7's, and swapping ONE slot shifts no other hue.
  "claude-opus-5",
  // Sonnet 5.5 took Sonnet 5's the same way when `sonnet` moved on to Sonnet 5.6 (2.1.354).
  "claude-sonnet-5-5",
];

/**
 * The hue for a model, from ANY spelling of its id.
 *
 * Normalises internally rather than trusting the caller: charts hold raw transcript ids
 * (`claude-fable-5-2`) while the slot list is keyed by pricing key (`fable`), and a
 * caller that forgets to convert gets the neutral "Other" grey — which looks like a
 * styling accident, not like a bug, so it survives review. Doing it here makes every call
 * site correct by construction.
 */
export function hueForSeries(modelId: string): string {
  const i = SLOT_ORDER.indexOf(pricingKeyForTranscriptModel(modelId));
  return i >= 0 && i < SERIES_HUES.length ? SERIES_HUES[i]! : OTHER_HUE;
}

/**
 * Role shades — main agent, helper, workflow helper.
 *
 * NEUTRAL on purpose, and not a gap in the palette: every categorical hue above already
 * means a MODEL on this page, so painting "main agents" blue would make the blue in the
 * next chart (Fable) read as the same thing. Roles are ordered by delegation depth, so they
 * get a lightness ramp instead — light for the agent you talk to, darker the further the
 * work was handed off. Checked against the card surface (#15151b): adjacent steps
 * ΔE ≥ 15 under every CVD simulation, every step ≥ 3:1 contrast. (The categorical
 * validator flags them as "gray" — that is the point: colour stays reserved for models.)
 */
const ROLE_HUES: Record<string, string> = {
  main: "#d9d9e1",
  helper: "#9898a5",
  workflow: "#6b6b78",
};

/** The shade for a role key (`main` / `helper` / `workflow`). */
export function hueForRole(role: string): string {
  return ROLE_HUES[role] ?? OTHER_HUE;
}

/**
 * Width of an element, tracked so the SVG can use real pixel coordinates (crisp text)
 * rather than being scaled by `preserveAspectRatio`.
 *
 * ⚠️ A CALLBACK ref, not a mount-time `useEffect`. These charts render an empty state
 * first — the spend query is still in flight — so the measured node does not exist on the
 * first render. An effect with `[]` deps would run once against a null ref, never observe
 * anything, and leave the chart permanently blank once the data arrived (the SVG is gated
 * on a non-zero width). A callback ref measures whenever the node attaches, which is
 * exactly the event we care about.
 */
function useElementWidth<T extends HTMLElement>() {
  const [width, setWidth] = useState(0);
  const observerRef = useRef<ResizeObserver | null>(null);
  const nodeRef = useRef<T | null>(null);

  const ref = useCallback((node: T | null) => {
    observerRef.current?.disconnect();
    nodeRef.current = node;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(node);
    observerRef.current = observer;
    setWidth(node.getBoundingClientRect().width);
  }, []);

  useEffect(() => () => observerRef.current?.disconnect(), []);
  return [ref, width, nodeRef] as const;
}

export interface Series {
  key: string;
  label: string;
  values: number[];
}

interface TooltipState {
  x: number;
  y: number;
  content: ReactNode;
}

function Tooltip({ state }: { state: TooltipState | null }) {
  if (!state) return null;
  return (
    <div className="cc-tip" style={{ left: state.x, top: state.y }} role="presentation">
      {state.content}
    </div>
  );
}

/**
 * Shared legend. Present whenever there are two or more series — identity must never rest
 * on colour alone.
 *
 * When `onToggle` is given the entries become filter buttons: hiding the big series is the
 * only way to see the small ones, because a model with a hundredth of the spend is a
 * hairline next to one that dominates. The chart rescales to what is left.
 */
export function ChartLegend({
  series,
  hidden,
  onToggle,
  hueFor = hueForSeries,
}: {
  series: Array<{ key: string; label: string }>;
  hidden?: ReadonlySet<string>;
  onToggle?: (key: string) => void;
  /** Series key → colour. Models by default; `hueForRole` for a chart split by role. */
  hueFor?: (key: string) => string;
}) {
  if (series.length < 2) return null;
  return (
    <ul className="cc-legend">
      {series.map((s) => {
        const off = hidden?.has(s.key) ?? false;
        const swatch = (
          <>
            <span
              className="cc-swatch"
              style={{ background: off ? "transparent" : hueFor(s.key) }}
              data-off={off ? "" : undefined}
              aria-hidden
            />
            {s.label}
          </>
        );
        return (
          <li key={s.key}>
            {onToggle ? (
              <button
                type="button"
                className="cc-legend-btn"
                data-off={off ? "" : undefined}
                aria-pressed={!off}
                onClick={() => onToggle(s.key)}
                title={off ? `Show ${s.label}` : `Hide ${s.label}`}
              >
                {swatch}
              </button>
            ) : (
              swatch
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Place a tooltip near the cursor without letting it leave the figure.
 *
 * Flips to the left of the pointer when it would otherwise run past the right edge — the
 * plain "cursor + 12px" placement puts the tooltip off-screen on the right-hand days,
 * which is exactly where a month-long chart is most often read.
 */
function tooltipPosition(
  clientX: number,
  clientY: number,
  box: DOMRect | undefined,
): { x: number; y: number } {
  const TIP_W = 172;
  const OFFSET = 12;
  if (!box) return { x: clientX + OFFSET, y: clientY - 8 };
  const local = clientX - box.left;
  const wouldOverflow = local + OFFSET + TIP_W > box.width;
  const x = wouldOverflow
    ? Math.max(0, local - OFFSET - TIP_W)
    : local + OFFSET;
  return { x, y: clientY - box.top - 8 };
}

// ---- Time series -----------------------------------------------------------

/** Sunday-first, matching `Date.getUTCDay()`. */
const WEEKDAY_INITIALS = ["S", "M", "T", "W", "T", "F", "S"] as const;

/** `2026-09-07` → `Mon 7 Sep` — a tooltip heading someone can place without counting. */
function longDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}

/**
 * Spend per day, stacked by model.
 *
 * BARS, not an area. An area chart of daily totals reads as a mountain range: the eye
 * follows the silhouette instead of comparing days, and picking out which peak is which
 * day means counting along the axis. Discrete days are discrete quantities, so they get
 * discrete marks — and a weekday initial under each one, with the date on Mondays, so the
 * reader can place themselves without counting.
 *
 * Days are continuous (see `continuousDays`), so a quiet stretch reads as quiet rather
 * than being compressed away.
 */
export function StackedBarsOverTime({
  days,
  series,
  height = 186,
  formatValue,
  title,
  hueFor = hueForSeries,
}: {
  days: string[];
  series: Series[];
  height?: number;
  formatValue: (n: number) => string;
  title: string;
  /** Series key → colour. Models by default; `hueForRole` for a chart split by role. */
  hueFor?: (key: string) => string;
}) {
  const [ref, width, node] = useElementWidth<HTMLElement>();
  const [tip, setTip] = useState<TooltipState | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  // Which models the reader switched off in the legend. Hiding the dominant model is the
  // only way to see a cheap one: at true scale a model with a hundredth of the spend is a
  // hairline on the baseline.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  const shown = useMemo(() => series.filter((s) => !hidden.has(s.key)), [series, hidden]);
  const totals = useMemo(
    () => days.map((_, i) => shown.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)),
    [days, shown],
  );

  const pad = { top: 10, right: 4, bottom: 28, left: 4 };
  const plotW = Math.max(0, width - pad.left - pad.right);
  const plotH = height - pad.top - pad.bottom;
  // Rescale to what is VISIBLE — that is what makes the toggles worth having.
  const max = Math.max(1, ...totals);

  const toggle = (key: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      // Never let the reader empty the chart: an all-off state just looks broken.
      return next.size >= series.length ? prev : next;
    });

  if (days.length === 0) return <EmptyChart title={title} />;

  const slot = plotW / Math.max(1, days.length);
  const barW = Math.max(2, Math.min(22, slot - 2)); // 2px gap between adjacent bars

  return (
    <figure className="cc-chart" ref={ref}>
      <figcaption className="cc-chart-title">{title}</figcaption>
      <div className="cc-plot" style={{ height }}>
        {width > 0 && (
          <svg width={width} height={height} role="img" aria-label={title}>
            <g transform={`translate(${pad.left},${pad.top})`}>
              <line x1={0} y1={plotH} x2={plotW} y2={plotH} className="cc-axis" />
              {days.map((day, i) => {
                const x = i * slot + (slot - barW) / 2;
                let cursor = 0;
                const segments = shown
                  .map((s) => ({ s, v: s.values[i] ?? 0 }))
                  .filter(({ v }) => v > 0);
                return (
                  <g key={day}>
                    {hover === i && (
                      <rect
                        x={i * slot}
                        y={-pad.top}
                        width={slot}
                        height={plotH + pad.top}
                        className="cc-barhover"
                      />
                    )}
                    {segments.map(({ s, v }, si) => {
                      const h = (v / max) * plotH;
                      const isTop = si === segments.length - 1;
                      // 2px surface gap between stacked segments, taken off the segment so
                      // the column's height still reads as the total.
                      const drawn = Math.max(1, h - (isTop ? 0 : 2));
                      const y = plotH - cursor - h;
                      cursor += h;
                      return (
                        <rect
                          key={s.key}
                          x={x}
                          y={y}
                          width={barW}
                          height={drawn}
                          // Round the data end only — the top of the column.
                          rx={isTop ? Math.min(4, barW / 2) : 0}
                          fill={hueFor(s.key)}
                        />
                      );
                    })}
                    {/* Hit target is the whole slot, not the bar. */}
                    <rect
                      x={i * slot}
                      y={-pad.top}
                      width={slot}
                      height={plotH + pad.top}
                      fill="transparent"
                      onMouseEnter={(e) => {
                        setHover(i);
                        setTip({
                          ...tooltipPosition(
                            e.clientX,
                            e.clientY,
                            node.current?.getBoundingClientRect(),
                          ),
                          content: (
                            <>
                              <div className="cc-tip-head">{longDay(day)}</div>
                              {segments
                                .slice()
                                .sort((a, b) => b.v - a.v)
                                .map(({ s, v }) => (
                                  <div key={s.key} className="cc-tip-row">
                                    <span
                                      className="cc-swatch"
                                      style={{ background: hueFor(s.key) }}
                                      aria-hidden
                                    />
                                    {s.label}
                                    <b>{formatValue(v)}</b>
                                  </div>
                                ))}
                              {segments.length === 0 && (
                                <div className="cc-tip-row">Nothing this day</div>
                              )}
                              {segments.length > 1 && (
                                <div className="cc-tip-row cc-tip-total">
                                  Total<b>{formatValue(totals[i] ?? 0)}</b>
                                </div>
                              )}
                            </>
                          ),
                        });
                      }}
                      onMouseLeave={() => {
                        setHover(null);
                        setTip(null);
                      }}
                    />
                  </g>
                );
              })}
            </g>
            {days.map((day, i) => {
              const d = new Date(`${day}T00:00:00Z`);
              const isMonday = d.getUTCDay() === 1;
              const isLast = i === days.length - 1;
              const cx = pad.left + i * slot + slot / 2;
              // When the days are packed tight, keep only the anchors rather than a smear
              // of unreadable letters.
              if (slot < 10 && !isMonday && !isLast) return null;
              return (
                <g key={day}>
                  <text x={cx} y={height - 15} textAnchor="middle" className="cc-tick">
                    {WEEKDAY_INITIALS[d.getUTCDay()]}
                  </text>
                  {(isMonday || isLast) && (
                    <text
                      x={cx}
                      y={height - 3}
                      textAnchor="middle"
                      className="cc-tick cc-tick-date"
                    >
                      {day.slice(8)}/{day.slice(5, 7)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
        <Tooltip state={tip} />
      </div>
      <ChartLegend series={series} hidden={hidden} onToggle={toggle} hueFor={hueFor} />
    </figure>
  );
}


// ---- Horizontal stacked bars ----------------------------------------------

export interface StackedBarRow {
  key: string;
  label: string;
  /** Full identity behind the label — a repository's absolute path. Shown on hover, so a
   *  truncated label never leaves the reader guessing which folder a row is. */
  detail?: string;
  total: number;
  /** `unpriced` parts have no price on the rate card: their `value` is a layout 0, and the
   *  chart must say "no price" rather than let the row read as free. */
  parts: Array<{ key: string; label: string; value: number; unpriced?: boolean }>;
}

/**
 * One bar per row (a repository, a role), split by model or role — answers "where does the
 * work go" and "what does it run on" in one figure instead of two charts showing the same
 * totals twice. Measured in whatever the caller passes: output tokens or API cost.
 *
 * Laid out in HTML rather than SVG. Folder names vary wildly in length, and the fixes that
 * matter for that — fading a label as it reaches its column, wrapping a long path in a
 * tooltip — are one CSS property each in HTML and a mask plus hand-built text wrapping in
 * SVG. Nothing here needs SVG's coordinate space: the bars are proportional widths.
 */
export function StackedBarChart({
  rows,
  formatValue,
  title,
  titleAction,
  emptyNote,
  hueFor = hueForSeries,
}: {
  rows: StackedBarRow[];
  formatValue: (n: number) => string;
  title: string;
  /** A control set beside the title — the tokens / API-cost switch (`MetricToggle`). */
  titleAction?: ReactNode;
  emptyNote?: string;
  /** Part key → colour. Models by default; `hueForRole` for bars split by role. */
  hueFor?: (key: string) => string;
}) {
  const [ref, , node] = useElementWidth<HTMLDivElement>();
  const [tip, setTip] = useState<TooltipState | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  const allSeries = useMemo(() => {
    const seen = new Map<string, string>();
    for (const row of rows) for (const p of row.parts) seen.set(p.key, p.label);
    return [...seen].map(([key, label]) => ({ key, label }));
  }, [rows]);

  // Same filter as the daily chart: hiding the dominant model is how a small one becomes
  // visible. Totals and bar widths follow what is shown.
  const shown = useMemo(
    () =>
      rows
        .map((r) => {
          const parts = r.parts.filter((p) => !hidden.has(p.key));
          const unpriced = parts.filter((p) => p.unpriced);
          return {
            ...r,
            parts,
            total: parts.reduce((n, p) => n + p.value, 0),
            unpricedLabels: unpriced.map((p) => p.label),
            allUnpriced: parts.length > 0 && unpriced.length === parts.length,
          };
        })
        .filter((r) => r.parts.length > 0)
        .sort((a, b) => b.total - a.total),
    [rows, hidden],
  );

  const toggle = (key: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next.size >= allSeries.length ? prev : next;
    });

  if (rows.length === 0) return <EmptyChart title={title} note={emptyNote} action={titleAction} />;

  const max = Math.max(1, ...shown.map((r) => r.total));
  // A row with unpriced models is a LOWER BOUND ("$12+"); one with nothing priced has no
  // figure at all. Either way it must never print as a plain total or as $0.
  const valueFor = (row: (typeof shown)[number]) =>
    row.allUnpriced
      ? "no price"
      : row.unpricedLabels.length > 0
        ? `${formatValue(row.total)}+`
        : formatValue(row.total);

  return (
    <figure className="cc-chart">
      <ChartTitle title={title} action={titleAction} />
      <div className="cc-plot cc-hplot" ref={ref}>
        {shown.map((row) => (
          <div className="cc-hrow" key={row.key}>
            {/* The label fades out as it reaches the divider instead of sliding under the
                bars. Names have no common length — some repos are one word, some are five
                — so the column cannot simply be widened to fit the worst case. */}
            <button
              type="button"
              className="cc-hlabel"
              onMouseEnter={(e) =>
                setTip({
                  ...tooltipPosition(
                    e.clientX,
                    e.clientY,
                    node.current?.getBoundingClientRect(),
                  ),
                  content: (
                    <>
                      <div className="cc-tip-head">{row.label}</div>
                      {row.detail && <div className="cc-tip-path">{row.detail}</div>}
                      {row.unpricedLabels.length > 0 && (
                        <div className="cc-tip-path">
                          No price for {row.unpricedLabels.join(", ")} — not counted in the
                          figure. Set one under Edit prices.
                        </div>
                      )}
                    </>
                  ),
                })
              }
              onMouseLeave={() => setTip(null)}
            >
              {row.label}
            </button>
            <div className="cc-hbar">
              {row.parts.map((part, pi) => {
                const pct = (part.value / max) * 100;
                if (pct <= 0) return null;
                return (
                  <span
                    key={part.key}
                    className="cc-hseg"
                    data-end={pi === row.parts.length - 1 ? "" : undefined}
                    style={{ width: `${pct}%`, background: hueFor(part.key) }}
                    onMouseEnter={(e) =>
                      setTip({
                        ...tooltipPosition(
                          e.clientX,
                          e.clientY,
                          node.current?.getBoundingClientRect(),
                        ),
                        content: (
                          <>
                            <div className="cc-tip-head">{row.label}</div>
                            <div className="cc-tip-row">
                              <span
                                className="cc-swatch"
                                style={{ background: hueFor(part.key) }}
                                aria-hidden
                              />
                              {part.label}
                              <b>{formatValue(part.value)}</b>
                            </div>
                            <div className="cc-tip-row cc-tip-total">
                              Total<b>{valueFor(row)}</b>
                            </div>
                          </>
                        ),
                      })
                    }
                    onMouseLeave={() => setTip(null)}
                  />
                );
              })}
            </div>
            <span className="cc-hvalue">{valueFor(row)}</span>
          </div>
        ))}
        <Tooltip state={tip} />
      </div>
      <ChartLegend series={allSeries} hidden={hidden} onToggle={toggle} hueFor={hueFor} />
    </figure>
  );
}

/** A chart's caption, with an optional control beside it. */
function ChartTitle({ title, action }: { title: string; action?: ReactNode }) {
  if (!action) return <figcaption className="cc-chart-title">{title}</figcaption>;
  return (
    <figcaption className="cc-chart-title cc-chart-title-row">
      <span>{title}</span>
      {action}
    </figcaption>
  );
}

/**
 * The small switch beside a bar chart's title: output tokens (the default — the volume of
 * work, readable without a price list) or API cost (each token weighed by its model's rate).
 */
export function MetricToggle({
  value,
  onChange,
}: {
  value: "output" | "cost";
  onChange: (value: "output" | "cost") => void;
}) {
  return (
    <span className="cc-seg cc-seg-xs" role="group" aria-label="Measure in">
      {(["output", "cost"] as const).map((m) => (
        <button
          key={m}
          type="button"
          data-on={value === m ? "" : undefined}
          aria-pressed={value === m}
          onClick={() => onChange(m)}
        >
          {m === "output" ? "Tokens" : "API cost"}
        </button>
      ))}
    </span>
  );
}

function EmptyChart({ title, note, action }: { title: string; note?: string; action?: ReactNode }) {
  return (
    <figure className="cc-chart">
      <ChartTitle title={title} action={action} />
      <p className="cc-empty">{note ?? "Nothing in this range yet."}</p>
    </figure>
  );
}

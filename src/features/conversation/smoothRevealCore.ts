// The pacing of the smoothed thread (pure, pinned by tests). Claude Code streams its text in
// bursts — a few deltas, a pause, a burst — and a reply's text can also land as one block. The
// thread reveals what arrived at a steady pace instead: a floor speed, plus a catch-up term
// proportional to what is still hidden, so the lag stays small under steady streaming (a few
// characters) and a whole paragraph landing at once types out fast, then eases in. The SPEED
// itself eases too (a burst ramps the pace up over a fraction of a second, never in one frame),
// and is capped: the thread rises with the text, so a sudden sprint of text is a sudden lurch.

import type { SessionEntry } from "../../store/types";

/** Characters per second the reveal never goes below while something is hidden. */
export const REVEAL_BASE_CPS = 55;
/** Catch-up gain (1/s): the hidden backlog drains with a ~0.38 s time constant. */
export const REVEAL_GAIN = 2.6;
/** The fastest the text ever types (characters per second). */
export const REVEAL_MAX_CPS = 1400;
/** How fast the pace climbs to a faster target (ms) — and falls back (ms). */
const PACE_UP_MS = 260;
const PACE_DOWN_MS = 120;

export interface RevealPace {
  shown: number;
  /** Current pace, characters per second. */
  cps: number;
}

/** One frame of the reveal: `dtMs` later, from `p` towards `target`. Pure. */
export function revealStep(p: RevealPace, target: number, dtMs: number): RevealPace {
  if (p.shown >= target) return { shown: target, cps: 0 };
  const backlog = target - p.shown;
  const want = Math.min(REVEAL_MAX_CPS, REVEAL_BASE_CPS + backlog * REVEAL_GAIN);
  const tau = want > p.cps ? PACE_UP_MS : PACE_DOWN_MS;
  const cps = Math.max(REVEAL_BASE_CPS, p.cps + (want - p.cps) * (1 - Math.exp(-dtMs / tau)));
  return { shown: Math.min(target, p.shown + Math.max(0.5, (cps * dtMs) / 1000)), cps };
}

/** Stiffness of the thread's rise (rad/s): content that grows under a followed bottom is first
 *  shown where it was, then a critically damped spring brings it into place — it starts from
 *  rest and slows into place (no instant speed, no overshoot), a one-line rise settles in
 *  ~0.5 s, and a steady stream rises at the text's own pace a few pixels behind. */
export const RISE_OMEGA = 9;

export interface Rise {
  /** How far (px) the thread is still drawn below its place; >= 0. */
  offset: number;
  /** Its speed (px/s); <= 0 — the thread only ever moves up. */
  vel: number;
}

/** One frame (`dtMs`) of the rise. Exact critically damped step, clamped so the thread never
 *  moves down and never passes its place; snaps to rest under half a pixel. Pure. */
export function riseStep(r: Rise, dtMs: number, omega = RISE_OMEGA): Rise {
  if (r.offset <= 0) return { offset: 0, vel: 0 };
  const t = dtMs / 1000;
  const e = Math.exp(-omega * t);
  const c = r.vel + omega * r.offset;
  const offset = Math.min(r.offset, (r.offset + c * t) * e);
  const vel = Math.min(0, (r.vel - omega * c * t) * e);
  if (offset < 0.5) return { offset: 0, vel: 0 };
  return { offset, vel };
}

/**
 * A last line that is nothing yet on its own but turns into structure when its next character
 * lands — a list / heading / quote marker with no words, a rule or setext underline, a bare
 * fence opener, a table's delimiter row. Rendered as it stands it flips the line above between a
 * paragraph and a heading, or a row between prose and a table: a height that goes up, then down.
 * Tested on the line without its trailing whitespace, anchored at both ends, and no two of its
 * quantifiers can match the same characters — so a crafted line costs linear time, not quadratic.
 */
const PENDING_LINE = /^\s{0,3}(?:[-=*_+]+|#{1,6}|>|\d{1,9}[.)]?|`{1,2}|```[^`]*|~{1,2}|~~~[^~]*|\|[|:\- \t]*)$/;
/** No marker still deciding what it is is this long: a longer last line is never tested. */
const PENDING_LINE_MAX = 200;
/** A line opening a fenced code block (the fence run itself is group 1). */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
/** A line that is only a fence run — what can close a block. */
const FENCE_ONLY = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * One pass over the lines: the fence of the code block still open at the end (null when none),
 * and where the last paragraph starts — after the last blank line or the last closed code block
 * (a fenced block ends the paragraph before it; what it holds is never prose).
 */
function scanBlocks(text: string): { openFence: string | null; paraStart: number } {
  let fence: string | null = null;
  let paraStart = 0;
  let pos = 0;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    const line = text.slice(pos, nl < 0 ? text.length : nl);
    const next = nl < 0 ? text.length : nl + 1;
    if (fence) {
      const m = FENCE_ONLY.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) {
        fence = null;
        paraStart = next;
      }
    } else {
      const m = FENCE_OPEN.exec(line);
      // A backtick fence's info string holds no backtick: "```js```" is inline code, not a fence.
      if (m && !(m[1][0] === "`" && line.indexOf("`", m[0].length) >= 0)) fence = m[1];
      // A blank line ends the paragraph (the text's own last line is not one: it is still being written).
      else if (nl >= 0 && !line.trim()) paraStart = next;
    }
    if (nl < 0) return { openFence: fence, paraStart };
    pos = next;
  }
}

/** Is position `i` of a line inside inline code (an odd number of backticks before it)? */
function inInlineCode(line: string, i: number): boolean {
  let ticks = 0;
  for (let j = line.indexOf("`"); j >= 0 && j < i; j = line.indexOf("`", j + 1)) ticks++;
  return ticks % 2 === 1;
}

/** A link being written on the last line shows as its words alone: "[label](https://exa" and
 *  "[the do" become "label" and "the do". Index scans only — linear in the line. */
function collapsePartialLink(text: string): string {
  const ls = text.lastIndexOf("\n") + 1;
  let line = text.slice(ls);
  const unwrap = (ob: number, end: number, cut: number) => {
    const start = ob > 0 && line[ob - 1] === "!" ? ob - 1 : ob;
    line = line.slice(0, start) + line.slice(ob + 1, end) + line.slice(cut);
  };
  // "[label](partial-url" — the url still has no ")" and no space.
  const p = line.lastIndexOf("](");
  if (p > 0 && !/[)\s]/.test(line.slice(p + 2))) {
    const ob = line.indexOf("[", line.lastIndexOf("]", p - 1) + 1);
    if (ob >= 0 && ob < p && !inInlineCode(line, ob)) unwrap(ob, p, line.length);
  }
  // "[label" — no "]" after it yet.
  const ob = line.indexOf("[", line.lastIndexOf("]") + 1);
  if (ob >= 0 && !inInlineCode(line, ob)) unwrap(ob, line.length, line.length);
  return text.slice(0, ls) + line;
}

/**
 * A paragraph's prose with its inline code taken out (a span opens on a run of N backticks and
 * closes on the next run of exactly N), and the run of the span still open at its end, if any.
 * Each character is visited a bounded number of times.
 */
function proseOutsideCode(para: string): { prose: string; openRun: string } {
  let prose = "";
  let i = 0;
  for (;;) {
    const j = para.indexOf("`", i);
    if (j < 0) return { prose: prose + para.slice(i), openRun: "" };
    prose += para.slice(i, j);
    let k = j;
    while (para[k] === "`") k++;
    const n = k - j;
    let close = -1;
    for (let q = para.indexOf("`", k); q >= 0; q = para.indexOf("`", q)) {
      let r = q;
      while (para[r] === "`") r++;
      if (r - q === n) {
        close = r;
        break;
      }
      q = r;
    }
    if (close < 0) return { prose, openRun: para.slice(j, k) };
    i = close;
  }
}

/** Non-overlapping `**` in a string. */
function countBold(s: string): number {
  let n = 0;
  for (let i = s.indexOf("**"); i >= 0; i = s.indexOf("**", i + 2)) n++;
  return n;
}

/**
 * Markdown that is still being written, made safe to render as it stands — so what is on screen
 * only ever GROWS (a height that dips and recovers is what makes a pinned thread bob):
 *  - a last line still deciding what it is (see PENDING_LINE) waits for its next character;
 *  - an open code fence is closed (the code shows as code while it streams, rather than as prose
 *    until the fence ends);
 *  - a link being written shows as its words alone, never "[label](https://…" growing and then
 *    collapsing to "label";
 *  - an unclosed inline code span or `**` in the last paragraph is closed, so its words do not
 *    flash between literal marks and code / bold. What sits INSIDE code is never counted (a glob
 *    `src/**`, `**kwargs`, `2**10`), and nothing is appended to a paragraph a code block ended.
 * Linear in the text, whatever it holds (it runs on every frame of a reveal). Pure.
 */
export function safePartial(text: string): string {
  const nl = text.lastIndexOf("\n");
  const last = text.slice(nl + 1);
  if (last.length <= PENDING_LINE_MAX && PENDING_LINE.test(last.trimEnd())) text = text.slice(0, nl + 1);
  const { openFence, paraStart } = scanBlocks(text);
  if (openFence) return text + (text.endsWith("\n") ? "" : "\n") + openFence;
  let out = collapsePartialLink(text);
  const { prose, openRun } = proseOutsideCode(out.slice(paraStart));
  if (openRun) out += openRun;
  if (countBold(prose) % 2 === 1) {
    // Against the last word: a closer after a line break or a space is no closer.
    const body = out.trimEnd();
    out = body + "**" + out.slice(body.length);
  }
  return out;
}

/** One frame (`dtMs`) of a block OPENING to its height: the rise's spring (riseStep, with the
 *  block's own stiffness) whose closing speed is capped at `maxPxS` — a tall block landing in one
 *  burst still opens at a reading pace. Pure. */
export function openStep(r: Rise, dtMs: number, omega: number, maxPxS: number): Rise {
  const next = riseStep(r, dtMs, omega);
  const most = (maxPxS * dtMs) / 1000;
  if (r.offset - next.offset <= most) return next;
  const offset = r.offset - most;
  return offset < 0.5 ? { offset: 0, vel: 0 } : { offset, vel: -maxPxS };
}

// ---- the pieces of a text that may be cut -----------------------------------------------------

interface GraphemeSegmenter {
  segment(input: string): Iterable<{ index: number; segment: string }>;
}
let segmenter: GraphemeSegmenter | null | undefined;
function graphemes(): GraphemeSegmenter | null {
  if (segmenter === undefined) {
    const Ctor = (Intl as unknown as {
      Segmenter?: new (locale?: string, options?: { granularity: "grapheme" }) => GraphemeSegmenter;
    }).Segmenter;
    segmenter = Ctor ? new Ctor(undefined, { granularity: "grapheme" }) : null;
  }
  return segmenter;
}
/** How far back from a cut an anchor (see isAnchor) is looked for, and — when none is that near —
 *  how far back segmenting starts anyway: far longer than any real character cluster (a family
 *  emoji is 11 code units). Both keep the cost per frame flat however long the text. */
const ANCHOR_REACH = 128;
const CLUSTER_WINDOW = 48;

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** Does a regional indicator (U+1F1E6–U+1F1FF, half of a flag) end just before `i`? */
const regionalIndicatorBefore = (text: string, i: number) => {
  const lo = text.charCodeAt(i - 1);
  return i >= 2 && text.charCodeAt(i - 2) === 0xd83c && lo >= 0xdde6 && lo <= 0xddff;
};

/**
 * Does a character cluster certainly start at `i`, whatever comes before — so the text can be
 * segmented from `i` as if it began there? At either end of the text; after a line feed (it ends
 * every cluster); between two ASCII characters other than CR LF (no rule keeps two of them
 * together, and none of the rules that look back — an emoji sequence, a run of flags, an Indic
 * conjunct — looks back across one).
 */
function isAnchor(text: string, i: number): boolean {
  if (i <= 0 || i >= text.length) return true;
  const a = text.charCodeAt(i - 1);
  if (a === 0x0a) return true;
  const b = text.charCodeAt(i);
  return a < 0x80 && b < 0x80 && !(a === 0x0d && b === 0x0a);
}

/**
 * Where to start segmenting to find the cluster around `n`: the nearest anchor before it. With
 * none near (a long run of CJK, of emoji, of flags), CLUSTER_WINDOW back — on a whole code point,
 * and at an even count into a run of regional indicators: a flag is a pair of them, paired from
 * the run's start, so a window starting mid-flag would pair every flag after it wrongly.
 */
function windowStart(text: string, n: number): number {
  for (let i = n - 1, stop = Math.max(0, n - ANCHOR_REACH); i >= stop; i--) if (isAnchor(text, i)) return i;
  let from = n - CLUSTER_WINDOW;
  if (isLowSurrogate(text.charCodeAt(from)) && isHighSurrogate(text.charCodeAt(from - 1))) from--;
  let before = 0;
  for (let i = from; regionalIndicatorBefore(text, i); i -= 2) before++;
  return before % 2 === 1 ? from - 2 : from;
}

/**
 * Where to cut `text` to show about `n` of its code units: never between the two halves of a
 * surrogate pair (a lone half draws as a replacement glyph), nor inside one visible character
 * made of several (an emoji sequence, a flag — in a run of flags too —, a letter and its accent):
 * the cut moves back to its start. Never past `n`, and never smaller for a larger `n`. Plain
 * text costs nothing (a cut between two ASCII characters is taken as it is); near anything else,
 * a few dozen code units are segmented. Pure.
 */
export function graphemeCut(text: string, n: number): number {
  if (n <= 0) return 0;
  if (n >= text.length) return text.length;
  const seg = graphemes();
  if (!seg) return isHighSurrogate(text.charCodeAt(n - 1)) ? n - 1 : n;
  for (;;) {
    if (isAnchor(text, n)) return n;
    const from = windowStart(text, n);
    // Whether a cluster starts at a place depends on what precedes it and on the code point
    // there, never on what follows: the window ends just past the code point at `n`.
    let cut = from;
    for (const s of seg.segment(text.slice(from, Math.min(text.length, n + 2)))) {
      if (from + s.index > n) break;
      cut = from + s.index;
    }
    // A window with no anchor at its start may begin inside the very cluster `n` is in: that
    // cluster starts where the one around the window's start does.
    if (cut > from || isAnchor(text, from)) return cut;
    n = from;
  }
}

/**
 * The cut a reveal shows once `k` code units of `text` are due (see graphemeCut), when the first
 * `shown` were already on screen: never back past those. A character drawn whole that the next
 * delta extends — a skin tone, a variation selector, the rest of a family or of a flag, an accent
 * — stays as it was drawn until its whole cluster is due, instead of vanishing for a few frames.
 * `shown` is always whole code points (an earlier cut, or a whole text: see keptCut), so this
 * never shows half a surrogate pair either. Pure.
 */
export function revealCut(text: string, k: number, shown: number): number {
  const cut = graphemeCut(text, k);
  return shown > cut && shown <= k ? shown : cut;
}

/** What still holds of a cut `shown` code units into the text `prev` once the text is `next`:
 *  all of it while it is still the start of `next`, else nothing (another text). Pure. */
export function keptCut(prev: string, next: string, shown: number): number {
  return shown > 0 && shown <= prev.length && shown <= next.length && next.startsWith(prev.slice(0, shown)) ? shown : 0;
}

// ---- which reveal a text continues (see smoothReveal) -----------------------------------------

type ThreadShape = Pick<SessionEntry, "timeline" | "turns" | "subThreads">;

/** The block a live tail is typing: its turn, and the index the block takes once finalized. */
export interface BlockRef {
  turn: string;
  block: number;
}

export interface RevealSource {
  text: string;
  /** Set when a live tail made it: the block that tail was typing. */
  tail: BlockRef | null;
}

/**
 * The reveal a text carries on from, newest first — or none. Only two things qualify:
 *  - the very same text (the finalized copy of a tail may differ from it by trailing whitespace):
 *    a block mounted again (a fold re-opened, a clean-output toggle) carries on where it was;
 *  - a live tail's reveal that the new text extends, when `sameBlock` confirms the new text IS the
 *    block that tail was typing (it finalized, or the tail was mounted again).
 * A live tail's reveal is carried on by its own block only — even by the very same text: a tail
 * that moved on to a next block opening with the words it last showed (a replayed batch) must
 * type that block from its start, not show it at once. Never a different message that merely
 * opens with the same words. Pure.
 */
export function findReveal<R extends RevealSource>(
  list: readonly R[],
  text: string,
  sameBlock: (at: BlockRef) => boolean,
): R | undefined {
  const want = text.trimEnd();
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    const had = r.text.trimEnd();
    if (!r.tail) {
      if (had === want) return r;
    } else if ((had === want || (had.length > 0 && want.startsWith(had))) && sameBlock(r.tail)) return r;
  }
  return undefined;
}

/** The block a live tail with this text is typing, or null (a turn's `streamingText`). */
export function streamingBlockOf(entry: ThreadShape, text: string): BlockRef | null {
  const at = (id: string | undefined): BlockRef | null => {
    const t = id ? entry.turns[id] : undefined;
    return t && t.role === "assistant" && t.streamingText === text ? { turn: t.id, block: t.blocks.length } : null;
  };
  for (let i = entry.timeline.length - 1; i >= 0; i--) {
    const it = entry.timeline[i];
    const hit = it.kind === "turn" ? at(it.id) : null;
    if (hit) return hit;
  }
  for (const ids of Object.values(entry.subThreads)) {
    const hit = at(ids[ids.length - 1]);
    if (hit) return hit;
  }
  return null;
}

/** Is `text` the block a live tail was typing at `at`? While streaming: that tail, still
 *  unfinalized; once finalized: the first text block from that index on. Pure. */
export function isSameBlock(entry: ThreadShape, at: BlockRef, text: string, streaming: boolean): boolean {
  const turn = entry.turns[at.turn];
  if (!turn) return false;
  for (let i = at.block; i < turn.blocks.length; i++) {
    const b = turn.blocks[i];
    if (b.type === "text") return !streaming && b.text.trimEnd() === text.trimEnd();
  }
  return streaming && turn.streamingText === text;
}

/**
 * Is the live tail at `at` still typing that very block, and is `text` what it holds now? Its
 * turn still streams `text`, and has finalized no block since (a finalized block clears the
 * turn's buffer, so the text after it is the NEXT block's, whatever words it opens with) — the
 * same answer as `streamingBlockOf(entry, text)` equal to `at`, without searching the thread
 * (asked on every change of a tail's text), and never fooled by another turn streaming the same
 * words. Pure.
 */
export function stillTyping(entry: ThreadShape, at: BlockRef, text: string): boolean {
  const turn = entry.turns[at.turn];
  return !!turn && turn.role === "assistant" && turn.streamingText === text && turn.blocks.length === at.block;
}

/**
 * The live tail at `at` held `prev` and now holds `next`: is it still typing that same block?
 *  - Its turn must still stream `next` with no block finalized since (see stillTyping).
 *  - And `next` must be what one block's buffer becomes: the same text, more of it, or a start of
 *    it typed again (a replay). Other words are another block — a replay can clear the buffer
 *    without finalizing a block (see below), so the block count alone cannot tell.
 *  - A start typed again, when what the tail held is the start of a block its turn already
 *    holds, is no restart: the tail was a replay typing that history again, and the store
 *    clears such a buffer without finalizing a block, so the next block — which may open with
 *    the same words — looks just like it. It starts over.
 * Pure.
 */
export function typesOn(entry: ThreadShape, at: BlockRef, prev: string, next: string): boolean {
  if (!stillTyping(entry, at, next)) return false;
  const had = prev.trimEnd();
  if (next.startsWith(had)) return true; // the same text, or more of it
  if (!prev.startsWith(next)) return false; // other words: another block
  const held = entry.turns[at.turn].blocks;
  return !held.some((b) => b.type === "text" && b.text.startsWith(had));
}

/** The main thread's current run: the run since the user's last prompt (a message injected
 *  mid-run does not start one). */
export interface CurrentRun {
  /** The prompt that opened it ("" when the thread holds none). */
  start: string;
  /** Its newest text, or null when it has none yet. */
  newest: string | null;
}

/**
 * The main thread's current run (see {@link CurrentRun}). Only its newest text can be a block
 * arriving live as a whole: everything older already arrived, and shows at once when it mounts
 * later (a fold opened, a clean-output toggle, a layout switch). Pure.
 */
export function currentRun(entry: ThreadShape): CurrentRun {
  let newest: string | null = null;
  for (let i = entry.timeline.length - 1; i >= 0; i--) {
    const it = entry.timeline[i];
    if (it.kind !== "turn") continue;
    const t = entry.turns[it.id];
    if (!t || t.parentToolUseId !== null) continue;
    if (t.role === "user") {
      if (t.injectedMidTurn) continue;
      return { start: t.id, newest };
    }
    if (newest != null) continue;
    for (let j = t.blocks.length - 1; j >= 0; j--) {
      const b = t.blocks[j];
      if (b.type === "text" && b.text) {
        newest = b.text;
        break;
      }
    }
  }
  return { start: "", newest };
}

/** The newest text of the main thread's current run, or null (see {@link currentRun}). Pure. */
export function newestRunText(entry: ThreadShape): string | null {
  return currentRun(entry).newest;
}

/** How long after a send, or after the agent stopped, what mounts still counts as arriving. */
export const LIVE_ARRIVAL_MS = 2000;

/** Is a run under way, or did one just start (a send) or end? Elapsed times in ms, null = never. */
export function runIsLive(busy: boolean, sinceEndMs: number | null, sinceSendMs: number | null): boolean {
  const recent = (ms: number | null) => ms != null && ms >= 0 && ms < LIVE_ARRIVAL_MS;
  return busy || recent(sinceEndMs) || recent(sinceSendMs);
}

/**
 * Does a text mounting now start hidden, to be revealed? Only what arrives during the CURRENT
 * run, once the thread has settled: a live tail, or the run's newest text landing whole — the
 * first time it does (`shownBefore`: it was already on screen, and mounts again because it moved
 * between the clear zone and the work, or a display switched). History that mounts later shows at
 * once — and so does whatever mounts with a region the user just opened (`quiet`: a fold, a
 * sub-agent transcript), a live tail included: it shows as far as it has got and types on from
 * there. Pure.
 */
export function revealStartsHidden(
  o: {
    enabled: boolean;
    settled: boolean;
    streaming: boolean;
    runLive: boolean;
    newestText: string | null;
    quiet?: boolean;
    shownBefore?: boolean;
  },
  text: string,
): boolean {
  if (!o.enabled || !o.settled || o.quiet) return false;
  if (o.streaming) return true;
  return o.runLive && !o.shownBefore && o.newestText != null && o.newestText.trimEnd() === text.trimEnd();
}

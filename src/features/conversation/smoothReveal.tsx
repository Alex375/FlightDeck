// The smoothed live thread (Settings → Display → Thread → "Smooth streaming"):
//   - <SmoothMarkdown> reveals a text at a steady pace (see smoothRevealCore) — the block a live
//     tail becomes once finalized carries on from where the tail had got to, so the hand-off
//     never jumps;
//   - useEnterFlag() marks an element that arrived live, so CSS can fade it in.
// Only what arrives DURING THE CURRENT RUN, after the thread has settled on screen, animates:
// opening a conversation shows its history at once (the scroll restore says when it has settled
// — see useStickToBottom), and so does history that mounts later — a Work fold opened, the
// clean-output display toggled, a sub-agent transcript expanded — even mid-run: those mount
// inside a <QuietMount>, whose content arrives with it rather than live. A text already on
// screen that mounts again (it moved between a round's clear zone and its work) shows whole too.
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useDisplay } from "../../store/display";
import { useConversationStore } from "../../store/conversationStore";
import type { SessionEntry } from "../../store/types";
import { motionAllowed } from "../../ui/motion";
import { StreamMarkdown } from "./StreamMarkdown";
import {
  currentRun,
  findReveal,
  isSameBlock,
  keptCut,
  openStep,
  revealCut,
  revealStartsHidden,
  revealStep,
  runIsLive,
  streamingBlockOf,
  typesOn,
  type BlockRef,
  type CurrentRun,
} from "./smoothRevealCore";

/**
 * How far one mounted text has been revealed. Each mounted SmoothMarkdown owns its own: a text
 * that carries on from another (a finalized block from its live tail, a block mounted again)
 * starts from a COPY of that one's progress, so two mounted texts never share — and never
 * overwrite — one reveal.
 */
interface Reveal {
  text: string;
  /** Set when a live tail made it: the block that tail is typing — the only block it reveals
   *  (see holds), and the one a finalized block carries on from (see findReveal). */
  tail: BlockRef | null;
  /** Kept in the thread's list, where a later mount can carry on from it: a live tail, a text
   *  that arrived live, or one carrying on from such. History never is: mounting again it shows
   *  whole anyway (the run's newest text through ThreadReveals.shown), and a fold full of it
   *  would push out of the list the live tail a finalized block has to find. */
  listed: boolean;
  /** The listed reveal this one carries on from — it takes that one's place in the list. */
  from: Reveal | null;
  /** Set when it mounted as the newest text of its run: that run (see ThreadReveals.shown). */
  newestOf: string | null;
  /** The height (px) its block has opened to so far — the block it becomes once finalized
   *  carries on opening from there (-1 = never measured). */
  boxH: number;
  shown: number;
  /** Where the text was last cut for the screen (code units, whole characters): the cut never
   *  goes back past it while that much is still the start of the text (see revealCut). */
  cut: number;
  /** Current reveal pace (characters/s) — eased, see revealStep. */
  cps: number;
  subs: Set<() => void>;
}

interface ThreadReveals {
  /** When the thread's history finished landing on screen; null until then (nothing animates). */
  settledAt: number | null;
  /** When the user last sent from this thread (performance.now()); null = not since it mounted. */
  sentAt: number | null;
  /** Recent live reveals, newest last — a finalized block finds the live tail it continues here. */
  list: Reveal[];
  /**
   * The texts that have mounted as the newest of the current run (`run`: the prompt that opened
   * it, see currentRun), trimmed. Such a text mounting again — it moved between the clear zone
   * and the work, the display switched — was already on screen: it shows whole, never typed out
   * again. Kept apart from `list` (where history never goes, and which a busy run can overflow),
   * and one run's worth only: a new run starts it over.
   */
  shown: { run: string | null; texts: Set<string> };
}

const threads = new Map<string, ThreadReveals>();
const MAX_REVEALS = 40;

function thread(session: string): ThreadReveals {
  let t = threads.get(session);
  if (!t) {
    t = { settledAt: null, sentAt: null, list: [], shown: { run: null, texts: new Set() } };
    threads.set(session, t);
  }
  return t;
}

/** A thread (re)mounted on this conversation: its history is landing — animate nothing yet, and
 *  carry nothing on from a reveal an earlier mount left half-way. */
export function noteThreadMount(session: string): void {
  const t = thread(session);
  t.settledAt = null;
  t.list = [];
  t.shown = { run: null, texts: new Set() };
}

/** The user just sent from this thread: what lands in the next moments (their message, the
 *  working line) arrives live, even before the agent reports itself busy. */
export function noteThreadSend(session: string): void {
  thread(session).sentAt = performance.now();
}

/** The thread's history has landed and its scroll position is settled: from now on, what
 *  arrives is live. Idempotent. */
export function noteThreadSettled(session: string): void {
  const t = thread(session);
  if (t.settledAt == null) t.settledAt = performance.now();
}

const smoothOn = () => useDisplay.getState().smoothStreaming;

// ---- regions whose content mounts on a user action --------------------------------------------
/** One {@link QuietMount} and the regions around it. */
interface QuietScope {
  /** True while the region is mounting content the user brought up (until that commit lands). */
  quiet: { current: boolean };
  outer: QuietScope | null;
}
const QuietRegion = createContext<QuietScope | null>(null);

/** Is something around this point mounting content the user just brought up? */
function isQuiet(scope: QuietScope | null): boolean {
  for (let s = scope; s; s = s.outer) if (s.quiet.current) return true;
  return false;
}

/**
 * A region whose content can mount at once on a user action, mid-run included: a Work fold or a
 * run opened, a sub-agent transcript expanded, the clean-output display or the thread layout
 * switched. What mounts in the same commit as the region (or as an `epoch` change) was already
 * there — no entrance (useEnterFlag), no reveal (SmoothMarkdown); what arrives into it in later
 * commits is live like anywhere else. Read once, when an element mounts.
 */
export function QuietMount({
  children,
  quietOnMount = true,
  epoch,
}: {
  children: ReactNode;
  /** False when the region's own mount is not the user's doing (it arrives along with its
   *  host): what mounts with it then judges for itself, as if the region were not there. */
  quietOnMount?: boolean;
  /** The region goes quiet again for the render in which it changes: a switch that rebuilds
   *  the region's content in place. */
  epoch?: unknown;
}) {
  const outer = useContext(QuietRegion);
  const quiet = useRef(quietOnMount);
  const seen = useRef(epoch);
  if (!Object.is(seen.current, epoch)) {
    seen.current = epoch;
    quiet.current = true;
  }
  const scope = useRef<QuietScope | null>(null);
  if (!scope.current || scope.current.outer !== outer) scope.current = { quiet, outer };
  // Once what it mounted is committed, whatever mounts in it next arrives.
  useLayoutEffect(() => {
    quiet.current = false;
  });
  return <QuietRegion.Provider value={scope.current}>{children}</QuietRegion.Provider>;
}

/** True during a component's first render only — for a host that hands {@link QuietMount} its
 *  `quietOnMount`: a body mounting along with its host is no user action, one opened later is. */
export function useMountingRender(): boolean {
  const mounting = useRef(true);
  useLayoutEffect(() => {
    mounting.current = false;
  }, []);
  return mounting.current;
}

/** Is a run of this conversation under way — or did one just start (a send) or end? */
function liveNow(session: string, entry: SessionEntry | undefined): boolean {
  const sentAt = thread(session).sentAt;
  return runIsLive(
    !!entry?.state?.busy,
    entry?.lastTurnEndedAt != null ? Date.now() - entry.lastTurnEndedAt : null,
    sentAt != null ? performance.now() - sentAt : null,
  );
}

/** currentRun, once per version of a conversation's entry (a history landing mounts every text
 *  of the thread against the same one). */
const runs = new WeakMap<
  SessionEntry,
  { timeline: SessionEntry["timeline"]; turns: SessionEntry["turns"]; current: CurrentRun }
>();
function runOf(entry: SessionEntry): CurrentRun {
  const hit = runs.get(entry);
  if (hit && hit.timeline === entry.timeline && hit.turns === entry.turns) return hit.current;
  const current = currentRun(entry);
  runs.set(entry, { timeline: entry.timeline, turns: entry.turns, current });
  return current;
}

/** Has this text already mounted as the newest of the run `start` opened, in this thread (see
 *  ThreadReveals.shown)? */
function shownInRun(t: ThreadReveals, start: string, text: string): boolean {
  return t.shown.run === start && t.shown.texts.has(text.trimEnd());
}

/** The reveal a text mounting now gets: a copy of the one it carries on from, else a new one —
 *  hidden only when it arrives live in the current run (see revealStartsHidden). */
function resolveReveal(session: string, text: string, streaming: boolean, enabled: boolean, quiet: boolean): Reveal {
  const t = thread(session);
  const entry = useConversationStore.getState().sessions[session];
  const tail = streaming && entry ? streamingBlockOf(entry, text) : null;
  const current = !streaming && entry ? runOf(entry) : null;
  // Is it the newest text of its run? Then the run it is that of (recorded once it mounts).
  const newestOf = current && current.newest != null && current.newest.trimEnd() === text.trimEnd() ? current.start : null;
  const from = findReveal(t.list, text, (at) => !!entry && isSameBlock(entry, at, text, streaming));
  if (from)
    return {
      text,
      tail,
      listed: true,
      from,
      newestOf,
      boxH: from.boxH,
      shown: Math.min(from.shown, text.length),
      cut: keptCut(from.text, text, from.cut),
      cps: from.cps,
      subs: new Set(),
    };
  const settled = t.settledAt != null;
  const runLive = enabled && settled && liveNow(session, entry);
  const hidden = revealStartsHidden(
    {
      enabled,
      settled,
      streaming,
      runLive,
      newestText: runLive && current ? current.newest : null,
      quiet,
      shownBefore: newestOf != null && shownInRun(t, newestOf, text),
    },
    text,
  );
  return {
    text,
    tail,
    listed: hidden || streaming,
    from: null,
    newestOf,
    boxH: -1,
    shown: hidden ? 0 : text.length,
    cut: hidden ? 0 : text.length,
    cps: 0,
    subs: new Set(),
  };
}

/** Records a text that mounted (see ThreadReveals.shown), and keeps a live reveal where a later
 *  mount can find it (in place of the one it carries on from). Once it is committed: a render
 *  React throws away records nothing. */
function remember(session: string, r: Reveal): void {
  const t = thread(session);
  if (r.newestOf != null) {
    if (t.shown.run !== r.newestOf) t.shown = { run: r.newestOf, texts: new Set() };
    t.shown.texts.add(r.text.trimEnd());
  }
  if (!r.listed) return;
  const list = t.list;
  if (list.includes(r)) return;
  const at = r.from ? list.indexOf(r.from) : -1;
  if (at >= 0) list[at] = r;
  else {
    list.push(r);
    if (list.length > MAX_REVEALS) list.shift();
  }
  r.from = null;
}

/**
 * Is `r` still the reveal of this text (asked on every render, the text changed or not)?
 *  - A live tail's holds only while that tail is still typing the block it was made for: growing,
 *    or typing it again from its start (a replay) — see typesOn. A tail that moved on to the next
 *    block without remounting (an unkeyed tail whose turn finalized a block, or whose group's
 *    last turn changed, in one commit — a replayed batch) starts that block over, even when the
 *    new block opens with the old one's words, with all of them, or with exactly what the tail
 *    showed last: carrying on would show the new block's first words at once, keep the old
 *    block's height, and point the hand-off at the old block, so the new one would type itself
 *    out again once finalized. When the tail's block was never known, only plain growth is
 *    surely the same text.
 *  - Any other text's holds while the text only grows, or shrinks back to a start of it.
 */
function holds(session: string, r: Reveal, text: string, streaming: boolean): boolean {
  if (streaming && r.tail) {
    const entry = useConversationStore.getState().sessions[session];
    if (!entry) return r.text === text;
    if (typesOn(entry, r.tail, r.text, text)) return true;
    // The same text, which no turn streams now: a render of this tail alone (its reveal's tick)
    // ahead of its parent's, after the store moved on — the props are stale, not another block.
    // Keep the reveal as it is: the block it finalized into still carries on from it.
    return r.text === text && streamingBlockOf(entry, text) === null;
  }
  if (r.text === text) return true;
  const had = r.text.trimEnd();
  if (!streaming) return text.startsWith(had) || r.text.startsWith(text);
  return had.length > 0 && text.startsWith(had);
}

// ---- one shared clock for every reveal in flight -------------------------------------------
const active = new Set<Reveal>();
let raf = 0;
let lastFrame = 0;
let lastNotify = 0;
/** Re-render pace of a revealing text (the markdown re-parses on each one): ~30 fps. */
const NOTIFY_MS = 33;

function frame(now: number) {
  raf = 0;
  const dt = lastFrame ? Math.min(100, now - lastFrame) : 16;
  lastFrame = now;
  const notify = now - lastNotify >= NOTIFY_MS;
  for (const r of active) {
    const p = revealStep(r, r.text.length, dt);
    r.shown = p.shown;
    r.cps = p.cps;
    const done = r.shown >= r.text.length;
    if (done) active.delete(r);
    if (notify || done) r.subs.forEach((f) => f());
  }
  if (notify) lastNotify = now;
  if (active.size > 0) raf = requestAnimationFrame(frame);
  else lastFrame = 0;
}

function run(r: Reveal) {
  if (r.shown >= r.text.length) return;
  active.add(r);
  if (!raf) raf = requestAnimationFrame(frame);
}

/** How many characters of `text` to show right now, and the reveal they belong to. */
function useReveal(session: string, text: string, streaming: boolean): { n: number; r: Reveal } {
  const enabled = useDisplay((s) => s.smoothStreaming);
  const scope = useContext(QuietRegion);
  const ref = useRef<Reveal | null>(null);
  if (ref.current && !holds(session, ref.current, text, streaming)) ref.current = null;
  if (!ref.current) ref.current = resolveReveal(session, text, streaming, enabled, isQuiet(scope));
  const r = ref.current;
  if (r.text !== text) {
    r.cut = keptCut(r.text, text, r.cut);
    r.text = text;
  }
  if (!enabled) r.shown = text.length;
  const [, force] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    remember(session, r);
  }, [session, r]);
  useEffect(() => {
    r.subs.add(force);
    return () => {
      r.subs.delete(force);
      // Nobody shows it any more: stop stepping it (a mount that carries on from it copied it).
      if (r.subs.size === 0) active.delete(r);
    };
  }, [r]);
  useEffect(() => {
    run(r);
  });
  // Cut at a whole character — never half an emoji — and never back past what is already on
  // screen: a delta that extends the last character drawn (a skin tone, the rest of a flag)
  // must not blink it out until its whole cluster is due (see revealCut).
  const n = revealCut(text, Math.min(Math.floor(r.shown), text.length), r.cut);
  r.cut = n;
  return { n, r };
}

// ---- growth that animates its own height -----------------------------------------------------
// The thread's bottom stays pinned while it is followed; what grows above it therefore pushes
// everything under it down — the activity line at the very bottom first — until the follow
// catches up. Growth that OPENS to its height instead (a reply's text block, a row arriving)
// moves nothing below it: the pin keeps the bottom where it is on every frame and the thread
// rises with the growth. useStickToBottom asks `takeAnimatedGrowth()` how much of a pin's
// movement came from such growth — the rest landed at once and rises on its own.
let growing = 0;
/** Height (px) the animated growths have added since it was last taken. */
let animatedGrowth = 0;
/** Rows opening right now → their outer height when last measured. */
const opening = new Map<HTMLElement, number>();
const outerHeight = (el: HTMLElement) => {
  const cs = getComputedStyle(el);
  return el.offsetHeight + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
};
/** The height animated growth added since the last call (and resets it). */
export function takeAnimatedGrowth(): number {
  let sum = animatedGrowth;
  animatedGrowth = 0;
  if (growing === 0 && opening.size === 0) return sum;
  opening.forEach((last, el) => {
    const h = outerHeight(el);
    sum += h - last;
    opening.set(el, h);
  });
  return sum;
}

/** Stiffness (rad/s) of a text block opening to its height: a new line takes ~0.25 s. */
const TEXT_GROW_OMEGA = 18;
/** The fastest a text block opens (px/s): a code block or a table landing in one burst still
 *  rises at a reading pace, the rest waiting below the clip. */
const TEXT_GROW_MAX_PX_S = 420;

/**
 * Markdown revealed at a steady pace while it arrives (see the module header). While it grows,
 * its block OPENS to the new height on a critically damped spring (clipped meanwhile), so a new
 * line slides into view and the pinned bottom never jumps; the height never goes down mid-reply
 * (a re-parse that briefly lays the text out shorter would make the thread bob). Back to its
 * natural height once the text is whole.
 */
export function SmoothMarkdown({ session, text, streaming = false }: { session: string; text: string; streaming?: boolean }) {
  const { n, r: reveal } = useReveal(session, text, streaming);
  const revealing = n < text.length;
  const live = streaming || revealing;
  const smooth = useDisplay((s) => s.smoothStreaming);
  const box = useRef<HTMLDivElement>(null);
  const g = useRef({
    seen: false,
    h: 0,
    v: 0,
    target: 0,
    raf: 0,
    last: 0,
    counted: false,
    live: false,
    /** The reveal the state above was measured for. */
    of: null as Reveal | null,
  });

  const settle = (el: HTMLElement) => {
    const s = g.current;
    if (s.raf) cancelAnimationFrame(s.raf);
    s.raf = 0;
    s.v = 0;
    if (s.counted) {
      s.counted = false;
      growing--;
    }
    if (s.h >= 0) el.style.marginTop = "";
    if (!s.live) {
      el.style.height = "";
      el.style.overflowY = "";
    }
  };
  /** Draws the block opened to `o` px: its height, or — below 0 — the space before it still
   *  closing (a block that starts live opens its gap to the row above too). */
  const paint = (el: HTMLElement, o: number) => {
    const r = Math.round(o);
    el.style.height = `${Math.max(0, r)}px`;
    el.style.marginTop = r < 0 ? `${r}px` : "";
  };

  useLayoutEffect(() => {
    const el = box.current;
    const s = g.current;
    if (el && s.of !== reveal) {
      // A live tail that moved on to the next block without remounting: what it measured was
      // the previous block's — start over, as a block seen for the first time.
      if (s.of) {
        s.live = false;
        s.h = 0;
        settle(el);
        el.style.marginTop = "";
        s.seen = false;
        s.target = 0;
      }
      s.of = reveal;
    }
    s.live = live;
    if (!el) return;
    const natural = (el.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;
    if (!motionAllowed(smooth)) {
      s.seen = true;
      s.h = natural;
      s.live = false;
      settle(el);
      return;
    }
    // First sight: history is shown as it is; the block a live tail just became carries on
    // opening from where the tail had got to; a block that starts live (still empty) also opens
    // the space between it and the row above, which would otherwise appear at once.
    if (!s.seen) {
      s.seen = true;
      s.h = s.target = natural;
      if (reveal.boxH >= 0 && reveal.boxH < natural) s.h = reveal.boxH;
      else if (live && natural === 0 && reveal.boxH < 0) {
        // The row above it on screen (an empty motion shell before it takes no space).
        let prev = el.previousElementSibling as HTMLElement | null;
        while (prev && prev.offsetParent === null) prev = prev.previousElementSibling as HTMLElement | null;
        const gap = prev && prev.offsetParent === el.offsetParent ? el.offsetTop - (prev.offsetTop + prev.offsetHeight) : 0;
        if (gap > 0.5 && gap < 64) {
          s.h = -gap;
          animatedGrowth -= gap;
          el.style.overflowY = "clip";
          paint(el, s.h);
          reveal.boxH = s.h;
        }
        return;
      } else return;
    }
    s.target = live ? Math.max(s.target, natural) : natural;
    reveal.boxH = s.h;
    if (s.target <= s.h + 0.5) {
      // Nothing to open: done (a finished block that came out shorter takes its height at once).
      if (s.h < 0) return; // its gap is still waiting for the first line
      s.h = s.target;
      settle(el);
      if (live) el.style.height = `${Math.round(s.h)}px`;
      return;
    }
    el.style.overflowY = "clip";
    paint(el, s.h);
    if (s.raf) return;
    if (!s.counted) {
      s.counted = true;
      growing++;
    }
    s.last = performance.now();
    const step = (now: number) => {
      s.raf = 0;
      const dt = Math.min(64, now - s.last);
      s.last = now;
      // The distance still to open closes on the rise's spring, at a capped speed (openStep).
      const o = openStep({ offset: s.target - s.h, vel: s.v }, dt, TEXT_GROW_OMEGA, TEXT_GROW_MAX_PX_S);
      s.v = o.vel;
      const before = Math.round(s.h);
      s.h = s.target - o.offset;
      animatedGrowth += Math.round(s.h) - before;
      paint(el, s.h);
      reveal.boxH = s.h;
      if (o.offset === 0) {
        settle(el);
        return;
      }
      s.raf = requestAnimationFrame(step);
    };
    s.raf = requestAnimationFrame(step);
  });
  useEffect(() => {
    const el = box.current;
    return () => {
      g.current.live = false;
      if (el) settle(el);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div ref={box} className="cv-smd">
      <StreamMarkdown text={revealing ? text.slice(0, n) : text} streaming={live} />
    </div>
  );
}

/** The attribute the thread's content root changes when a display switch (clean output, the
 *  layout) rebuilds the thread in place — see observeEnterGrowth. */
export const THREAD_EPOCH_ATTR = "data-epoch";

/**
 * Rows that arrive live (`data-enter`, see useEnterFlag) open to their height instead of
 * appearing at once — the outermost one of each arrival, together with its margins. Watches the
 * thread's content. `flush` starts the openings of rows already inserted but not yet seen (the
 * observer only runs after the commit): the pin calls it first, so it never measures a row at
 * its full height an instant before it starts opening from 0.
 *
 * What a display switch inserts — the commit in which `root`'s {@link THREAD_EPOCH_ATTR}
 * changes — was already on screen: no message group opens its gap, no empty row holds its gap
 * back (its rows are quiet too, see QuietMount).
 */
export function observeEnterGrowth(
  root: HTMLElement,
  /** Is the thread following a running turn? Only then does a new message group open its gap. */
  liveFollow: () => boolean,
): { stop: () => void; flush: () => void } {
  if (typeof MutationObserver === "undefined") return { stop: () => {}, flush: () => {} };
  // Rows that arrived EMPTY (their content renders a moment later): they open once they have a
  // height, if that comes soon enough to still be their arrival.
  const empty = new Map<HTMLElement, number>();
  const EMPTY_GRACE_MS = 400;
  // Empty rows whose gap is held back (see neutralizeGap): they open whenever they fill.
  const held = new Set<HTMLElement>();
  const handle = (muts: MutationRecord[]) => {
    if (!motionAllowed(smoothOn())) return;
    // The thread rebuilt in place (a display switch): what this batch inserted was already there.
    const rebuilt = muts.some((m) => m.type === "attributes" && m.target === root);
    const added = new Set<HTMLElement>();
    const groups = new Set<HTMLElement>();
    // The node actually inserted around a row that arrives (a motion shell, a group): it is the
    // one that brings the column gap.
    const hostOf = new Map<HTMLElement, HTMLElement>();
    for (const m of muts)
      m.addedNodes.forEach((nd) => {
        if (!(nd instanceof HTMLElement)) return;
        if (nd.hasAttribute("data-enter")) added.add(nd);
        nd.querySelectorAll<HTMLElement>("[data-enter]").forEach((e) => {
          added.add(e);
          if (!hostOf.has(e)) hostOf.set(e, nd);
        });
        // A new message group in the thread itself (not a row inside one).
        if (nd.parentElement === root && !nd.hasAttribute("data-enter") && !nd.classList.contains("cv-slack")) {
          if (!rebuilt) groups.add(nd);
        }
        // Any other row arriving empty in a live column (a motion shell, a block whose content
        // comes a moment later): its gap waits for it.
        else if (!rebuilt && liveFollow() && nd.parentElement !== root && !nd.hasAttribute("data-enter") && !nd.querySelector("[data-enter]") && nd.offsetHeight < 2 && nd.offsetParent !== null) {
          neutralizeGap(nd);
          if (nd.dataset.fdGap) held.add(nd);
        }
      });
    added.forEach((el) => {
      // Inside another row arriving in this same batch: that one opens for both.
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (added.has(p)) return;
      if (!growIn(el, hostOf.get(el))) {
        empty.set(el, performance.now());
        neutralizeGap(el);
        if (el.dataset.fdGap) held.add(el);
      }
    });
    if (groups.size && liveFollow()) groups.forEach((g) => openGap(g, root));
  };
  const mo = new MutationObserver(handle);
  mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: [THREAD_EPOCH_ATTR] });
  return {
    stop: () => mo.disconnect(),
    flush: () => {
      const pending = mo.takeRecords();
      if (pending.length) handle(pending);
      if (empty.size) {
        const now = performance.now();
        empty.forEach((at, el) => {
          if (!el.isConnected || now - at > EMPTY_GRACE_MS) empty.delete(el);
          else if (growIn(el)) {
            empty.delete(el);
            held.delete(el);
          }
        });
      }
      // A held row that filled after its grace still opens (its gap must come back).
      if (held.size)
        held.forEach((el) => {
          if (!el.isConnected || !el.dataset.fdGap) held.delete(el);
          else if (el.offsetHeight >= 2 && growIn(el)) held.delete(el);
        });
    },
  };
}

/** The column gap a row brings with it: above it, or below it when it is the first row on
 *  screen; none outside a column or alone in it. `side` says which margin carries it. */
function gapOf(el: HTMLElement): { gap: number; side: "top" | "bottom" } {
  const none = { gap: 0, side: "top" as const };
  const parent = el.parentElement;
  if (!parent) return none;
  const pcs = getComputedStyle(parent);
  const column = pcs.display.includes("grid") || (pcs.display.includes("flex") && pcs.flexDirection.startsWith("column"));
  const g = column ? parseFloat(pcs.rowGap) || 0 : 0;
  if (!g) return none;
  const shown = (e: Element | null, dir: "previousElementSibling" | "nextElementSibling") => {
    let x = e as HTMLElement | null;
    while (x && x.offsetParent === null) x = x[dir] as HTMLElement | null;
    return x;
  };
  if (shown(el.previousElementSibling, "previousElementSibling")) return { gap: g, side: "top" };
  if (shown(el.nextElementSibling, "nextElementSibling")) return { gap: g, side: "bottom" };
  return none;
}

/** An EMPTY row that just arrived takes no space yet, its gap included (a 0-height row in a
 *  column still brings the gap — a jump). Undone when it opens (growIn). */
function neutralizeGap(el: HTMLElement) {
  const { gap, side } = gapOf(el);
  if (!gap) return;
  const cs = getComputedStyle(el);
  const prop = side === "top" ? "marginTop" : "marginBottom";
  el.style[prop] = `${(parseFloat(cs[prop]) || 0) - gap}px`;
  el.dataset.fdGap = side;
}

/** A new message group opens the space above it (the thread's gap) instead of taking it at once. */
function openGap(el: HTMLElement, root: HTMLElement) {
  if (!el.previousElementSibling) return;
  const gap = (parseFloat(getComputedStyle(root).rowGap) || 0) + (parseFloat(getComputedStyle(el).marginTop) || 0);
  if (gap < 1) return;
  growing++;
  const a = el.animate([{ marginTop: `${-gap + (parseFloat(getComputedStyle(el).marginTop) || 0)}px` }, { marginTop: getComputedStyle(el).marginTop }], {
    duration: 240,
    easing: "cubic-bezier(0.4, 0, 0.2, 1)",
  });
  opening.set(el, outerHeight(el));
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    growing--;
    const last = opening.get(el) ?? 0;
    opening.delete(el);
    if (el.isConnected) animatedGrowth += outerHeight(el) - last;
  };
  a.onfinish = end;
  a.oncancel = end;
}

/** Opens a row that just arrived; false when it has no height yet (try again shortly). */
function growIn(el: HTMLElement, host?: HTMLElement): boolean {
  let cs = getComputedStyle(el);
  if (cs.display === "inline" || cs.display === "contents" || cs.display === "none") return true;
  const h = el.offsetHeight;
  if (h < 2) return false;
  if (el.dataset.fdGap) {
    el.style[el.dataset.fdGap === "top" ? "marginTop" : "marginBottom"] = "";
    delete el.dataset.fdGap;
    cs = getComputedStyle(el);
  }
  const prevOverflow = el.style.overflowY;
  el.style.overflowY = "clip";
  growing++;
  // In a column with a gap, the gap above it appears with it: it opens too (a negative margin
  // that closes), or a new row would still push everything under it by the gap at once.
  // The gap comes with the node that was inserted: the row itself, or the shell around it.
  const shell = host && host !== el && host.contains(el) && host.isConnected ? host : null;
  const { gap, side } = gapOf(shell ?? el);
  const mt = parseFloat(cs.marginTop) || 0;
  const mb = parseFloat(cs.marginBottom) || 0;
  // Opens at a steady pace (~180 px/s, 240–600 ms): a tall card does not lurch.
  const full = h + mt + mb + gap;
  const timing = { duration: Math.min(600, Math.max(240, full * 5.5)), easing: "cubic-bezier(0.4, 0, 0.2, 1)" };
  const ownGap = shell ? 0 : gap;
  const a = el.animate(
    [
      {
        height: "0px",
        marginTop: `${side === "top" ? mt - ownGap : 0}px`,
        marginBottom: `${side === "bottom" ? -ownGap : 0}px`,
      },
      { height: `${h}px`, marginTop: cs.marginTop, marginBottom: cs.marginBottom },
    ],
    timing,
  );
  let b: Animation | null = null;
  if (shell && gap) {
    const scs = getComputedStyle(shell);
    const prop = side === "top" ? "marginTop" : "marginBottom";
    const m = parseFloat(scs[prop]) || 0;
    b = shell.animate([{ [prop]: `${m - gap}px` }, { [prop]: `${m}px` }], timing);
  }
  // Tracked on the outermost node that moves (the shell holds the row): counted once.
  const tracked = b && shell ? shell : el;
  // The pin flushes openings before it measures (see observeEnterGrowth), so it never saw this
  // row at full height: it sees it open from its first frame.
  opening.set(tracked, outerHeight(tracked));
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    b?.cancel();
    growing--;
    const last = opening.get(tracked) ?? 0;
    opening.delete(tracked);
    el.style.overflowY = prevOverflow;
    if (tracked.isConnected) animatedGrowth += outerHeight(tracked) - last;
  };
  a.onfinish = end;
  a.oncancel = end;
  return true;
}

/** True when this element arrived live — mounted after its thread settled, while a run of this
 *  conversation is under way or has just started or ended, and not along with a region the user
 *  just opened (see QuietMount). History that mounts later (a Work fold opened, a clean-output
 *  toggle, a sub-agent transcript) does not. Fixed for the element's life, so a later re-render
 *  never replays the entrance. */
export function useEnterFlag(session: string): boolean {
  const scope = useContext(QuietRegion);
  const [enter] = useState(
    () =>
      !isQuiet(scope) &&
      motionAllowed(smoothOn()) &&
      thread(session).settledAt != null &&
      liveNow(session, useConversationStore.getState().sessions[session]),
  );
  return enter;
}

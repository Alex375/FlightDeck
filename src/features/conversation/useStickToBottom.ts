import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  AT_BOTTOM_PX,
  clampRestoreTop,
  initialTarget,
  nextFollowing,
  readScrollMemo,
  writeScrollMemo,
} from "./scrollMemory";
import { verticalScaleOfEl } from "../../ui/visualScale";
import { useDisplay } from "../../store/display";
import { motionAllowed } from "../../ui/motion";
import { useConversationStore } from "../../store/conversationStore";
import { useHeldTrue } from "./useHeldTrue";
import { noteThreadMount, noteThreadSend, noteThreadSettled, observeEnterGrowth, takeAnimatedGrowth } from "./smoothReveal";
import { riseStep } from "./smoothRevealCore";

// After a send, follow new content smoothly for this long (the user message + the
// "thinking" indicator land in this window), then snap instantly so fast token
// streaming tracks the bottom without lag.
const SMOOTH_SEND_MS = 700;
// The most room (fraction of the viewport) a live turn may keep at the thread's end for what
// left (see the SLACK below): beyond it, the bottom of the reply would rise too far up the screen.
const SLACK_MAX = 0.5;
// How long the kept room outlives a drop of "busy" (ms) — shorter than LIVE_HOLD_MS, see `live`.
const SLACK_HOLD_MS = 350;
// A viewport change at most this big in one frame is an animation in progress (see followIfPinned).
const VIEWPORT_STEP_PX = 14;
// A scroll that comes this soon (ms) after the user's own input (wheel, touch, pointer, key) is
// theirs; any other scroll the hook did not make is the browser adjusting the position (a clamp,
// scroll anchoring) and never ends the follow.
const USER_INTENT_MS = 600;
// The initial position is applied across a settle window, not in one jump: a
// conversation's transcript loads into the store asynchronously (disk read + IPC) and
// its height then keeps growing for several frames. We re-apply the target until the
// height has grown past the empty mount value AND then stayed stable for a few frames,
// bounded by a hard cap. Reading the REAL DOM height makes this work on a plain
// history view, where no streaming re-render would otherwise re-pin.
const SETTLE_STABLE_FRAMES = 5;
const SETTLE_MAX_MS = 5000;

export interface StickToBottom {
  /** Attach to the scroll container (the element with `overflow-y: auto`). */
  scrollRef: (node: HTMLDivElement | null) => void;
  /** The attached scroll container, for siblings that need to measure or watch it (the
   *  message minimap). Exposed rather than re-found by selector: the hook already holds it,
   *  and a second lookup could resolve to another mounted thread. */
  scrollEl: RefObject<HTMLDivElement | null>;
  /**
   * Call before paint on every thread render (see StreamFollow in ConductorThread).
   * While the open is still settling it applies the remembered/initial position;
   * afterwards it keeps the bottom pinned while the user is following (streaming).
   */
  onRender: () => void;
  /** Engage following and smooth-scroll to the bottom — used on send. */
  scrollToBottom: () => void;
  /** Hand the position over to an explicit jump to one message (see useThreadJumpTarget):
   *  end the initial-position restore and stop following the bottom, so neither pulls the
   *  thread away from the message it was just scrolled to. */
  release: () => void;
}

/**
 * `preserveKey`: when this value changes (e.g. the user toggles the "clean output"
 * display, which folds/unfolds every round and so changes the thread height a lot), the
 * scroll is re-anchored so the user stays on the SAME content instead of jumping. If
 * pinned to the bottom we stay pinned; otherwise we keep the element at the top of the
 * viewport in place (falling back to the distance from the bottom).
 */
export function useStickToBottom(convId: string, preserveKey?: unknown): StickToBottom {
  const scrollEl = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const smoothUntil = useRef(0);
  // The thread's rise while following (see followIfPinned): its offset and speed, its loop, and
  // the scrollTop the last pin left — what the next pin measures its movement from.
  const lift = useRef({ offset: 0, vel: 0, raf: 0, last: 0, prevTop: -1 });
  // When the user last touched an input that can scroll (see USER_INTENT_MS).
  const intentAt = useRef(0);
  // The SLACK: room a live turn keeps for what folded away (px; base = the thread's row gap).
  const slack = useRef({ px: 0, base: -1, raf: 0 });
  // The followed content's height (spacer excluded) at the last pin; -1 = not measured.
  const lastContent = useRef(-1);
  // Starts the openings of rows just inserted (see observeEnterGrowth) — before any pin.
  const flushGrowth = useRef<() => void>(() => {});
  // Is a turn running? The slack only lives while one is (see absorbShrink).
  // Held (useHeldTrue) so a run that drops "busy" for an instant keeps its room — but for
  // LESS than the live display's hold: when the run really ends, the room must be handed back
  // before the round folds into its Work summary, or the fold would be absorbed too and the
  // final answer would jump up.
  const live = useHeldTrue(
    useConversationStore((s) => !!s.sessions[convId]?.state?.busy),
    SLACK_HOLD_MS,
  );
  const liveRef = useRef(live);

  // --- scroll-preservation anchor (for `preserveKey` changes) ---
  // The element at the top of the viewport + its offset from the viewport top, captured
  // (coalesced) on user scroll. Its DOM node survives the re-render (stable keys), so after
  // a height-changing toggle we restore scrollTop to keep that element at the same offset.
  const anchor = useRef<{ node: HTMLElement; gap: number } | null>(null);
  const distFromBottom = useRef(0);
  const captureQueued = useRef(false);

  const captureAnchor = useCallback(() => {
    captureQueued.current = false;
    const el = scrollEl.current;
    if (!el) return;
    distFromBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight;
    anchor.current = null;
    const inner = el.querySelector(".cv-thread-inner");
    if (!inner) return;
    const top = el.getBoundingClientRect().top;
    // ⚠️ The SELECTION below compares rects, which are VISUAL — so the 8px threshold, a
    // layout figure, is projected into that space. Under the Flight Deck modal's opening
    // zoom (an ancestor transform) a raw 8 would mean ~40 layout px and could latch onto a
    // different row than at rest.
    const minVisible = 8 * verticalScaleOfEl(el);
    for (const child of Array.from(inner.children) as HTMLElement[]) {
      const r = child.getBoundingClientRect();
      // First element whose bottom is below the viewport top = the topmost visible row.
      if (r.bottom - top > minVisible) {
        // ⚠️ …and the GAP itself is taken in LAYOUT space (`offsetTop` − `scrollTop`), never
        // from rects. It is cached here and spent much later against `scrollTop`, which is
        // always layout pixels; a visual gap captured under the modal's zoom would be off by
        // that scale and send the thread hundreds of pixels away from what the user was
        // reading — the very jump this anchor exists to prevent. Layout metrics cannot be
        // scaled by a transform, so this needs no correction rather than the right one.
        anchor.current = { node: child, gap: child.offsetTop - el.scrollTop };
        break;
      }
    }
  }, []);

  // --- initial-restore state (one window per mount, i.e. per conversation) ---
  const restoring = useRef(true);
  const restoreTop = useRef<number | null>(null); // null → bottom
  const programmaticTop = useRef(0);
  const settleStart = useRef(0);
  const baseHeight = useRef(-1);
  const lastHeight = useRef(-1);
  const stableFrames = useRef(0);
  const grew = useRef(false);
  const inited = useRef(false);

  // Seed following + restore target from this conversation's memory, synchronously on
  // the first render, so the very first layout-effect already positions correctly.
  if (!inited.current) {
    inited.current = true;
    // This conversation's history is about to land: nothing in it animates (smoothReveal).
    noteThreadMount(convId);
    const target = initialTarget(readScrollMemo(convId));
    following.current = target.following;
    restoreTop.current = target.restoreTop;
    restoring.current = true;
    settleStart.current = performance.now();
  }

  const innerEl = () => scrollEl.current?.querySelector<HTMLElement>(".cv-thread-inner") ?? null;

  /**
   * The scroll position that shows the thread's END, from LAYOUT — never `scrollHeight`: the
   * rise below draws the content lower with a transform, and a transform adds its offset to the
   * scrollable overflow. Pinning to `scrollHeight` chased the rise's own offset, and as the rise
   * eased back the browser clamped the scroll back up: the thread visibly dipped and recovered.
   */
  const endTop = (el: HTMLElement): number => {
    const inner = innerEl();
    if (!inner) return Math.max(0, el.scrollHeight - el.clientHeight);
    const cs = getComputedStyle(el);
    const h = parseFloat(cs.paddingTop) + inner.offsetHeight + parseFloat(cs.paddingBottom);
    return Math.max(0, Math.round(h) - el.clientHeight);
  };

  // The SLACK ("Smooth streaming"): while a turn runs and the bottom is followed, content that
  // goes away (a section folding into the Work summary, a block re-laid out shorter) does not
  // pull the thread down — everything above it would drop, then rise again as the next section
  // arrives. Its room is kept instead, in a spacer just above the activity line (`.cv-slack`,
  // at most SLACK_MAX of the viewport): what arrives next writes into it, nothing under it
  // moves, and the thread scrolls once, by what is really new. The room is handed back gently
  // when the turn ends, and dropped as soon as it is out of view or on a send.
  const slackEl = () => innerEl()?.querySelector<HTMLElement>(":scope > .cv-slack") ?? null;
  const applySlack = () => {
    const sp = slackEl();
    const S = slack.current;
    if (!sp) {
      S.px = 0;
      return;
    }
    if (S.px <= 0) {
      S.px = 0;
      sp.removeAttribute("style");
    } else {
      if (S.base < 0) S.base = parseFloat(getComputedStyle(innerEl()!).rowGap) || 0;
      sp.style.marginTop = `${-S.base}px`;
      sp.style.height = `${S.px}px`;
    }
  };
  const stopSlackRelease = () => {
    const S = slack.current;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0;
  };
  const dropSlack = () => {
    stopSlackRelease();
    slack.current.px = 0;
    applySlack();
  };
  /** Hand the room back gently (the turn ended): the thread settles onto its end — at once
   *  when motion is off (the app's setting or the OS "reduce motion"). */
  const releaseSlack = () => {
    const S = slack.current;
    if (!S.px || S.raf) return;
    if (!motionAllowed(useDisplay.getState().smoothStreaming)) {
      dropSlack();
      return;
    }
    let last = performance.now();
    const step = (now: number) => {
      S.raf = 0;
      S.px *= Math.exp(-Math.min(64, now - last) / 110);
      last = now;
      if (S.px < 0.5) S.px = 0;
      applySlack();
      if (S.px) S.raf = requestAnimationFrame(step);
    };
    S.raf = requestAnimationFrame(step);
  };
  /** The followed content's height changed by `delta` (the spacer excluded) since the last pin. */
  const absorbShrink = (delta: number, el: HTMLElement) => {
    const S = slack.current;
    if (!liveRef.current || !motionAllowed(useDisplay.getState().smoothStreaming) || !slackEl()) return;
    if (delta < 0) {
      const take = Math.min(-delta, Math.max(0, el.clientHeight * SLACK_MAX - S.px));
      if (take < 0.5) return;
      stopSlackRelease();
      S.px += take;
      applySlack();
    } else if (delta > 0 && S.px > 0) {
      S.px = Math.max(0, S.px - delta);
      applySlack();
    }
  };

  const onScroll = useCallback(() => {
    const el = scrollEl.current;
    if (!el) return;
    const top = el.scrollTop;
    // Our own write (a pin, a restore, a re-anchor) — or one the browser clamped from it.
    const ours = Math.abs(top - programmaticTop.current) <= 2;
    // A scroll position we did not just set ourselves = the user took control →
    // abandon the initial restore so we never fight their scrolling.
    if (restoring.current && !ours) {
      restoring.current = false;
      noteThreadSettled(convId);
    }
    // Only the USER leaves the bottom. A scroll we did not make but that no input caused is the
    // browser adjusting the position (a clamp when the viewport grows, scroll anchoring): it
    // never ends the follow — it used to, when a rise was under way, and the thread then stopped
    // following mid-reply and dropped when its work folded away. Distances are taken to the
    // LAYOUT end (see endTop): the rise's own offset is not distance from the bottom.
    if (!ours) {
      const endH = endTop(el) + el.clientHeight;
      const byUser =
        performance.now() - intentAt.current < USER_INTENT_MS || lastTop.current - top > el.clientHeight / 2;
      following.current = byUser
        ? nextFollowing(following.current, lastTop.current, top, endH, el.clientHeight)
        : following.current || endH - top - el.clientHeight < AT_BOTTOM_PX;
      if (byUser) lift.current.prevTop = top;
    }
    lastTop.current = top;
    // The rise measures each pin from the last position that was really SHOWN: a scroll the user
    // made, or our own pin. Not from a browser adjustment while following — a layout forced
    // mid-frame (a block re-measuring itself while a section folds away) can clamp the position
    // for an instant the screen never shows, and rising from there made the thread dip.
    if (!ours && !following.current) lift.current.prevTop = top;
    // The user left the bottom: the kept room goes as soon as it is out of view.
    if (!following.current && slack.current.px > 0) {
      const sp = slackEl();
      if (sp && sp.getBoundingClientRect().top >= el.getBoundingClientRect().bottom) dropSlack();
    }
    // Remember where this conversation is, so reopening it returns here.
    writeScrollMemo(convId, { top, atBottom: following.current });
    // Refresh the preservation anchor (coalesced to one capture per frame) so a later
    // `preserveKey` toggle re-anchors on what the user is currently looking at. Not while
    // following: a toggle then re-pins the bottom, and the capture walks every row above it.
    if (!following.current && !captureQueued.current) {
      captureQueued.current = true;
      requestAnimationFrame(captureAnchor);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId, captureAnchor]);

  const scrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      scrollEl.current?.removeEventListener("scroll", onScroll);
      scrollEl.current = node;
      if (node) {
        node.addEventListener("scroll", onScroll, { passive: true });
        lastTop.current = node.scrollTop;
      }
    },
    [onScroll],
  );

  // Apply the remembered/initial position and track when the async load has settled.
  const applyRestore = useCallback(() => {
    const el = scrollEl.current;
    if (!el) return;
    if (baseHeight.current < 0) {
      baseHeight.current = el.scrollHeight;
      // Content already present at mount (re-opening a loaded conversation) overflows
      // immediately — treat it as arrived so we settle quickly instead of at the cap.
      if (el.scrollHeight > el.clientHeight + 4) grew.current = true;
    }
    el.scrollTop =
      restoreTop.current == null
        ? el.scrollHeight
        : clampRestoreTop(restoreTop.current, el.scrollHeight, el.clientHeight);
    programmaticTop.current = el.scrollTop;

    const h = el.scrollHeight;
    if (h > baseHeight.current + 4) grew.current = true; // real content has arrived
    if (h === lastHeight.current) {
      stableFrames.current += 1;
    } else {
      stableFrames.current = 0;
      lastHeight.current = h;
    }
    const settled = grew.current && stableFrames.current >= SETTLE_STABLE_FRAMES;
    if (settled || performance.now() - settleStart.current > SETTLE_MAX_MS) {
      restoring.current = false;
      // From here on, what arrives is live — it may reveal / fade in (smoothReveal).
      noteThreadSettled(convId);
      // Seed the preservation anchor from the just-restored position. Otherwise, a conversation
      // restored mid-thread that the user never scrolled has no anchor (onScroll is the only
      // other capture point) and `distFromBottom` stays 0 — so a "clean output" toggle would
      // fall through to `scrollHeight - clientHeight` and snap to the bottom. Seeding here keeps
      // the user on the same content even when they toggle before scrolling.
      captureAnchor();
    }
  }, [captureAnchor, convId]);

  // The RISE ("Smooth streaming"): the bottom stays pinned at once — no scroll lag, nothing that
  // reads as scrolling — but when content grows under it, the thread is first drawn where it
  // was (a translateY of what the pin just moved, set before paint) and a critically damped
  // spring then brings it into place (riseStep): the conversation rises by itself, from rest,
  // slowing into place, and only ever UP. Successive growths add to the offset without
  // resetting the speed, so a stream of lines is one continuous rise. A transform only (GPU, no
  // layout, sub-pixel). Growth that already animates its own height (a reply's text, a row
  // arriving — see smoothReveal) needs none of this: the bottom is simply pinned on each frame,
  // so nothing under the growth is pushed down first. The rise is for growth that lands at once.
  const paintLift = (offset: number) => {
    const inner = innerEl();
    if (!inner) return;
    inner.style.transform = offset ? `translate3d(0, ${offset}px, 0)` : "";
    inner.style.willChange = offset ? "transform" : "";
  };
  const runLift = useCallback(() => {
    const L = lift.current;
    if (L.raf) return;
    L.last = performance.now();
    const step = (now: number) => {
      L.raf = 0;
      const r = riseStep(L, Math.min(64, now - L.last));
      L.last = now;
      L.offset = r.offset;
      L.vel = r.vel;
      paintLift(L.offset);
      if (L.offset !== 0) L.raf = requestAnimationFrame(step);
    };
    L.raf = requestAnimationFrame(step);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const resetLift = useCallback(() => {
    const L = lift.current;
    cancelAnimationFrame(L.raf);
    L.raf = 0;
    L.offset = 0;
    L.vel = 0;
    L.prevTop = -1;
    paintLift(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => resetLift(), [resetLift]);
  useEffect(() => {
    liveRef.current = live;
    if (!live) releaseSlack();
    else stopSlackRelease();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);
  useEffect(
    () => () => stopSlackRelease(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    const note = () => {
      intentAt.current = performance.now();
    };
    const opts = { capture: true, passive: true } as const;
    const kinds = ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"] as const;
    kinds.forEach((k) => window.addEventListener(k, note, opts));
    return () => kinds.forEach((k) => window.removeEventListener(k, note, opts));
  }, []);

  const followIfPinned = useCallback((cause?: "viewport") => {
    flushGrowth.current();
    // What animated growth added since the last pin — taken even when not following, so it
    // never piles up into a later pin.
    const animated = takeAnimatedGrowth();
    const el = scrollEl.current;
    if (!el || !following.current) {
      lastContent.current = -1;
      return;
    }
    // What came or went since the last pin goes through the kept room first (see SLACK): a
    // departure keeps its room, an arrival fills it — and only the rest moves the thread.
    const inner = innerEl();
    if (inner) {
      const content = inner.offsetHeight - slack.current.px;
      if (lastContent.current >= 0) absorbShrink(content - lastContent.current, el);
      lastContent.current = content;
    }
    const target = endTop(el);
    if (performance.now() < smoothUntil.current) {
      el.scrollTo({ top: target, behavior: "smooth" });
      lift.current.prevTop = -1;
      return;
    }
    const L = lift.current;
    const before = L.prevTop >= 0 ? L.prevTop : el.scrollTop;
    el.scrollTop = target;
    const after = el.scrollTop;
    programmaticTop.current = after;
    L.prevTop = after;
    const moved = after - before;
    // Motion off (the app's setting, or the OS "reduce motion", which always wins — see
    // ui/motion): the pin above is the whole motion, and a rise still under way ends at once.
    if (!motionAllowed(useDisplay.getState().smoothStreaming)) {
      if (L.offset || L.raf) {
        cancelAnimationFrame(L.raf);
        L.raf = 0;
        L.offset = 0;
        L.vel = 0;
        paintLift(0);
      }
      return;
    }
    if (moved === 0) return;
    // The viewport changing a few pixels a frame is something animating its height (the
    // composer's status band opening): already smooth — the pin above is the whole motion.
    if (cause === "viewport" && Math.abs(moved) <= VIEWPORT_STEP_PX) return;
    if (moved < 0) {
      // The end moved UP (work folded away, the viewport grew taller): absorb it in the rise still under way —
      // the thread holds still instead of dropping — and let only what exceeds it show.
      L.offset = Math.max(0, L.offset + moved);
      if (!L.offset) L.vel = 0;
      paintLift(L.offset);
      return;
    }
    // The part that animated its own height is already a smooth motion under the pin; only what
    // landed at once rises. A block bigger than most of the viewport landing at once rises
    // through at most that much; the rest is shown at once (rising through screens would read
    // as a scroll again).
    const landed = moved - Math.max(0, animated);
    if (landed < 0.5) return;
    L.offset = Math.min(L.offset + landed, el.clientHeight * 0.8);
    paintLift(L.offset);
    runLift();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runLift, resetLift]);

  // Runs before paint on every thread render: position during the restore window,
  // then keep the bottom pinned while following (streaming).
  const onRender = useCallback(() => {
    if (restoring.current) applyRestore();
    else followIfPinned();
  }, [applyRestore, followIfPinned]);

  const scrollToBottom = useCallback(() => {
    const el = scrollEl.current;
    if (!el) return;
    restoring.current = false; // a send overrides any in-flight restore
    noteThreadSettled(convId);
    // What lands next (the message just sent, the working line) arrives live (smoothReveal).
    noteThreadSend(convId);
    following.current = true;
    dropSlack();
    smoothUntil.current = performance.now() + SMOOTH_SEND_MS;
    el.scrollTo({ top: endTop(el), behavior: "smooth" });
  }, [convId]);

  const release = useCallback(() => {
    restoring.current = false;
    noteThreadSettled(convId);
    following.current = false;
    resetLift(); // the jump measures the thread where it really is
  }, [convId, resetLift]);

  // Drive the restore for frames where nothing re-renders the thread (the async load
  // settling after first paint). `onRender` covers render-triggered frames before
  // paint; this rAF covers the gaps. Both stop the moment the restore is done.
  useEffect(() => {
    let raf = 0;
    let cancelled = false;
    const tick = () => {
      if (cancelled || !restoring.current) return;
      applyRestore();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [applyRestore]);

  // Keep the bottom pinned when the SCROLL VIEWPORT shrinks/grows on its own — a
  // background-task bar (AgentBar / BashBar / MonitorBar) appearing or disappearing
  // below the thread, the composer growing to several lines, the window resizing. These
  // shrink `.cv-thread` (flex:1) without re-rendering it: the bars are sibling components
  // fed by a different store, so `StreamFollow` never fires `onRender`. Without this,
  // the now-shorter viewport clips the tail of the last message behind the bar instead
  // of riding up above it. Only acts while following + done restoring, so it never fights
  // a user reading mid-thread nor the initial-position restore. (Guarded for jsdom, which
  // has no ResizeObserver.)
  useEffect(() => {
    const el = scrollEl.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastH = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const node = scrollEl.current;
      if (!node) return;
      const h = node.clientHeight;
      if (h === lastH) return; // width-only change (RO also fires on those) → ignore
      lastH = h;
      if (following.current && !restoring.current) followIfPinned("viewport");
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [followIfPinned]);

  // Track CONTENT height changes frame by frame. The clean-output choreography (an item
  // flying into the fold, a block opening/closing) shrinks or grows the thread over ~180ms
  // WITHOUT re-rendering it, so neither `onRender` (render-driven) nor the viewport observer
  // above (clientHeight-driven) fires during the animation. Both regimes need it:
  //  - pinned to the bottom: without a per-frame re-pin, a smoothed contraction reads as a
  //    slow drift AWAY from the bottom — strictly worse than the abrupt jump it replaced;
  //  - scrolled back to read: content contracting ABOVE the viewport otherwise pushes the
  //    very text the user is reading (WebKit has no scroll anchoring to do it for us), so we
  //    hold their anchored row in place.
  useEffect(() => {
    const el = scrollEl.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const inner = el.querySelector(".cv-thread-inner");
    if (!inner) return;
    // Height only, like the viewport observer above. A ResizeObserver also fires on WIDTH
    // changes, and the width of this element moves on every frame of a side-panel slide
    // (190ms of `flex-basis`), of a splitter drag and of a window resize — none of which move
    // a single row, yet each one would run the anchor maths and write `scrollTop` on the
    // app's hottest path. Read from the entry rather than the DOM: asking the node for its
    // height inside the callback forces the layout we are trying not to pay for.
    let lastH = -1;
    const ro = new ResizeObserver((entries) => {
      const h = entries[entries.length - 1]?.contentRect.height ?? -1;
      if (h === lastH) return;
      lastH = h;
      const node = scrollEl.current;
      if (!node || restoring.current) return; // never fight the initial-position restore
      if (following.current) {
        // Go through the ONE pin decision point rather than assigning scrollTop here: right
        // after a send the hook is deliberately in its smooth window, and a raw `scrollTop =`
        // performs an instant scroll, which per CSSOM-View ABORTS the smooth animation already
        // in flight. The content grows on the very next frame after a send, so this observer
        // would cancel that scroll every single time.
        followIfPinned();
        return;
      }
      // A scroll the user just made has not been captured yet (the capture is coalesced to
      // one per frame): re-applying the STALE anchor would undo their scrolling.
      if (captureQueued.current) return;
      const a = anchor.current;
      if (!a || !a.node.isConnected) return;
      const top = Math.max(0, a.node.offsetTop - a.gap);
      if (Math.abs(top - node.scrollTop) < 1) return;
      node.scrollTop = top;
      lastTop.current = node.scrollTop;
      programmaticTop.current = node.scrollTop;
    });
    ro.observe(inner);
    // Rows that arrive live open to their height instead of appearing at once (smoothReveal).
    const growth = observeEnterGrowth(
      inner as HTMLElement,
      () => following.current && liveRef.current && !restoring.current,
    );
    flushGrowth.current = growth.flush;
    return () => {
      ro.disconnect();
      growth.stop();
      flushGrowth.current = () => {};
    };
  }, [followIfPinned]);

  // Re-anchor when `preserveKey` flips (a toggle that changes the thread height a lot).
  // Runs as a layout effect AFTER the new layout is committed but before paint, so the
  // jump is never visible. Skips the initial mount (no toggle yet).
  const preserveInited = useRef(false);
  useLayoutEffect(() => {
    if (!preserveInited.current) {
      preserveInited.current = true;
      return;
    }
    const el = scrollEl.current;
    if (!el || restoring.current) return;
    if (following.current) {
      // A height change this big is not animated: drop the rise, re-pin.
      resetLift();
      el.scrollTop = endTop(el); // stay pinned to the bottom
    } else {
      const a = anchor.current;
      if (a && a.node.isConnected) {
        // Restore so the anchored row keeps the same offset from the viewport top. Layout
        // space at both ends (see captureAnchor): `offsetTop` is where the row sits in the
        // scrolled content, so putting `scrollTop` that same distance behind it reproduces
        // the offset exactly — whatever transform happened to be painting either end.
        el.scrollTop = a.node.offsetTop - a.gap;
      } else {
        // No usable anchor → keep the same distance from the bottom.
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - distFromBottom.current);
      }
    }
    lastTop.current = el.scrollTop;
    programmaticTop.current = el.scrollTop;
  }, [preserveKey]);

  return { scrollRef, scrollEl, onRender, scrollToBottom, release };
}

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, Fragment, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import {
  REVEAL_BASE_CPS,
  REVEAL_MAX_CPS,
  currentRun,
  findReveal,
  graphemeCut,
  isSameBlock,
  keptCut,
  newestRunText,
  openStep,
  revealCut,
  revealStartsHidden,
  revealStep,
  riseStep,
  runIsLive,
  safePartial,
  stillTyping,
  streamingBlockOf,
  typesOn,
  type BlockRef,
  type RevealPace,
} from "./smoothRevealCore";
import {
  QuietMount,
  SmoothMarkdown,
  THREAD_EPOCH_ATTR,
  noteThreadMount,
  noteThreadSend,
  noteThreadSettled,
  observeEnterGrowth,
  useEnterFlag,
} from "./smoothReveal";
import { ToolSection } from "./ToolSection";
import { useConversationStore } from "../../store/conversationStore";
import { useDisplay } from "../../store/display";
import type { SessionEntry, Turn } from "../../store/types";

// The OS "reduce motion" setting, switchable per test (ui/motion keeps the MediaQueryList it
// gets first and reads `.matches` live). jsdom has no matchMedia of its own.
let reduceMotion = false;
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (media: string) => ({
    media,
    get matches() {
      return reduceMotion;
    },
    addEventListener() {},
    removeEventListener() {},
  }),
});

const typeOut = (target: number, frameMs = 16, limitMs = 20_000) => {
  let p: RevealPace = { shown: 0, cps: 0 };
  let t = 0;
  let maxStep = 0;
  while (p.shown < target && t < limitMs) {
    const next = revealStep(p, target, frameMs);
    maxStep = Math.max(maxStep, next.shown - p.shown);
    p = next;
    t += frameMs;
  }
  return { t, maxStep, p };
};

describe("revealStep", () => {
  it("never overshoots and stops at the target", () => {
    expect(revealStep({ shown: 10, cps: 300 }, 10, 33)).toEqual({ shown: 10, cps: 0 });
    expect(revealStep({ shown: 9.9, cps: 300 }, 10, 1000).shown).toBe(10);
  });
  it("moves at least the floor speed", () => {
    expect(revealStep({ shown: 0, cps: 0 }, 1, 1000).shown).toBe(1);
    expect(revealStep({ shown: 0, cps: 0 }, 10_000, 1000).shown).toBeGreaterThanOrEqual(REVEAL_BASE_CPS);
  });
  it("ramps its pace up over several frames instead of sprinting at once", () => {
    const first = revealStep({ shown: 0, cps: REVEAL_BASE_CPS }, 3000, 16);
    expect(first.cps).toBeLessThan(REVEAL_MAX_CPS / 4);
    let p: RevealPace = first;
    for (let i = 0; i < 40; i++) p = revealStep(p, 3000, 16);
    expect(p.cps).toBeGreaterThan(first.cps * 3);
  });
  it("never types faster than its cap", () => {
    const { maxStep } = typeOut(50_000);
    expect(maxStep).toBeLessThanOrEqual((REVEAL_MAX_CPS * 16) / 1000 + 1e-9);
  });
  it("types a 2000-char block out in under three seconds", () => {
    expect(typeOut(2000, 33).t).toBeLessThan(3000);
  });
});

describe("riseStep", () => {
  const run = (offset: number, frameMs = 16) => {
    let r = { offset, vel: 0 };
    let t = 0;
    const path = [offset];
    while (r.offset !== 0 && t < 5000) {
      r = riseStep(r, frameMs);
      path.push(r.offset);
      t += frameMs;
    }
    return { t, path };
  };
  it("starts from rest — the first frame moves less than the next ones", () => {
    const { path } = run(22);
    expect(path[0] - path[1]).toBeLessThan(path[2] - path[3]);
  });
  it("only ever moves up, and settles a one-line rise within ~0.7 s", () => {
    const { t, path } = run(22);
    for (let i = 1; i < path.length; i++) expect(path[i]).toBeLessThanOrEqual(path[i - 1]);
    expect(t).toBeLessThan(700);
  });
  it("never moves down even when already rising fast past a small offset", () => {
    const r = riseStep({ offset: 2, vel: -400 }, 16);
    expect(r.offset).toBeLessThanOrEqual(2);
    expect(r.vel).toBeLessThanOrEqual(0);
  });
  it("is at rest once in place", () => {
    expect(riseStep({ offset: 0, vel: -50 }, 16)).toEqual({ offset: 0, vel: 0 });
  });
});

describe("safePartial", () => {
  it("closes an open code fence so the code streams as code", () => {
    expect(safePartial("Fix:\n\n```ts\nconst a = 1;")).toBe("Fix:\n\n```ts\nconst a = 1;\n```");
  });
  it("leaves closed fences alone", () => {
    const t = "```ts\nx\n```\n\nDone";
    expect(safePartial(t)).toBe(t);
  });
  it("closes an unmatched bold or inline code in the last paragraph", () => {
    expect(safePartial("the **bol")).toBe("the **bol**");
    expect(safePartial("call `foo")).toBe("call `foo`");
  });
  it("keeps the trailing paragraph instead of dropping it", () => {
    expect(safePartial("First.\n\nSecond being writ")).toBe("First.\n\nSecond being writ");
  });
  it("holds back a last line that would flip the line above into a heading or a rule", () => {
    expect(safePartial("Some text\n-")).toBe("Some text\n");
    expect(safePartial("Some text\n==")).toBe("Some text\n");
    expect(safePartial("Intro\n\n#")).toBe("Intro\n\n");
    expect(safePartial("Intro\n\n## ")).toBe("Intro\n\n");
    expect(safePartial("Steps:\n1.")).toBe("Steps:\n");
    expect(safePartial("| a | b |\n|---|")).toBe("| a | b |\n");
  });
  it("lets a marker through once its words start", () => {
    expect(safePartial("Steps:\n- fi")).toBe("Steps:\n- fi");
    expect(safePartial("Intro\n\n## Ti")).toBe("Intro\n\n## Ti");
  });
  it("holds a bare fence opener, then streams the block as code", () => {
    expect(safePartial("Run:\n``")).toBe("Run:\n");
    expect(safePartial("Run:\n```sh")).toBe("Run:\n");
    expect(safePartial("Run:\n```sh\npnpm")).toBe("Run:\n```sh\npnpm\n```");
  });
  it("shows a link being written as its words alone", () => {
    expect(safePartial("See [the docs](https://exa")).toBe("See the docs");
    expect(safePartial("See [the do")).toBe("See the do");
    expect(safePartial("See [the docs](https://example.com) now")).toBe("See [the docs](https://example.com) now");
  });
});

describe("safePartial — code is never counted as markup", () => {
  it("leaves ** inside inline code alone (globs, **kwargs, exponents)", () => {
    for (const t of [
      "Use `src/**/*.ts` to",
      "The include pattern `src/**/*.test.ts` picks up",
      "Pass `**kwargs` through to the helper",
      "Compute `2**10` then",
    ])
      expect(safePartial(t)).toBe(t);
  });
  it("leaves ** inside a closed fenced block alone — and appends nothing after the block", () => {
    const block = "Intro\n\n```python\ndef f(**kwargs):\n    return 2**10\n```";
    expect(safePartial(block + "\nThen run")).toBe(block + "\nThen run");
    expect(safePartial(block + "\n")).toBe(block + "\n");
    expect(safePartial(block)).toBe(block);
  });
  it("ignores an odd backtick inside a fenced block", () => {
    const t = "```js\nconst s = `a;\n```\n\nok";
    expect(safePartial(t)).toBe(t);
  });
  it("a blank line inside a code block does not start the paragraph there", () => {
    const t = "Done.\n\n```py\na = 1\n\nb = 2**3\n```\nAnd `x` too";
    expect(safePartial(t)).toBe(t);
  });
  it("still closes bold opened outside the code, and an open code span holding **", () => {
    expect(safePartial("**Note** use `a**b` and **more")).toBe("**Note** use `a**b` and **more**");
    expect(safePartial("Pass `**kwargs")).toBe("Pass `**kwargs`");
    expect(safePartial("**Run `npm t")).toBe("**Run `npm t`**");
  });
  it("closes an open span with its own run of backticks", () => {
    expect(safePartial("use ``a`b")).toBe("use ``a`b``");
  });
  it("closes bold against the last word, not after a line break", () => {
    expect(safePartial("the **bol\n")).toBe("the **bol**\n");
  });
  it("closes a fence with the run that opened it, and reads ```js``` as inline code", () => {
    expect(safePartial("````md\n```js\nx")).toBe("````md\n```js\nx\n````");
    expect(safePartial("Use\n```js``` here")).toBe("Use\n```js``` here");
  });
  it("leaves a bracket inside inline code alone", () => {
    expect(safePartial("see `a[0")).toBe("see `a[0`");
  });
});

describe("safePartial — linear time", () => {
  it("handles crafted 20k-character lines fast (no quadratic backtracking)", () => {
    const N = 20_000;
    const inputs = [
      "|" + " ".repeat(N) + "x",
      "```" + " ".repeat(N) + "`",
      "~~~" + " ".repeat(N) + "~x",
      "[".repeat(N) + "]",
      "[".repeat(N) + "](" + "a".repeat(N),
      "```\n" + "[".repeat(N) + "]".repeat(N) + "\n```\n",
      "a " + " ``".repeat(N / 2) + " `",
      "**".repeat(N) + "x",
    ];
    const t0 = performance.now();
    for (const t of inputs) safePartial(t);
    expect(performance.now() - t0).toBeLessThan(150);
  });
});

/** Does a cut text end on the first half of a surrogate pair (a lone half: a replacement glyph)? */
const endsOnHalfPair = (s: string) => {
  const c = s.charCodeAt(s.length - 1);
  return c >= 0xd800 && c <= 0xdbff;
};
const ACCENT = String.fromCharCode(0x301);

type Segments = { segment(s: string): Iterable<{ index: number }> };
const fullText = new (Intl as unknown as { Segmenter: new (l?: string, o?: { granularity: "grapheme" }) => Segments }).Segmenter(
  undefined,
  { granularity: "grapheme" },
);
/** Every cut of `s` that is not the start of the WHOLE text's cluster around it (the largest
 *  boundary <= n), or that steps back from the one before — the first few, as [n, cut, want]. */
function offClusterCuts(s: string): [number, number, number][] {
  const bounds = [...fullText.segment(s)].map((x) => x.index).concat(s.length);
  const bad: [number, number, number][] = [];
  let b = 0;
  let prev = 0;
  for (let n = 0; n <= s.length && bad.length < 5; n++) {
    while (b + 1 < bounds.length && bounds[b + 1] <= n) b++;
    const got = graphemeCut(s, n);
    if (got !== bounds[b] || got < prev) bad.push([n, got, bounds[b]]);
    prev = got;
  }
  return bad;
}
/** Deterministic pseudo-random strings made of `pieces`. */
function randomTexts(pieces: string[], count: number, minPieces: number, maxPieces: number): string[] {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: count }, () => {
    let s = "";
    const len = minPieces + Math.floor(rnd() * (maxPieces - minPieces));
    for (let i = 0; i < len; i++) s += pieces[Math.floor(rnd() * pieces.length)];
    return s;
  });
}

describe("graphemeCut", () => {
  it("never cuts a surrogate pair in half", () => {
    const s = "Done 🎉 ok";
    expect(endsOnHalfPair(s.slice(0, 6))).toBe(true); // what a raw cut would show
    expect(graphemeCut(s, 6)).toBe(5);
    expect(graphemeCut(s, 7)).toBe(7);
    for (let n = 0; n <= s.length; n++) expect(endsOnHalfPair(s.slice(0, graphemeCut(s, n)))).toBe(false);
  });
  it("never cuts inside an emoji sequence, a flag or an accented letter", () => {
    const fam = "a👨‍👩‍👧b"; // a ZWJ sequence of 8 code units after "a"
    for (let n = 2; n <= 8; n++) expect(graphemeCut(fam, n)).toBe(1);
    expect(graphemeCut(fam, 9)).toBe(9);
    expect(graphemeCut("🇫🇷!", 2)).toBe(0);
    expect(graphemeCut("e" + ACCENT + "x", 1)).toBe(0);
    expect(graphemeCut("a" + String.fromCharCode(13, 10) + "b", 2)).toBe(1); // CR LF is one
  });
  it("never passes n, never shrinks as n grows, and keeps the ends", () => {
    const s = "x😀y👍🏽z🇯🇵—e" + ACCENT + " end";
    let prev = 0;
    for (let n = 0; n <= s.length; n++) {
      const c = graphemeCut(s, n);
      expect(c).toBeLessThanOrEqual(n);
      expect(c).toBeGreaterThanOrEqual(prev);
      prev = c;
    }
    expect(graphemeCut(s, -3)).toBe(0);
    expect(graphemeCut(s, s.length + 5)).toBe(s.length);
  });
  it("keeps every flag whole in a run of flags, however long the run", () => {
    // A flag is a PAIR of regional indicators, paired from the start of their run: a look at the
    // text that starts mid-run pairs every flag after it wrongly.
    const fr = "🇫🇷".repeat(13);
    expect(graphemeCut(fr, 49)).toBe(48);
    expect(graphemeCut(fr, 50)).toBe(48);
    expect(offClusterCuts("🇫🇷".repeat(20))).toEqual([]);
    expect(offClusterCuts("x" + "🇫🇷🇩🇪🇺🇸🇯🇵🇬🇧".repeat(6))).toEqual([]);
    expect(offClusterCuts("EU: 🇦🇹🇧🇪🇧🇬🇭🇷🇨🇾🇨🇿🇩🇰🇪🇪🇫🇮🇫🇷🇩🇪🇬🇷🇭🇺🇮🇪🇮🇹🇱🇻🇱🇹🇱🇺🇲🇹🇳🇱🇵🇱🇵🇹🇷🇴🇸🇰🇸🇮🇪🇸🇸🇪 done")).toEqual([]);
    // Runs far longer than the look around a cut, with nothing plain before them — an odd one
    // (its last indicator is alone) included.
    expect(offClusterCuts("🇫🇷".repeat(200))).toEqual([]);
    expect(offClusterCuts("中".repeat(200) + "🇺" + "🇫🇷".repeat(120) + "中" + "🇺🇸".repeat(77))).toEqual([]);
  });
  it("cuts long runs with nothing plain in them at whole characters too", () => {
    expect(offClusterCuts("中文".repeat(150) + "🎉".repeat(80) + "👨‍👩‍👧".repeat(30) + "한국어".repeat(40))).toEqual([]);
    const zalgo = "e" + ACCENT.repeat(600) + "x";
    expect(graphemeCut(zalgo, 450)).toBe(0); // one cluster: nothing of it shows before it is whole
    expect(offClusterCuts(zalgo)).toEqual([]);
  });
  it("matches the whole text's own clusters on mixed text, cut by cut", () => {
    const mixed = ["a", "b", " ", "\n", String.fromCharCode(13, 10), "é", "e" + ACCENT, "😀", "👍🏽", "👨‍👩‍👧", "🏳️‍🌈", "1️⃣",
      "🇫🇷", "🇩🇪", "🇺", "𝔸", "中", "**", "`", "#", "각", String.fromCharCode(0x915, 0x94d, 0x937), String.fromCharCode(0x200d)];
    for (const s of randomTexts(mixed, 300, 0, 120)) expect(offClusterCuts(s), JSON.stringify(s)).toEqual([]);
    // Nothing plain at all: every cut looks back past the anchors it would use.
    const heavy = ["😀", "🎉", "👍🏽", "👨‍👩‍👧", "🇫🇷", "🇩🇪", "🇺", "中", ACCENT, "각", "𝔸", "é", String.fromCharCode(0x200d)];
    for (const s of randomTexts(heavy, 60, 100, 300)) expect(offClusterCuts(s), JSON.stringify(s)).toEqual([]);
  });
});

describe("revealCut / keptCut — what is on screen never blinks out", () => {
  it("a character drawn whole that the next delta extends stays drawn until its cluster is due", () => {
    const cases: [before: string, after: string][] = [
      ["Attention ⚠", "Attention ⚠️ please"],
      ["ok 👍", "ok 👍🏽"],
      ["fam 👨", "fam 👨‍👩‍👧"],
      ["flag 🇫", "flag 🇫🇷"],
      ["cafe", "cafe" + ACCENT],
    ];
    for (const [before, after] of cases) {
      // What a bare cut would do: go back to the start of the cluster, a glyph already seen gone.
      expect(graphemeCut(after, before.length)).toBeLessThan(before.length);
      let cut = keptCut(before, after, before.length);
      expect(cut).toBe(before.length);
      for (let k = before.length; k <= after.length; k++) {
        const next = revealCut(after, k, cut);
        expect(next).toBeGreaterThanOrEqual(cut);
        expect(next).toBeLessThanOrEqual(k);
        expect(endsOnHalfPair(after.slice(0, next))).toBe(false);
        cut = next;
      }
      expect(cut).toBe(after.length);
    }
  });
  it("holds nothing of another text, nor anything past what is due", () => {
    expect(keptCut("ok ", "ok🎉", 3)).toBe(0); // its start changed: 3 is mid-pair there
    expect(keptCut("abc", "ab", 3)).toBe(0);
    expect(keptCut("abc", "abcd", 2)).toBe(2);
    expect(keptCut("abc", "abcd", 0)).toBe(0);
    expect(revealCut("ok 👍🏽", 2, 5)).toBe(2);
    expect(revealCut("Done 🎉 ok", 6, 0)).toBe(5);
  });
});

describe("openStep", () => {
  it("is the rise's spring while under its speed cap", () => {
    const r = { offset: 10, vel: 0 };
    expect(openStep(r, 16, 18, 420)).toEqual(riseStep(r, 16, 18));
  });
  it("never closes faster than its cap, and settles", () => {
    let r = { offset: 400, vel: 0 };
    let t = 0;
    while (r.offset > 0 && t < 5000) {
      const next = openStep(r, 16, 18, 420);
      expect(r.offset - next.offset).toBeLessThanOrEqual((420 * 16) / 1000 + 1e-9);
      expect(next.offset).toBeLessThanOrEqual(r.offset);
      r = next;
      t += 16;
    }
    expect(r).toEqual({ offset: 0, vel: 0 });
    // 400 px at 420 px/s takes about a second — capped, so it cannot be much faster.
    expect(t).toBeGreaterThanOrEqual(900);
  });
});

// ---- which text reveals, and from where ------------------------------------------------------

const block = (text: string) => ({ type: "text" as const, text });
const aTurn = (id: string, texts: string[], over: Partial<Turn> = {}): Turn => ({
  id,
  role: "assistant",
  status: "final",
  streamingText: "",
  streamingThinking: "",
  blocks: texts.map(block),
  parentToolUseId: null,
  hasThinking: false,
  ...over,
});
const uTurn = (id: string, text: string, over: Partial<Turn> = {}): Turn => ({
  id,
  role: "user",
  status: "final",
  streamingText: text,
  streamingThinking: "",
  blocks: [],
  parentToolUseId: null,
  hasThinking: false,
  ...over,
});
const shape = (turns: Turn[], subThreads: Record<string, string[]> = {}) => ({
  timeline: turns.filter((t) => t.parentToolUseId === null).map((t) => ({ kind: "turn" as const, id: t.id })),
  turns: Object.fromEntries(turns.map((t) => [t.id, t])),
  subThreads,
});

describe("findReveal", () => {
  const r = (text: string, tail: BlockRef | null = null) => ({ text, tail });
  const yes = () => true;
  it("finds the same text, newest first, trailing whitespace aside", () => {
    const a = r("Same words.");
    const b = r("Same words.\n");
    expect(findReveal([a, b], "Same words.", yes)).toBe(b);
    expect(findReveal([a], "Same words.\n\n", yes)).toBe(a);
  });
  it("never adopts another message that only opens with the same words", () => {
    const old = r("Now let me check the CSS for the sidebar layout.");
    expect(findReveal([old], "Now let me check the", yes)).toBeUndefined();
    const short = r("Now let me check");
    expect(findReveal([short], "Now let me check the build output", yes)).toBeUndefined();
  });
  it("carries a finalized block on from the live tail that was typing it — that tail only", () => {
    const tail = r("Hello there, this reply is bei", { turn: "a2", block: 0 });
    expect(findReveal([tail], "Hello there, this reply is being typed.", (at) => at.turn === "a2")).toBe(tail);
    expect(findReveal([tail], "Hello there, this reply is being typed.", () => false)).toBeUndefined();
  });
  it("carries a live tail's reveal on by its own block only — even on the very same text", () => {
    const tail = r("Now let me check the", { turn: "a2", block: 0 });
    expect(findReveal([tail], "Now let me check the", (at) => at.block === 0)).toBe(tail);
    // The next block, opening with exactly what the tail showed last, is not that tail's.
    expect(findReveal([tail], "Now let me check the", () => false)).toBeUndefined();
    // …while a text with no tail's block (a block mounted again) still matches on the same text.
    const copy = r("Now let me check the");
    expect(findReveal([copy, tail], "Now let me check the", () => false)).toBe(copy);
  });
});

describe("streamingBlockOf / isSameBlock / stillTyping / typesOn", () => {
  const live = aTurn("a2", ["Earlier block."], { status: "streaming", streamingText: "Typing the sec" });
  const sub = aTurn("s1", [], { status: "streaming", streamingText: "Sub-agent words", parentToolUseId: "tu1" });
  const entry = shape([uTurn("u1", "go"), live, sub], { tu1: ["s1"] });
  it("names the turn and the index the tail's block will take", () => {
    expect(streamingBlockOf(entry, "Typing the sec")).toEqual({ turn: "a2", block: 1 });
    expect(streamingBlockOf(entry, "Sub-agent words")).toEqual({ turn: "s1", block: 0 });
    expect(streamingBlockOf(entry, "go")).toBeNull(); // a user turn's text is no tail
  });
  it("recognizes the tail's own block once finalized, and the tail while it streams", () => {
    const at = { turn: "a2", block: 1 };
    expect(isSameBlock(entry, at, "Typing the sec", true)).toBe(true);
    const done = shape([uTurn("u1", "go"), aTurn("a2", ["Earlier block.", "Typing the second block."])]);
    expect(isSameBlock(done, at, "Typing the second block.", false)).toBe(true);
    expect(isSameBlock(done, at, "Earlier block.", false)).toBe(false);
    expect(isSameBlock(done, at, "Typing the sec", true)).toBe(false);
  });
  it("tells a tail still typing its block from one that moved on to the next", () => {
    const at = { turn: "a2", block: 1 };
    expect(stillTyping(entry, at, "Typing the sec")).toBe(true);
    expect(stillTyping(entry, at, "Typing the s")).toBe(false); // not what the turn holds now
    // Its block finalized, and the buffer already types the next one — with the same words.
    const moved = shape([
      uTurn("u1", "go"),
      aTurn("a2", ["Earlier block.", "Typing the second block."], { status: "streaming", streamingText: "Typing the sec" }),
    ]);
    expect(stillTyping(moved, at, "Typing the sec")).toBe(false);
    expect(stillTyping(moved, { turn: "a2", block: 2 }, "Typing the sec")).toBe(true);
    // Another turn streaming the same words is not this tail; nor is a turn that is gone.
    const twin = shape([uTurn("u1", "go"), live, aTurn("a3", [], { status: "streaming", streamingText: "Typing the sec" })]);
    expect(stillTyping(twin, { turn: "a3", block: 0 }, "Typing the sec")).toBe(true);
    expect(stillTyping(shape([uTurn("u1", "go")]), at, "Typing the sec")).toBe(false);
  });
  it("tells a tail typing on from one whose buffer now types another block", () => {
    const at = { turn: "a2", block: 1 };
    const typing = (texts: string[], streamingText: string) =>
      shape([uTurn("u1", "go"), aTurn("a2", texts, { status: "streaming", streamingText })]);
    const earlier = ["Earlier block."];
    // The same text, more of it, or a start of it typed again (a replay): the same block.
    expect(typesOn(typing(earlier, "Typing the sec"), at, "Typing the sec", "Typing the sec")).toBe(true);
    expect(typesOn(typing(earlier, "Typing the second"), at, "Typing the sec", "Typing the second")).toBe(true);
    expect(typesOn(typing(earlier, "Typing"), at, "Typing the sec", "Typing")).toBe(true);
    // Its block finalized: never the same block, even with the very same words.
    const moved = typing([...earlier, "Typing the second block."], "Typing the sec");
    expect(typesOn(moved, at, "Typing the sec", "Typing the sec")).toBe(false);
    // Other words with no block finalized: a replay cleared the buffer for the next block.
    expect(typesOn(typing(earlier, "Done. It works."), at, "Typing the sec", "Done. It works.")).toBe(false);
    // A replay typing a block the turn already holds again: a start of it is the next block…
    const held = ["Earlier block.", "Now let me check the CSS for the sidebar."];
    const atHeld = { turn: "a2", block: 2 };
    expect(typesOn(typing(held, "Now let me"), atHeld, "Now let me check the CSS", "Now let me")).toBe(false);
    // …while that replay typing on is still that block.
    expect(typesOn(typing(held, "Now let me check the CSS for"), atHeld, "Now let me check the CSS", "Now let me check the CSS for")).toBe(true);
  });
});

describe("newestRunText / runIsLive / revealStartsHidden", () => {
  it("is the newest text of the run since the last prompt", () => {
    const e = shape([uTurn("u1", "a"), aTurn("a1", ["old"]), uTurn("u2", "b"), aTurn("a2", ["mid", "newest"]), aTurn("a3", [])]);
    expect(newestRunText(e)).toBe("newest");
    expect(newestRunText(shape([uTurn("u1", "a"), aTurn("a1", ["old"]), uTurn("u2", "b")]))).toBeNull();
  });
  it("looks past a message injected mid-run, and past sub-agent turns", () => {
    const e = shape([
      uTurn("u1", "a"),
      aTurn("a1", ["reply"]),
      uTurn("u2", "also this", { injectedMidTurn: true }),
      aTurn("s1", ["sub text"], { parentToolUseId: "tu" }),
    ]);
    expect(newestRunText(e)).toBe("reply");
  });
  it("names the prompt that opened the run, past injected messages", () => {
    const e = shape([
      uTurn("u1", "a"),
      aTurn("a1", ["old"]),
      uTurn("u2", "b"),
      aTurn("a2", ["mid"]),
      uTurn("i1", "also", { injectedMidTurn: true }),
      aTurn("a3", ["newest"]),
      aTurn("a4", []),
    ]);
    expect(currentRun(e)).toEqual({ start: "u2", newest: "newest" });
    expect(currentRun(shape([uTurn("u1", "a"), aTurn("a1", ["x"]), uTurn("u2", "b")]))).toEqual({ start: "u2", newest: null });
    expect(currentRun(shape([aTurn("a1", ["no prompt before me"])]))).toEqual({ start: "", newest: "no prompt before me" });
  });
  it("a run is live while busy and shortly after a send or its end", () => {
    expect(runIsLive(true, null, null)).toBe(true);
    expect(runIsLive(false, null, null)).toBe(false);
    expect(runIsLive(false, 500, null)).toBe(true);
    expect(runIsLive(false, 60_000, null)).toBe(false);
    expect(runIsLive(false, null, 100)).toBe(true);
  });
  it("only a live tail or the run's newest text starts hidden — never history", () => {
    const base = { enabled: true, settled: true, streaming: false, runLive: true, newestText: "newest" };
    expect(revealStartsHidden(base, "newest")).toBe(true);
    expect(revealStartsHidden(base, "an older reply")).toBe(false);
    expect(revealStartsHidden({ ...base, runLive: false }, "newest")).toBe(false);
    expect(revealStartsHidden({ ...base, settled: false }, "newest")).toBe(false);
    expect(revealStartsHidden({ ...base, streaming: true, newestText: null }, "a tail")).toBe(true);
    expect(revealStartsHidden({ ...base, enabled: false, streaming: true }, "a tail")).toBe(false);
  });
  it("the run's newest text already shown does not start hidden again", () => {
    const base = { enabled: true, settled: true, streaming: false, runLive: true, newestText: "newest" };
    expect(revealStartsHidden({ ...base, shownBefore: true }, "newest")).toBe(false);
    expect(revealStartsHidden({ ...base, shownBefore: false }, "newest")).toBe(true);
  });
  it("nothing mounting with a region the user just opened starts hidden — a live tail included", () => {
    const base = { enabled: true, settled: true, streaming: false, runLive: true, newestText: "newest", quiet: true };
    expect(revealStartsHidden(base, "newest")).toBe(false);
    expect(revealStartsHidden({ ...base, streaming: true }, "a tail")).toBe(false);
  });
});

// ---- the mounted thread ------------------------------------------------------------------------

/** Animation frames run by hand (each `tick` advances the clock by `ms`). */
let frames: FrameRequestCallback[] = [];
let clock = 0;
function tick(n = 1, ms = 16) {
  for (let i = 0; i < n; i++) {
    clock += ms;
    const due = frames;
    frames = [];
    act(() => due.forEach((f) => f(clock)));
  }
}

function mount(el: ReactElement) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(el));
  return {
    container,
    text: () => container.textContent ?? "",
    render: (next: ReactElement) => act(() => root.render(next)),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function seed(conv: string, turns: Turn[], over: Partial<SessionEntry> = {}) {
  useConversationStore.getState().ensureSession(conv);
  const s = useConversationStore.getState();
  const e = s.sessions[conv];
  useConversationStore.setState({ sessions: { ...s.sessions, [conv]: { ...e, ...shape(turns), ...over } } });
}
function setBusy(conv: string, busy: boolean) {
  const s = useConversationStore.getState();
  const e = s.sessions[conv];
  useConversationStore.setState({ sessions: { ...s.sessions, [conv]: { ...e, state: { ...e.state, busy } } } });
}
const md = (session: string, text: string, streaming = false, key?: string) =>
  createElement(SmoothMarkdown, { session, text, streaming, key });

let convSeq = 0;
const nextConv = () => `reveal-${++convSeq}`;

beforeEach(() => {
  reduceMotion = false;
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    frames.push(f);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  useDisplay.setState({ smoothStreaming: true });
});
afterEach(() => {
  tick(200, 100); // let every reveal finish, so the shared clock is idle for the next test
  vi.unstubAllGlobals();
});

describe("SmoothMarkdown — history mounted after the thread settled shows at once", () => {
  const OLD = "An older reply, from a round loaded from disk.";
  const NEW = "The newest reply of the current run.";

  it("a text of a past round (a fold opened, clean output toggled) is whole at once", () => {
    const conv = nextConv();
    seed(conv, [uTurn("u1", "a"), aTurn("a1", [OLD]), uTurn("u2", "b"), aTurn("a2", [NEW])]);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const m = mount(md(conv, OLD));
    expect(m.text()).toBe(OLD);
    m.unmount();
  });

  it("during a live run, only the run's newest text landing whole is revealed", () => {
    const conv = nextConv();
    seed(conv, [uTurn("u1", "a"), aTurn("a1", [OLD]), uTurn("u2", "b"), aTurn("a2", ["Some mid-run prose.", NEW])]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const old = mount(md(conv, OLD));
    const mid = mount(md(conv, "Some mid-run prose."));
    const fresh = mount(md(conv, NEW));
    expect(old.text()).toBe(OLD);
    expect(mid.text()).toBe("Some mid-run prose.");
    expect(fresh.text()).toBe("");
    tick(120);
    expect(fresh.text()).toBe(NEW);
    [old, mid, fresh].forEach((m) => m.unmount());
  });

  it("the run's newest text, on screen before the thread settled, never re-types when it remounts", () => {
    // Clean output, mid-run: the round ends on prose T while the next tool call still streams.
    // When the call lands, T moves from the clear zone into the work — another parent, a remount.
    const conv = nextConv();
    const T = "Now let me run the tests to check the change.";
    seed(conv, [uTurn("u1", "a"), aTurn("a1", [T])]);
    setBusy(conv, true);
    noteThreadMount(conv);
    const m = mount(createElement("div", null, md(conv, T, false, "final")));
    expect(m.text()).toBe(T);
    noteThreadSettled(conv);
    m.render(createElement("section", null, md(conv, T, false, "visible")));
    expect(m.text()).toBe(T);
    // …and again, into an open Work fold.
    m.render(createElement("article", null, md(conv, T, false, "folded")));
    expect(m.text()).toBe(T);
    m.unmount();
  });

  it("the newest text of a NEW run still types out, even with the same words as the last one", () => {
    const conv = nextConv();
    const SAME = "All done, the tests pass.";
    seed(conv, [uTurn("u1", "a"), aTurn("a1", [SAME])]);
    setBusy(conv, true);
    noteThreadMount(conv);
    const before = mount(md(conv, SAME));
    noteThreadSettled(conv);
    before.unmount();
    seed(conv, [uTurn("u1", "a"), aTurn("a1", [SAME]), uTurn("u2", "again"), aTurn("a2", [SAME])]);
    const fresh = mount(md(conv, SAME));
    expect(fresh.text()).toBe("");
    tick(120);
    expect(fresh.text()).toBe(SAME);
    // Once on screen, it remounts whole.
    fresh.render(createElement("section", null, md(conv, SAME, false, "moved")));
    expect(fresh.text()).toBe(SAME);
    fresh.unmount();
  });

  it("remounting more texts than the reveal list holds never re-types them", () => {
    const conv = nextConv();
    const texts = Array.from({ length: 50 }, (_, i) => `Reply number ${i} of a long conversation.`);
    seed(conv, texts.flatMap((t, i) => [uTurn(`u${i}`, "q"), aTurn(`a${i}`, [t])]));
    noteThreadMount(conv);
    const all = (wrap: string) => createElement(wrap, null, ...texts.map((t, i) => md(conv, t, false, `k${i}`)));
    const m = mount(all("div"));
    noteThreadSettled(conv);
    // The clean-output toggle: another tree at the same place remounts every text.
    m.render(all("section"));
    expect(m.text()).toBe(texts.join(""));
    m.unmount();
  });
});

describe("SmoothMarkdown — a live tail and the block it becomes", () => {
  it("never borrows an older block's reveal that opens with the same words", () => {
    const conv = nextConv();
    const OLD = "Now let me check the CSS for the sidebar layout and its spacing.";
    const TAIL = "Now let me check the";
    seed(conv, [uTurn("u1", "a"), aTurn("a1", [OLD]), uTurn("u2", "b"), aTurn("a2", [], { status: "streaming", streamingText: TAIL })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    const old = mount(md(conv, OLD));
    noteThreadSettled(conv);
    const tail = mount(md(conv, TAIL, true));
    expect(tail.text()).toBe(""); // types from its first character, none shown at once
    old.render(md(conv, OLD)); // the old block re-renders on its own
    expect(old.text()).toBe(OLD);
    expect(tail.text()).toBe("");
    tick(60);
    expect(tail.text()).toBe(TAIL);
    expect(old.text()).toBe(OLD);
    old.unmount();
    tail.unmount();
  });

  it("the finalized block carries on from where its tail had got to", () => {
    const conv = nextConv();
    const TAIL = "Hello there, this reply is being typed out at a steady pace, word after word";
    const FINAL = TAIL + ", until it ends.";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: TAIL })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const view = (finalized: boolean) =>
      createElement(Fragment, null, finalized ? md(conv, FINAL, false, "b0") : null, finalized ? null : md(conv, TAIL, true, "tail"));
    const m = mount(view(false));
    tick(8);
    const got = m.text().length;
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThan(TAIL.length);
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [FINAL], { status: "streaming" })]);
    m.render(view(true));
    const now = m.text().length;
    expect(now).toBeGreaterThanOrEqual(got); // neither restarts from nothing…
    expect(now).toBeLessThan(FINAL.length); // …nor jumps to the end
    tick(200);
    expect(m.text()).toBe(FINAL);
    m.unmount();
  });

  it("a delta that extends the last character on screen never blinks it out", () => {
    const conv = nextConv();
    const TAIL = "Thumbs up 👍";
    const MORE = "Thumbs up 👍🏽 and on we go";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: TAIL })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const m = mount(md(conv, TAIL, true));
    tick(60);
    expect(m.text()).toBe(TAIL); // caught up with all that arrived
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: MORE })]);
    m.render(md(conv, MORE, true));
    // The skin tone continues the thumb's cluster: a bare cut would go back to "Thumbs up ".
    expect(m.text()).toBe(TAIL);
    for (let i = 0; i < 60; i++) {
      tick();
      expect(m.text().startsWith(TAIL)).toBe(true);
      expect(endsOnHalfPair(m.text())).toBe(false);
    }
    expect(m.text()).toBe(MORE);
    m.unmount();
  });

  it("the finalized block keeps the character its tail had drawn last, when it extends it", () => {
    const conv = nextConv();
    const TAIL = "The family: 👨";
    const FINAL = "The family: 👨‍👩‍👧, all here.";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: TAIL })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const view = (finalized: boolean) =>
      createElement(Fragment, null, finalized ? md(conv, FINAL, false, "b0") : null, finalized ? null : md(conv, TAIL, true, "tail"));
    const m = mount(view(false));
    tick(60);
    expect(m.text()).toBe(TAIL);
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [FINAL], { status: "streaming" })]);
    m.render(view(true));
    expect(m.text()).toBe(TAIL); // carried on from the tail, the man still drawn
    tick(200);
    expect(m.text()).toBe(FINAL);
    m.unmount();
  });

  it("a fold opened mid-run, full of history, does not lose the tail's place for its hand-off", () => {
    // History is never kept in the reveal list: a fold holding more texts than the list keeps
    // would otherwise push the live tail out of it, and the block that tail becomes would type
    // itself again from nothing.
    const conv = nextConv();
    const TAIL = "Hello there, this reply is being typed out at a steady pace, word after word";
    const FINAL = TAIL + ", until it ends.";
    const past = Array.from({ length: 50 }, (_, i) => `Earlier step number ${i} of this run, already read.`);
    seed(conv, [uTurn("u1", "a"), aTurn("a2", past, { status: "streaming", streamingText: TAIL })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const fold = (open: boolean) =>
      open ? createElement(QuietMount, { key: "fold", children: past.map((t, i) => md(conv, t, false, `p${i}`)) }) : null;
    const view = (open: boolean, finalized: boolean) =>
      createElement(
        Fragment,
        null,
        fold(open),
        finalized ? md(conv, FINAL, false, "b") : null,
        finalized ? null : md(conv, TAIL, true, "tail"),
      );
    const m = mount(view(false, false));
    tick(8);
    const got = m.text().length;
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThan(TAIL.length);
    // The user opens the run's fold: fifty texts mount at once, whole.
    m.render(view(true, false));
    expect(m.text().startsWith(past.join(""))).toBe(true);
    const before = m.text().length - past.join("").length;
    expect(before).toBeGreaterThanOrEqual(got);
    expect(before).toBeLessThan(TAIL.length);
    // The tail finalizes: its block carries on from where the tail had got to.
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [...past, FINAL], { status: "streaming" })]);
    m.render(view(true, true));
    const now = m.text().length - past.join("").length;
    expect(now).toBeGreaterThanOrEqual(before); // neither restarts from nothing…
    expect(now).toBeLessThan(FINAL.length); // …nor jumps to the end
    tick(200);
    expect(m.text()).toBe(past.join("") + FINAL);
    m.unmount();
  });

  it("a tail that moves on to the next block without remounting starts that block over", () => {
    const conv = nextConv();
    const FIRST = "The first block, typed out in full.";
    const SECOND = "Second block starts";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: FIRST })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const m = mount(md(conv, FIRST, true, "tail"));
    tick(120);
    expect(m.text()).toBe(FIRST);
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [FIRST], { status: "streaming", streamingText: SECOND })]);
    m.render(md(conv, SECOND, true, "tail"));
    expect(m.text()).toBe("");
    tick(120);
    expect(m.text()).toBe(SECOND);
    m.unmount();
  });

  // The same, when the next block opens with the previous one's words — or all of them — and
  // its block finalizes in the same commit (a replayed batch): the tail still starts over, and
  // the next block's own hand-off still finds it.
  it.each([
    ["opens with a start of the previous one, in the same message", "Now let me check the", "same"],
    ["opens with a start of the previous one, in the group's next message", "Now let me check the", "next"],
    ["opens with all of the previous one's words", "Now let me check the CSS for the sidebar layout. Then its rows.", "same"],
    ["holds exactly the words the tail showed last, in the same message", "Now let me check the CSS for the sidebar layout.", "same"],
    ["holds exactly the words the tail showed last, in the group's next message", "Now let me check the CSS for the sidebar layout.", "next"],
  ])("a tail that moves on to a block that %s starts it over", (_, SECOND, where) => {
    const conv = nextConv();
    const FIRST = "Now let me check the CSS for the sidebar layout.";
    const MORE = SECOND + " And the spacing between them, row after row, until the end";
    const FINAL = MORE + ".";
    const next = where === "next";
    const tailTurn = next ? "a3" : "a2";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: FIRST })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    // Like an assistant group: its finalized blocks, then the live tail — kept mounted.
    const view = (blocks: string[], tail: string | null) =>
      createElement(Fragment, null, ...blocks.map((t, i) => md(conv, t, false, `b${i}`)), tail ? md(conv, tail, true, "tail") : null);
    const m = mount(view([], FIRST));
    tick(120);
    expect(m.text()).toBe(FIRST);
    // One commit: FIRST is finalized, and the tail already types the next block.
    const firstDone = (tail: string, over: Partial<Turn> = {}) =>
      next
        ? [aTurn("a2", [FIRST], { status: "final" }), aTurn("a3", [], { status: "streaming", streamingText: tail, ...over })]
        : [aTurn("a2", [FIRST], { status: "streaming", streamingText: tail, ...over })];
    seed(conv, [uTurn("u1", "a"), ...firstDone(SECOND)]);
    m.render(view([FIRST], SECOND));
    expect(m.text()).toBe(FIRST); // the finalized block whole; none of the next block at once
    tick(4);
    const typed = m.text().length - FIRST.length;
    expect(typed).toBeGreaterThan(0);
    expect(typed).toBeLessThan(SECOND.length);
    tick(120);
    expect(m.text()).toBe(FIRST + SECOND);
    // It types on…
    seed(conv, [uTurn("u1", "a"), ...firstDone(MORE)]);
    m.render(view([FIRST], MORE));
    tick(8);
    const got = m.text().length - FIRST.length;
    expect(got).toBeGreaterThanOrEqual(SECOND.length);
    expect(got).toBeLessThan(MORE.length);
    // …and once its block finalizes, that block carries on from where the tail had got to.
    seed(
      conv,
      next
        ? [uTurn("u1", "a"), aTurn("a2", [FIRST]), aTurn(tailTurn, [FINAL], { status: "streaming" })]
        : [uTurn("u1", "a"), aTurn("a2", [FIRST, FINAL], { status: "streaming" })],
    );
    m.render(view([FIRST, FINAL], null));
    const now = m.text().length - FIRST.length;
    expect(now).toBeGreaterThanOrEqual(got); // neither restarts from nothing…
    expect(now).toBeLessThan(FINAL.length); // …nor jumps to the end
    tick(200);
    expect(m.text()).toBe(FIRST + FINAL);
    m.unmount();
  });

  // The tail had shown only a start of its block, and the next block opens with exactly that
  // start: the finalized block carries on from the tail, the tail types the next block from 0.
  it.each([["same"], ["next"]])("a tail moving on to a block that opens with exactly what it showed last (%s message)", (where) => {
    const conv = nextConv();
    const FIRST = "Now let me check the CSS for the sidebar layout.";
    const SEEN = "Now let me";
    const MORE = SEEN + " fix the spacing between the rows, one after the other";
    const FINAL = MORE + ".";
    const next = where === "next";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: SEEN })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const view = (blocks: string[], tail: string | null) =>
      createElement(Fragment, null, ...blocks.map((t, i) => md(conv, t, false, `b${i}`)), tail ? md(conv, tail, true, "tail") : null);
    const m = mount(view([], SEEN));
    const tailText = () => {
      const all = m.container.querySelectorAll(".cv-smd");
      return all[all.length - 1]?.textContent ?? "";
    };
    tick(60);
    expect(m.text()).toBe(SEEN);
    const firstDone = (tail: string): Turn[] =>
      next
        ? [aTurn("a2", [FIRST], { status: "final" }), aTurn("a3", [], { status: "streaming", streamingText: tail })]
        : [aTurn("a2", [FIRST], { status: "streaming", streamingText: tail })];
    // One commit: FIRST finalized, and the tail already holds the next block's first words.
    seed(conv, [uTurn("u1", "a"), ...firstDone(SEEN)]);
    m.render(view([FIRST], SEEN));
    expect(tailText()).toBe(""); // none of the next block at once…
    expect(m.text()).toBe(SEEN); // …and FIRST carries on from where its tail had got to
    tick(200);
    expect(m.text()).toBe(FIRST + SEEN);
    // The next delta: the tail types on, it never drops what it shows.
    seed(conv, [uTurn("u1", "a"), ...firstDone(MORE)]);
    m.render(view([FIRST], MORE));
    expect(tailText()).toBe(SEEN);
    tick(8);
    const got = tailText().length;
    expect(got).toBeGreaterThan(SEEN.length);
    expect(got).toBeLessThan(MORE.length);
    // Its block finalizes: it carries on from the tail.
    seed(
      conv,
      next
        ? [uTurn("u1", "a"), aTurn("a2", [FIRST]), aTurn("a3", [FINAL], { status: "streaming" })]
        : [uTurn("u1", "a"), aTurn("a2", [FIRST, FINAL], { status: "streaming" })],
    );
    m.render(view([FIRST, FINAL], null));
    const now = m.text().length - FIRST.length;
    expect(now).toBeGreaterThanOrEqual(got);
    expect(now).toBeLessThan(FINAL.length);
    tick(200);
    expect(m.text()).toBe(FIRST + FINAL);
    m.unmount();
  });

  // A remote replay types again a block the history already holds; its end clears the buffer
  // without finalizing a block, and the same batch can bring the next block's first words.
  it.each([
    ["other words", "Done. The toggle works now."],
    ["a start of the block typed again", "Now let me"],
  ])("a replay typing a held block again, then the next block in one batch: it starts over (%s)", (_, NEXT) => {
    const conv = nextConv();
    const HELD = "Now let me check the CSS for the sidebar layout.";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [HELD], { status: "streaming" })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    const view = (blocks: string[], tail: string | null) =>
      createElement(Fragment, null, ...blocks.map((t, i) => md(conv, t, false, `b${i}`)), tail ? md(conv, tail, true, "tail") : null);
    const m = mount(view([HELD], null));
    noteThreadSettled(conv);
    const tailText = () => {
      const all = m.container.querySelectorAll(".cv-smd");
      return all.length > 1 ? (all[all.length - 1].textContent ?? "") : "";
    };
    // The replay types HELD again in the live buffer.
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [HELD], { status: "streaming", streamingText: HELD, bufferHydrated: true })]);
    m.render(view([HELD], HELD));
    tick(120);
    expect(tailText()).toBe(HELD);
    // One batch: HELD's end clears the buffer (no block added), the next block starts.
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [HELD], { status: "streaming", streamingText: NEXT, bufferHydrated: true })]);
    m.render(view([HELD], NEXT));
    expect(tailText()).toBe(""); // typed from its first character, none shown at once
    tick(120);
    expect(tailText()).toBe(NEXT);
    // Its block finalizes: it carries on from the tail, whole.
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [HELD, NEXT], { status: "streaming" })]);
    m.render(view([HELD, NEXT], null));
    expect(m.text()).toBe(HELD + NEXT);
    m.unmount();
  });

  it("a tick re-rendering the tail alone, after the store moved on, keeps its place for the hand-off", () => {
    // The tail holds its whole block, still typing it out; the block finalizes in the store, and
    // the tail's own tick renders it — with the text it held — before its parent re-renders.
    const conv = nextConv();
    const TEXT = "Hello there, this reply is being typed out at a steady pace, word after word.";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: TEXT })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const view = (finalized: boolean) =>
      createElement(Fragment, null, finalized ? md(conv, TEXT, false, "b0") : null, finalized ? null : md(conv, TEXT, true, "tail"));
    const m = mount(view(false));
    tick(8);
    const got = m.text().length;
    expect(got).toBeGreaterThan(0);
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [TEXT], { status: "streaming" })]);
    tick(4);
    const ticked = m.text().length;
    expect(ticked).toBeGreaterThanOrEqual(got); // the tail did not start over
    expect(ticked).toBeLessThan(TEXT.length);
    m.render(view(true));
    expect(m.text().length).toBeGreaterThanOrEqual(ticked); // nor does its block
    tick(200);
    expect(m.text()).toBe(TEXT);
    m.unmount();
  });

  it("a tail typing its own block again (a replay) keeps its place", () => {
    const conv = nextConv();
    const FULL = "Hello there, this reply is being typed out at a steady pace.";
    const START = "Hello there";
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: FULL })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const m = mount(md(conv, FULL, true, "tail"));
    tick(120);
    expect(m.text()).toBe(FULL);
    // The same block, typed again from its start: what it holds stays on screen…
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: START })]);
    m.render(md(conv, START, true, "tail"));
    expect(m.text()).toBe(START);
    // …and so does all it had shown, once it is back.
    seed(conv, [uTurn("u1", "a"), aTurn("a2", [], { status: "streaming", streamingText: FULL })]);
    m.render(md(conv, FULL, true, "tail"));
    expect(m.text()).toBe(FULL);
    m.unmount();
  });
});

describe("useEnterFlag", () => {
  function Probe({ session }: { session: string }) {
    return createElement("i", { "data-enter": useEnterFlag(session) ? "yes" : "no" });
  }
  const flag = (session: string) => {
    const m = mount(createElement(Probe, { session }));
    const v = m.container.querySelector("i")?.getAttribute("data-enter");
    m.unmount();
    return v;
  };

  it("a row mounted while the conversation is idle (a fold opened, a toggle) does not enter", () => {
    const conv = nextConv();
    seed(conv, [uTurn("u1", "a"), aTurn("a1", ["done"])]);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    expect(flag(conv)).toBe("no");
  });
  it("a row arriving during a run, or right after a send, enters", () => {
    const conv = nextConv();
    seed(conv, [uTurn("u1", "a")]);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    noteThreadSend(conv);
    expect(flag(conv)).toBe("yes");
    const busy = nextConv();
    seed(busy, [uTurn("u1", "a")]);
    setBusy(busy, true);
    noteThreadMount(busy);
    noteThreadSettled(busy);
    expect(flag(busy)).toBe("yes");
  });
  it("never enters when the OS asks for reduced motion (the shared rule, ui/motion)", () => {
    const conv = nextConv();
    seed(conv, [uTurn("u1", "a")]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    reduceMotion = true;
    expect(flag(conv)).toBe("no");
  });
});


describe("QuietMount — a region the user opens mid-run", () => {
  function Probe({ session, id }: { session: string; id: string }) {
    return createElement("i", { id, "data-enter": useEnterFlag(session) ? "yes" : "no" });
  }
  const probe = (session: string, id: string) => createElement(Probe, { session, id, key: id });
  const flagOf = (c: HTMLElement, id: string) => c.querySelector("#" + id)?.getAttribute("data-enter");
  /** A busy conversation whose thread has settled: anything mounting judges itself live. */
  const liveConv = () => {
    const conv = nextConv();
    seed(conv, [uTurn("u1", "a")]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    return conv;
  };

  it("what mounts with it does not enter; what arrives into it afterwards does", () => {
    const conv = liveConv();
    const view = (ids: string[]) => createElement(QuietMount, null, ...ids.map((id) => probe(conv, id)));
    const m = mount(view(["a", "b"]));
    expect(flagOf(m.container, "a")).toBe("no");
    expect(flagOf(m.container, "b")).toBe("no");
    m.render(view(["a", "b", "c"]));
    expect(flagOf(m.container, "c")).toBe("yes");
    m.unmount();
  });

  it("quietOnMount={false}: its own mount is no user action — but an epoch change is", () => {
    const conv = liveConv();
    const view = (epoch: string, ids: string[]) =>
      createElement(QuietMount, { quietOnMount: false, epoch, children: ids.map((id) => probe(conv, id)) });
    const m = mount(view("raw", ["a"]));
    expect(flagOf(m.container, "a")).toBe("yes");
    m.render(view("clean", ["a", "b"])); // a switch that rebuilds the region in place
    expect(flagOf(m.container, "b")).toBe("no");
    m.render(view("clean", ["a", "b", "c"]));
    expect(flagOf(m.container, "c")).toBe("yes");
    m.unmount();
  });

  it("a region that does not quiet its own mount still follows a quiet region around it", () => {
    const conv = liveConv();
    const m = mount(createElement(QuietMount, null, createElement(QuietMount, { quietOnMount: false, children: probe(conv, "a") })));
    expect(flagOf(m.container, "a")).toBe("no");
    m.unmount();
  });

  it("a live tail mounting with it shows as far as it has got, then types on", () => {
    const conv = nextConv();
    const TAIL = "The sub-agent is in the middle of";
    const MORE = TAIL + " a sentence that keeps growing";
    seed(conv, [uTurn("u1", "a"), aTurn("s1", [], { status: "streaming", streamingText: TAIL, parentToolUseId: "tu1" })]);
    setBusy(conv, true);
    noteThreadMount(conv);
    noteThreadSettled(conv);
    const m = mount(createElement(QuietMount, null, md(conv, TAIL, true, "tail")));
    expect(m.text()).toBe(TAIL);
    m.render(createElement(QuietMount, null, md(conv, MORE, true, "tail")));
    expect(m.text().length).toBeLessThan(MORE.length);
    tick(120);
    expect(m.text()).toBe(MORE);
    m.unmount();
  });

  it("a run section: rows mounting with it enter, rows shown by opening it later do not", () => {
    const conv = liveConv();
    const section = (live: boolean, ids: string[]) =>
      createElement(ToolSection, { title: "Run", errored: false, live, enter: true, children: ids.map((id) => probe(conv, id)) });
    const m = mount(section(true, ["a"]));
    expect(flagOf(m.container, "a")).toBe("yes"); // arrives with its (entering) section
    m.render(section(true, ["a", "b"]));
    expect(flagOf(m.container, "b")).toBe("yes"); // streams into the open section
    m.unmount();

    const closed = mount(section(false, ["a", "b"]));
    expect(closed.container.querySelector("#a")).toBeNull();
    act(() => (closed.container.querySelector(".cv-steps-h") as HTMLButtonElement).click());
    tick(4); // the disclosure mounts its body a frame or two after the click
    expect(flagOf(closed.container, "a")).toBe("no");
    expect(flagOf(closed.container, "b")).toBe("no");
    closed.unmount();
  });
});


describe("observeEnterGrowth — a display switch opens nothing", () => {
  /** A message group: a row in the thread itself, with room above it to open. */
  const group = () => {
    const g = document.createElement("div");
    g.style.marginTop = "12px";
    const anim = { onfinish: null as null | (() => void), oncancel: null as null | (() => void), cancel() {} };
    const spy = vi.fn(() => anim);
    (g as unknown as { animate: typeof spy }).animate = spy;
    return { g, spy, done: () => anim.onfinish?.() };
  };

  it("a group arriving while followed opens its gap — not one a display switch inserted", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    root.appendChild(document.createElement("div"));
    const growth = observeEnterGrowth(root, () => true);

    const live = group();
    root.appendChild(live.g);
    growth.flush();
    expect(live.spy).toHaveBeenCalledTimes(1);
    live.done();

    // The switch: the root's epoch changes in the same commit as the rows it rebuilt.
    const rebuilt = group();
    root.setAttribute(THREAD_EPOCH_ATTR, "raw:classic");
    root.appendChild(rebuilt.g);
    growth.flush();
    expect(rebuilt.spy).not.toHaveBeenCalled();

    // What arrives after it is live again.
    const next = group();
    root.appendChild(next.g);
    growth.flush();
    expect(next.spy).toHaveBeenCalledTimes(1);
    next.done();

    growth.stop();
    root.remove();
  });
});

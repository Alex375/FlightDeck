import { useEffect, useLayoutEffect, useRef, useState } from "react";
import styles from "./RollText.module.css";
import { motionAllowed } from "./motion";

/** The roll's length — kept in step with the CSS animation. */
const ROLL_MS = 260;
const EASE = "cubic-bezier(0.33, 0, 0.2, 1)";

/**
 * A single line of text that, WHEN THE TEXT CHANGES, rolls vertically: the old line slides up and
 * out while the new one rolls in from below — a light "carousel". No animation on first mount or
 * while the text is unchanged (so the once-a-second activity re-renders don't animate). Used for
 * the live activity label (Thinking… / the current step / the playful words) so every change of
 * its words reads smoothly. `key` per change forces the animation to replay; respects
 * prefers-reduced-motion (instant swap).
 *
 * `textClassName` styles the words themselves (an inner span — e.g. a shimmer, which must not
 * fight the roll's own animation on the line). `fluid`: the line's WIDTH eases to the new
 * words' width instead of snapping, so whatever sits beside it glides rather than jumps.
 */
export function RollText({
  text,
  className,
  textClassName,
  fluid = false,
}: {
  text: string;
  className?: string;
  textClassName?: string;
  fluid?: boolean;
}) {
  const [s, setS] = useState<{ cur: string; prev: string | null; gen: number }>({
    cur: text,
    prev: null,
    gen: 0,
  });
  const curRef = useRef(text);
  const rootRef = useRef<HTMLSpanElement>(null);
  /** The width the line last settled at — where a new roll's width starts. */
  const settledW = useRef<number | null>(null);

  useEffect(() => {
    if (text === curRef.current) return;
    const prev = curRef.current;
    curRef.current = text;
    setS((p) => ({ cur: text, prev, gen: p.gen + 1 }));
    const t = setTimeout(() => setS((p) => ({ ...p, prev: null })), ROLL_MS + 20);
    return () => clearTimeout(t);
  }, [text]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!fluid || !root) return;
    // Mid-glide (a width still pinned) the glide restarts from where it is now.
    const from = root.style.width ? root.getBoundingClientRect().width : settledW.current;
    root.style.transition = "none";
    root.style.width = "";
    const to = root.getBoundingClientRect().width;
    settledW.current = to;
    // The OS "reduce motion" setting: the width snaps (the shared rule — see ui/motion).
    if (from == null || Math.abs(from - to) < 0.5 || !motionAllowed(true)) return;
    root.style.width = `${from}px`;
    void root.offsetWidth; // commit the start width before transitioning off it
    root.style.transition = `width ${ROLL_MS}ms ${EASE}`;
    root.style.width = `${to}px`;
    const t = window.setTimeout(() => {
      root.style.transition = "";
      root.style.width = "";
    }, ROLL_MS + 20);
    return () => window.clearTimeout(t);
  }, [fluid, s.gen]);

  const words = (t: string) => (textClassName ? <span className={textClassName}>{t}</span> : t);
  const rolling = s.prev !== null;
  return (
    <span ref={rootRef} className={className ? `${styles.root} ${className}` : styles.root}>
      {rolling && (
        <span key={`o${s.gen}`} className={`${styles.line} ${styles.out}`} aria-hidden="true">
          {words(s.prev!)}
        </span>
      )}
      <span key={`i${s.gen}`} className={rolling ? `${styles.line} ${styles.in}` : styles.line}>
        {words(s.cur)}
      </span>
    </span>
  );
}

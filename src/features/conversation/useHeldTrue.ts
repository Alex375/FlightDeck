import { useEffect, useState } from "react";

/**
 * A boolean that turns true at once but lets go only after it has stayed false for `holdMs`.
 *
 * The live thread's "a turn is running here" (busy, no question pending, the last message still
 * streaming) drops for an instant in the middle of real runs — the CLI ends a turn and picks up
 * again on its own (a background task's notice, a hook, a goal), a permission is granted the
 * moment it is asked — and everything it gates (the live actions, the activity line) folded
 * away and came back. Held, a drop that short changes nothing on screen; a real end still
 * lands, just `holdMs` later.
 */
export function useHeldTrue(value: boolean, holdMs: number): boolean {
  const [held, setHeld] = useState(value);
  useEffect(() => {
    if (value) {
      setHeld(true);
      return;
    }
    const t = setTimeout(() => setHeld(false), holdMs);
    return () => clearTimeout(t);
  }, [value, holdMs]);
  return value || held;
}

/** How long a running turn's display outlives a drop of its "running" signal (ms). */
export const LIVE_HOLD_MS = 900;

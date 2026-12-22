// What the activity line says while Claude Code retries the turn's API call on its own. Pure.
//
// Said as the API's, never as "the connection": on a server conversation that would read as the
// ssh link, which has a line of its own (agent/remoteLink).
import type { RetryState } from "../ipc/client";
import { fmtClock } from "./remoteLink";

const LIMITS: Record<string, string> = {
  five_hour: "5-hour limit reached",
  seven_day: "Weekly limit reached",
};

/** One line: what stopped the call, and what happens next. */
export function retryText(retry: RetryState, now: Date = new Date()): string {
  // Not a failure but a wait, possibly of hours: counting attempts would say nothing.
  if (retry.limit_resets_at) {
    const what = LIMITS[retry.limit ?? ""] ?? "Usage limit reached";
    return `${what} — Claude continues at ${resetTime(retry.limit_resets_at, now)}`;
  }
  const progress = retry.attempt && retry.max ? ` (${retry.attempt}/${retry.max})` : "";
  return `${causeOf(retry)} — retrying${progress}`;
}

function causeOf({ error, status }: RetryState): string {
  if (error === "overloaded" || status === 529) return "Claude is overloaded";
  if (error === "rate_limit" || status === 429) return "Too many requests";
  // The API answered, with an error: the connection is fine.
  if (status) return `API error ${status}`;
  return "API connection lost";
}

/** "14:30", with the day when it is not today. A time rather than a countdown: the line can stay
 *  up for hours without re-rendering. */
function resetTime(atSec: number, now: Date): string {
  const at = new Date(atSec * 1000);
  const clock = fmtClock(at.getTime());
  return at.toDateString() === now.toDateString()
    ? clock
    : `${clock} on ${at.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}`;
}

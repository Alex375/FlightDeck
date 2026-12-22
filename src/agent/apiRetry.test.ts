import { describe, expect, it } from "vitest";
import type { RetryState } from "../ipc/client";
import { retryText } from "./apiRetry";

const retry = (over: Partial<RetryState>): RetryState => ({
  attempt: 2, max: 10, reason: null, error: "unknown", status: null, limit_resets_at: null, limit: null, ...over,
});

describe("what the activity line says during an API retry", () => {
  it("names the cause: no answer, an overload, too many requests, an error", () => {
    expect(retryText(retry({}))).toBe("API connection lost — retrying (2/10)");
    expect(retryText(retry({ error: "overloaded", status: 529 }))).toBe("Claude is overloaded — retrying (2/10)");
    expect(retryText(retry({ error: "rate_limit", status: 429 }))).toBe("Too many requests — retrying (2/10)");
    expect(retryText(retry({ error: "server_error", status: 500 }))).toBe("API error 500 — retrying (2/10)");
  });

  it("reads an older CLI's retry, which carries no category", () => {
    expect(retryText(retry({ error: null, attempt: null }))).toBe("API connection lost — retrying");
  });

  it("says when a usage limit resets, with the day only when it is another one", () => {
    const now = new Date(2026, 11, 21, 22, 0);
    const at = (d: Date) => d.getTime() / 1000;
    expect(retryText(retry({ limit: "five_hour", limit_resets_at: at(new Date(2026, 11, 21, 23, 30)) }), now)).toBe(
      "5-hour limit reached — Claude continues at 23:30",
    );
    expect(retryText(retry({ limit: null, limit_resets_at: at(new Date(2026, 11, 23, 9, 5)) }), now)).toBe(
      "Usage limit reached — Claude continues at 09:05 on Wed, Dec 23",
    );
  });
});

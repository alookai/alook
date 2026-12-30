import { describe, expect, it } from "vitest";
import {
  classifyClaudeError,
  parseClaudeRateLimitEvent,
  parseClaudeResetTime,
} from "./rate-limit.js";
import { ClaudeEventNormalizer } from "./normalizer.js";

const J = (obj: unknown) => JSON.stringify(obj);

describe("claude rate-limit and auth classification", () => {
  const nowMs = Date.parse("2026-04-01T12:00:00.000Z");

  it("parses time-of-day reset hints with UTC, IANA timezones, and TZ aliases", () => {
    expect(parseClaudeResetTime("You've hit your limit · resets 3pm (UTC)", nowMs)).toBe(
      "2026-04-01T15:00:00.000Z",
    );
    expect(parseClaudeResetTime("You've hit your limit · resets 3:30pm (UTC)", nowMs)).toBe(
      "2026-04-01T15:30:00.000Z",
    );
    // 10am UTC already passed at 12:00 UTC -> rolls forward to next day
    expect(parseClaudeResetTime("You've hit your limit · resets 10am (UTC)", nowMs)).toBe(
      "2026-04-02T10:00:00.000Z",
    );
    // 24-hour clock
    expect(parseClaudeResetTime("resets 15:45 (UTC)", nowMs)).toBe("2026-04-01T15:45:00.000Z");
    // Named IANA timezone (America/Los_Angeles is UTC-7 on April 1)
    expect(parseClaudeResetTime("You've hit your limit · resets 9am (America/Los_Angeles)", nowMs)).toBe(
      "2026-04-01T16:00:00.000Z",
    );
    // Asia/Shanghai is UTC+8 -> 11pm CST is 15:00 UTC
    expect(parseClaudeResetTime("resets 11pm (Asia/Shanghai)", nowMs)).toBe("2026-04-01T15:00:00.000Z");
    // TZ abbreviation alias (PST = UTC-8 -> 8am PST = 16:00 UTC)
    expect(parseClaudeResetTime("resets 8am (PST)", nowMs)).toBe("2026-04-01T16:00:00.000Z");
  });

  it("parses date+time, relative duration, and ISO-8601 reset hints with safe clamping", () => {
    expect(parseClaudeResetTime("You've hit your limit · resets Apr 2, 3pm (UTC)", nowMs)).toBe(
      "2026-04-02T15:00:00.000Z",
    );
    expect(parseClaudeResetTime("resets in 2h 15m", nowMs)).toBe("2026-04-01T14:15:00.000Z");
    expect(parseClaudeResetTime("retry after 120s", nowMs)).toBe("2026-04-01T12:02:00.000Z");
    expect(parseClaudeResetTime("resets at 2026-04-01T17:00:00Z", nowMs)).toBe("2026-04-01T17:00:00.000Z");
    // Too-short relative offset clamps up to +30s
    expect(parseClaudeResetTime("retry after 5s", nowMs)).toBe("2026-04-01T12:00:30.000Z");
    // Extreme future (>7d) clamps to +7d
    expect(parseClaudeResetTime("resets in 30 days", nowMs)).toBe("2026-04-08T12:00:00.000Z");
    // Unparseable timezone or past ISO returns undefined
    expect(parseClaudeResetTime("resets 3pm (Mars/Olympus)", nowMs)).toBeUndefined();
    expect(parseClaudeResetTime("resets at 2026-03-31T10:00:00Z", nowMs)).toBeUndefined();
    expect(parseClaudeResetTime("", nowMs)).toBeUndefined();
  });

  it("parses rate_limit_event payloads with epoch seconds, epoch ms, and ISO timestamps", () => {
    const epochSec = Math.floor(Date.parse("2026-04-01T15:00:00.000Z") / 1_000);
    expect(parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: epochSec },
    }, nowMs)).toEqual({
      status: "rejected",
      rateLimitType: "five_hour",
      resetsAt: "2026-04-01T15:00:00.000Z",
    });

    expect(parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rateLimitInfo: { status: "rejected", resets_at: "2026-04-01T16:00:00.000Z" },
    }, nowMs)).toEqual({
      status: "rejected",
      resetsAt: "2026-04-01T16:00:00.000Z",
    });

    expect(parseClaudeRateLimitEvent({ type: "assistant" }, nowMs)).toBeNull();
  });

  it("classifies Claude auth, 5h usage limit, 429 rate limit, and 529 overloaded errors", () => {
    expect(classifyClaudeError({
      message: "You've hit your limit · resets 3pm (UTC)",
      nowMs,
    })).toEqual({
      code: "claude.usage_limit_exceeded",
      kind: "usage_limit",
      retryable: true,
      resetsAt: "2026-04-01T15:00:00.000Z",
    });

    expect(classifyClaudeError({
      message: "API Error: 401 authentication_error",
      nowMs,
    })).toEqual({
      code: "claude.unauthorized",
      kind: "auth",
      retryable: false,
      message: expect.stringContaining("/login"),
    });

    expect(classifyClaudeError({
      message: "Request failed",
      error: "authentication_failed",
      nowMs,
    })).toEqual({
      code: "claude.unauthorized",
      kind: "auth",
      retryable: false,
      message: expect.stringContaining("/login"),
    });

    expect(classifyClaudeError({
      message: "Request failed",
      rateLimitHint: {
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: "2026-04-01T15:00:00.000Z",
      },
      nowMs,
    })).toEqual({
      code: "claude.usage_limit_exceeded",
      kind: "usage_limit",
      retryable: true,
      resetsAt: "2026-04-01T15:00:00.000Z",
    });

    expect(classifyClaudeError({ message: "provider failed", nowMs })).toBeNull();
  });

  it("normalizes rate_limit_event + result errors and event.errors array cleanly", () => {
    const n = new ClaudeEventNormalizer();
    const futureSec = Math.floor((Date.now() + 2 * 60 * 60_000) / 1_000);
    const expectedIso = new Date(futureSec * 1_000).toISOString();

    expect(n.normalizeLine(J({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: futureSec },
    }))).toEqual([]);

    const out = n.normalizeLine(J({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["You've hit your limit"],
      session_id: "s_rl",
    }));
    expect(out).toEqual([
      {
        kind: "error",
        code: "claude.usage_limit_exceeded",
        message: "You've hit your limit",
        retryable: true,
        details: { resetsAt: expectedIso },
      },
      { kind: "turn_end", sessionId: "s_rl", outcome: "failed" },
    ]);
  });

  it("captures structured event.error on <synthetic> assistant frames when result text is terse", () => {
    const n = new ClaudeEventNormalizer();
    expect(n.normalizeLine(J({
      type: "assistant",
      error: "authentication_failed",
      message: {
        id: "msg_auth",
        model: "<synthetic>",
        content: [{ type: "text", text: "Sign in required" }],
      },
    }))).toEqual([]);

    const out = n.normalizeLine(J({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "",
      session_id: "s_auth",
    }));
    expect(out).toEqual([
      {
        kind: "error",
        code: "claude.unauthorized",
        message: expect.stringContaining("/login"),
        category: "authentication",
        retryable: false,
      },
      { kind: "turn_end", sessionId: "s_auth", outcome: "failed" },
    ]);
  });

  it("handles pathological long inputs in linear time without polynomial backtracking", () => {
    const start = performance.now();
    expect(parseClaudeResetTime(`resets in ${"0".repeat(20_000)}`, nowMs)).toBeUndefined();
    expect(parseClaudeResetTime(`resets Apr 1${" ".repeat(20_000)}x`, nowMs)).toBeUndefined();
    expect(classifyClaudeError({ message: `401 ${"a".repeat(20_000)}`, nowMs })).toBeNull();
    expect(classifyClaudeError({ message: `oauth ${"a".repeat(20_000)}`, nowMs })).toBeNull();
    expect(classifyClaudeError({ message: "OAuth token expired", nowMs })).toMatchObject({
      code: "claude.unauthorized",
      kind: "auth",
      retryable: false,
    });
    expect(performance.now() - start).toBeLessThan(250);
  });
});

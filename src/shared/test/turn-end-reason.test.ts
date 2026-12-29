import { describe, expect, it } from "vitest";
import {
  AgentActivityMessageSchema,
  DailyUsageSnapshotSchema,
  TURN_END_REASONS,
  TurnEndReasonSchema,
  isTurnEndReason,
  DailyTurnEndSummarySchema,
  DailyTurnEndSummaryListSchema,
  canonicalizeDailyTurnEndReasons,
  mergeDailyTurnEndReasons,
} from "../src/index";
import { parseAnalyticsEvent, toAnalyticsEngineDataPoint } from "../src/analytics/events";

describe("TurnEndReason & DailyTurnEndSummary contracts", () => {
  it("validates all closed zero-PII TurnEndReason values and rejects arbitrary/PII keys", () => {
    expect(TURN_END_REASONS).toEqual([
      "completed",
      "completed_no_usage",
      "usage_unavailable",
      "errored",
      "interrupted",
      "stall_timeout",
      "admission_timeout",
      "abnormal_exit",
      "lifecycle_reset",
      "day_split",
    ]);
    for (const reason of TURN_END_REASONS) {
      expect(TurnEndReasonSchema.safeParse(reason).success).toBe(true);
      expect(isTurnEndReason(reason)).toBe(true);
    }
    expect(isTurnEndReason("custom_error: secret prompt")).toBe(false);
    expect(isTurnEndReason(42)).toBe(false);
    expect(TurnEndReasonSchema.safeParse("custom_error: secret prompt").success).toBe(false);
    expect(DailyTurnEndSummarySchema.safeParse({
      botId: "bot_1",
      day: "2026-12-29",
      reasons: { completed: 2, day_split: 1 },
    }).success).toBe(true);
    expect(DailyTurnEndSummarySchema.safeParse({
      botId: "bot_1",
      day: "2026-12-29",
      reasons: {},
    }).success).toBe(false);
    expect(DailyTurnEndSummarySchema.safeParse({
      botId: "bot_1",
      day: "2026-12-29",
      reasons: { completed: 0 },
    }).success).toBe(false);
    expect(DailyTurnEndSummarySchema.safeParse({
      botId: "bot_1",
      day: "2026-12-29",
      reasons: { leaked_raw_reason: 1 },
    }).success).toBe(false);
    expect(DailyTurnEndSummaryListSchema.safeParse([{
      botId: "bot_1",
      day: "2026-12-29",
      reasons: { usage_unavailable: 3 },
    }]).success).toBe(true);
  });

  it("canonicalizes keys alphabetically and merges monotonically with Math.max", () => {
    const canonical = canonicalizeDailyTurnEndReasons({
      usage_unavailable: 1,
      completed: 4,
      abnormal_exit: 2,
    });
    expect(Object.keys(canonical)).toEqual(["abnormal_exit", "completed", "usage_unavailable"]);
    expect(mergeDailyTurnEndReasons(
      { completed: 5, interrupted: 2 },
      { completed: 3, interrupted: 4, day_split: 1 },
    )).toEqual({
      completed: 5,
      day_split: 1,
      interrupted: 4,
    });
  });

  it("keeps DailyUsageSnapshotSchema strict while accepting optional top-level dailyTurnEnds on agent_activity", () => {
    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-12-29",
      metrics: { input: 10, output: 5, cache: 0 },
      endReasons: { completed: 1 },
    }).success).toBe(false);

    expect(AgentActivityMessageSchema.safeParse({
      type: "agent_activity",
      agentId: "bot_1",
      state: "idle",
      usageTimeZone: "UTC",
      usageDay: "2026-12-29",
      dailyUsage: [
        {
          botId: "bot_1",
          day: "2026-12-29",
          metrics: { input: null, output: null, cache: null, activeMs: 42_000 },
        },
      ],
      dailyTurnEnds: [{ botId: "bot_1", day: "2026-12-29", reasons: { completed_no_usage: 1 } }],
    }).success).toBe(true);

    // N-1 daemon omitting dailyTurnEnds remains valid.
    expect(AgentActivityMessageSchema.safeParse({
      type: "agent_activity",
      agentId: "bot_1",
      state: "idle",
    }).success).toBe(true);
  });

  it("validates closed-enum endReason on WAE analytics events and emits blob12 only when present", () => {
    const withoutReason = parseAnalyticsEvent({
      kind: "operation",
      name: "daemon.agent_turn",
      surface: "claude",
      target: "bot_turn",
      outcome: "ok",
      durationMs: 120,
    }, { clientType: "daemon", platform: "macos", appVersion: "1.0.0", actorId: "u_1" });
    expect(withoutReason).not.toBeNull();
    expect(toAnalyticsEngineDataPoint(withoutReason!).blobs).toHaveLength(11);

    const withReason = parseAnalyticsEvent({
      kind: "operation",
      name: "daemon.agent_turn",
      surface: "agy",
      target: "bot_turn",
      outcome: "ok",
      durationMs: 120,
      endReason: "usage_unavailable",
    }, { clientType: "daemon", platform: "macos", appVersion: "1.0.0", actorId: "u_1" });
    expect(withReason?.endReason).toBe("usage_unavailable");
    const point = toAnalyticsEngineDataPoint(withReason!);
    expect(point.blobs).toHaveLength(12);
    expect(point.blobs[11]).toBe("usage_unavailable");

    const invalidReason = parseAnalyticsEvent({
      kind: "operation",
      name: "daemon.agent_turn",
      surface: "agy",
      outcome: "ok",
      endReason: "raw error text with PII",
    });
    expect(invalidReason).toBeNull();
  });
});

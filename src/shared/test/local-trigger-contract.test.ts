import { describe, expect, it } from "vitest"
import {
  LOCAL_TRIGGERS_MAX_PER_BOT,
  LocalTriggerCommandSchema,
  LocalTriggerRequestSchema,
  LocalTriggerResultFrameSchema,
  LocalTriggersResponseSchema,
  type LocalTriggerSummary,
} from "../src/contracts/local-trigger-contract"

const sampleTrigger: LocalTriggerSummary = {
  id: "lt_abc123",
  name: "Build output watcher",
  description: "Checks local build output for failures.",
  intervalSec: 300,
  timeoutSec: 30,
  enabled: true,
  nextDueAt: "2026-12-29T12:00:00.000Z",
  createdAt: "2026-12-29T10:00:00.000Z",
  updatedAt: "2026-12-29T11:55:00.000Z",
  lastRunAt: "2026-12-29T11:55:00.000Z",
  lastFiredAt: "2026-12-29T11:40:00.000Z",
  lastStatus: "fired",
  lastDurationMs: 250,
  lastError: null,
  lastSummary: "Found 1 compile error",
  runCount: 5,
  fireCount: 1,
  consecutiveFailures: 0,
  skippedOverlaps: 0,
  running: true,
  inFlight: false,
  nextRunAt: "2026-12-29T12:00:00.000Z",
}

describe("local trigger contract", () => {
  it("validates all local trigger operations and rejects malformed ids or extra fields", () => {
    for (const operation of [
      { action: "list" },
      { action: "setEnabled", triggerId: "lt_abc123", enabled: true },
      { action: "runNow", triggerId: "lt_abc123" },
      { action: "delete", triggerId: "lt_abc123" },
    ]) {
      expect(LocalTriggerRequestSchema.safeParse({ operation }).success).toBe(true)
      expect(
        LocalTriggerCommandSchema.safeParse({
          type: "local_triggers:manage",
          requestId: "lt_req_1",
          botId: "bot_1",
          operation,
        }).success,
      ).toBe(true)
    }

    for (const badOp of [
      { action: "list", extra: true },
      { action: "setEnabled", triggerId: "bad-id", enabled: true },
      { action: "runNow", triggerId: "../escape" },
      { action: "delete", triggerId: "lt_abc123", source: "code" },
    ]) {
      expect(LocalTriggerRequestSchema.safeParse({ operation: badOp }).success).toBe(false)
    }
  })

  it("bounds trigger result frames and strips script source fields via strictObject", () => {
    const completeFrame = {
      type: "local_triggers_result",
      botId: "bot_1",
      requestId: "lt_req_1",
      result: { status: "complete", triggers: [sampleTrigger] },
    }
    expect(LocalTriggerResultFrameSchema.safeParse(completeFrame).success).toBe(true)
    expect(LocalTriggersResponseSchema.safeParse({ triggers: [sampleTrigger] }).success).toBe(true)

    const errorFrame = {
      type: "local_triggers_result",
      botId: "bot_1",
      requestId: "lt_req_1",
      result: { status: "error", code: "TRIGGER_NOT_FOUND", triggers: [] },
    }
    expect(LocalTriggerResultFrameSchema.safeParse(errorFrame).success).toBe(true)

    const withSource = { ...sampleTrigger, source: "export default () => null" }
    expect(
      LocalTriggerResultFrameSchema.safeParse({
        ...completeFrame,
        result: { status: "complete", triggers: [withSource] },
      }).success,
    ).toBe(false)

    const tooMany = Array.from({ length: LOCAL_TRIGGERS_MAX_PER_BOT + 1 }, (_, i) => ({
      ...sampleTrigger,
      id: `lt_item_${String(i).padStart(4, "0")}`,
    }))
    expect(LocalTriggersResponseSchema.safeParse({ triggers: tooMany }).success).toBe(false)
  })
})

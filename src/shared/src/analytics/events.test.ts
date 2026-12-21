import { describe, expect, it } from "vitest"
import {
  ANALYTICS_EVENT_KINDS,
  ANALYTICS_MAX_BATCH_BYTES,
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_MAX_DURATION_MS,
  ANALYTICS_MAX_INDEX_BYTES,
  isPrivacyOptOutExempt,
  isValidAnonymousActorId,
  parseAnalyticsEvent,
  toAnalyticsEngineDataPoint,
} from "./events"

describe("unified analytics contract", () => {
  it("parses valid events with defaults and maps exact 11-blob, 2-double, <=96B compound-index WAE datapoint", () => {
    const parsed = parseAnalyticsEvent(
      {
        kind: "operation",
        name: "op.message_send",
        surface: "channel",
        target: "composer_submit",
        outcome: "ok",
        durationMs: 42.5,
        value: 2,
        entrySource: "web_direct",
      },
      {
        actorId: "usr_abc123",
        clientType: "desktop",
        platform: "macos",
        appVersion: "0.1.109",
      },
    )

    expect(parsed).toEqual({
      kind: "operation",
      name: "op.message_send",
      actorId: "usr_abc123",
      clientType: "desktop",
      platform: "macos",
      appVersion: "0.1.109",
      surface: "channel",
      target: "composer_submit",
      outcome: "ok",
      errorCode: "",
      entrySource: "web_direct",
      durationMs: 42.5,
      value: 2,
    })

    const point = toAnalyticsEngineDataPoint(parsed!)
    expect(point.indexes).toEqual(["operation:op.message_send:desktop"])
    expect(Buffer.byteLength(point.indexes[0], "utf8")).toBeLessThanOrEqual(ANALYTICS_MAX_INDEX_BYTES)
    expect(point.blobs).toEqual([
      "operation",
      "op.message_send",
      "usr_abc123",
      "desktop",
      "macos",
      "0.1.109",
      "channel",
      "composer_submit",
      "ok",
      "",
      "web_direct",
    ])
    expect(point.blobs).toHaveLength(11)
    expect(point.doubles).toEqual([42.5, 2])
  })

  it("clamps negative, NaN, Infinity, and oversized durations and defaults non-finite values to 1", () => {
    const neg = parseAnalyticsEvent({ kind: "operation", name: "op.boot", durationMs: -10, value: Number.NaN })
    expect(neg?.durationMs).toBe(0)
    expect(neg?.value).toBe(1)

    const nan = parseAnalyticsEvent({ kind: "operation", name: "op.boot", durationMs: Number.NaN, value: Number.POSITIVE_INFINITY })
    expect(nan?.durationMs).toBe(0)
    expect(nan?.value).toBe(1)

    const huge = parseAnalyticsEvent({ kind: "operation", name: "op.boot", durationMs: ANALYTICS_MAX_DURATION_MS * 10 })
    expect(huge?.durationMs).toBe(ANALYTICS_MAX_DURATION_MS)
  })

  it("rejects PII, spaces, stack traces, oversized fields, and invalid slugs", () => {
    expect(parseAnalyticsEvent(null)).toBeNull()
    expect(parseAnalyticsEvent({ kind: "unknown", name: "op.boot" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "UI Click" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "a.b.c.d.e" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "a".repeat(49) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", errorCode: "TypeError: cannot read x at line 1" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "operation", name: "op.boot", errorCode: "alice@example.com" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "ui.click", surface: "https://alook.ai/secret" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "interaction", name: "ui.click", target: "t".repeat(49) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", actorId: "alice@example.com" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", actorId: "u".repeat(49) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", appVersion: "1.0.0 with spaces" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", appVersion: "v".repeat(25) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", entrySource: "s".repeat(33) })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", outcome: "failed" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", clientType: "cli" })).toBeNull()
    expect(parseAnalyticsEvent({ kind: "activity", name: "session.active", platform: "freebsd" })).toBeNull()
  })

  it("enforces privacy opt-out exemption matrix across all 5 event kinds", () => {
    const matrix = Object.fromEntries(ANALYTICS_EVENT_KINDS.map((kind) => [kind, isPrivacyOptOutExempt(kind)]))
    expect(matrix).toEqual({
      activity: false,
      interaction: false,
      feature: false,
      operation: true,
      lifecycle: true,
    })
  })

  it("validates anonymous actor IDs and exposes bounded batch limits", () => {
    expect(isValidAnonymousActorId("anon_abc12345")).toBe(true)
    expect(isValidAnonymousActorId("usr_real_123")).toBe(false)
    expect(isValidAnonymousActorId("anon_")).toBe(false)
    expect(isValidAnonymousActorId("anon_abc@example.com")).toBe(false)
    expect(isValidAnonymousActorId(`anon_${"a".repeat(44)}`)).toBe(false)
    expect(ANALYTICS_MAX_BATCH_EVENTS).toBe(25)
    expect(ANALYTICS_MAX_BATCH_BYTES).toBe(16 * 1024)
  })
})

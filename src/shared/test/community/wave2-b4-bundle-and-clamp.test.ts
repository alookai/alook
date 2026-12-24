import { describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatchForContract,
  prepareCommunityDeliveryEvents,
  prepareValidatedCommunityDeliveryEvents,
  WS_EVENTS,
} from "../../src/index"

describe("Wave 2 B4: bundle encoding invariants", () => {
  it("preserves tamper-proof digest-mismatch on public encodeCommunityBrowserEventBatchForContract while skipReverify avoids redundant SHA-256", async () => {
    const opId = await deriveCommunityDeliveryOperationId("msg-b4-1")
    const event = {
      type: WS_EVENTS.TYPING_STOP,
      channelId: "ch-1",
      userId: "u-1",
    } as const
    const prep = await prepareCommunityDeliveryEvents([event], BUSINESS_SCHEMA_VERSION)
    expect(prep.ok).toBe(true)
    if (!prep.ok) return

    // Public default call catches tampered prepared.events -> digest-mismatch
    const tampered = {
      ...prep.prepared,
      events: [{ type: WS_EVENTS.TYPING_STOP, channelId: "ch-TAMPERED", userId: "u-1" }],
    }
    const tamperedRes = await encodeCommunityBrowserEventBatchForContract({
      operationId: opId,
      prepared: tampered,
      contract: BUSINESS_SCHEMA_VERSION,
    })
    expect(tamperedRes.ok).toBe(false)
    if (!tamperedRes.ok) expect(tamperedRes.reason).toBe("digest-mismatch")

    // Trusted skipReverify: true performs 0 crypto.subtle.digest calls and matches byte-for-byte
    const digestSpy = vi.spyOn(crypto.subtle, "digest")
    const fastRes = await encodeCommunityBrowserEventBatchForContract({
      operationId: opId,
      prepared: prep.prepared,
      contract: BUSINESS_SCHEMA_VERSION,
      skipReverify: true,
    })
    expect(digestSpy).not.toHaveBeenCalled()
    digestSpy.mockRestore()

    const normalRes = await encodeCommunityBrowserEventBatchForContract({
      operationId: opId,
      prepared: prep.prepared,
      contract: BUSINESS_SCHEMA_VERSION,
    })
    expect(fastRes.ok).toBe(true)
    expect(normalRes.ok).toBe(true)
    if (fastRes.ok && normalRes.ok) {
      expect(fastRes.body).toBe(normalRes.body)
    }
  })

  it("prepareValidatedCommunityDeliveryEvents validates counts, oversized payloads, and matches prepareCommunityDeliveryEvents", async () => {
    expect(await prepareValidatedCommunityDeliveryEvents([])).toEqual({
      ok: false,
      reason: "invalid-event-count",
    })

    const validEvent = {
      type: WS_EVENTS.TYPING_STOP,
      channelId: "ch_val",
      userId: "u_val",
    } as const
    const validated = await prepareValidatedCommunityDeliveryEvents([validEvent], BUSINESS_SCHEMA_VERSION)
    const unvalidated = await prepareCommunityDeliveryEvents([validEvent], BUSINESS_SCHEMA_VERSION)
    expect(validated.ok).toBe(true)
    expect(unvalidated.ok).toBe(true)
    if (validated.ok && unvalidated.ok) {
      expect(validated.prepared.digest).toBe(unvalidated.prepared.digest)
      expect(validated.prepared.bodies).toEqual(unvalidated.prepared.bodies)
    }

    const oversizedEvent = {
      type: WS_EVENTS.TYPING_STOP,
      channelId: "ch_val",
      userId: "x".repeat(300_000),
    } as const
    const oversized = await prepareValidatedCommunityDeliveryEvents([oversizedEvent], BUSINESS_SCHEMA_VERSION)
    expect(oversized.ok).toBe(false)
    if (!oversized.ok) {
      expect(oversized.reason).toBe("oversized-child")
      expect(oversized.eventIndex).toBe(0)
    }
  })
})

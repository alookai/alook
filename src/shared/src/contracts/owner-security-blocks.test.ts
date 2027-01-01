import { describe, expect, it } from "vitest"
import {
  OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS,
  OWNER_SECURITY_BLOCK_RING_MAX_ITEMS,
  OWNER_SECURITY_BLOCK_TTL_MS,
  OwnerSecurityBlockEventSchema,
  OwnerSecurityBlockFrameSchema,
  mapOwnerSecurityBlockHint,
  mergeOwnerSecurityBlockRing,
  pruneOwnerSecurityBlockRing,
  type OwnerSecurityBlockEvent,
} from "./owner-security-blocks"

const BASE_NOW = 1_760_000_000_000

function makeEvent(overrides: Partial<OwnerSecurityBlockEvent> = {}): OwnerSecurityBlockEvent {
  return {
    eventId: "blk_evt_default",
    occurredAt: BASE_NOW,
    machineId: "cm_1",
    machineLabel: "MacBook Pro",
    category: "message",
    hint: "device_reapproval",
    count: 1,
    referenceId: "blk_ref00001",
    ...overrides,
  }
}

describe("owner-security-blocks contract & bounded ring", () => {
  it("validates OwnerSecurityBlockEventSchema and rejects extra or malformed fields", () => {
    const valid = makeEvent({
      channelRef: "/.dm/gus#1813",
      messageSeq: 42,
      targetLabel: "Cecilia",
    })
    expect(OwnerSecurityBlockEventSchema.safeParse(valid).success).toBe(true)
    expect(OwnerSecurityBlockFrameSchema.safeParse({ type: "owner:security_block", item: valid }).success).toBe(true)

    expect(OwnerSecurityBlockEventSchema.safeParse({ ...valid, rawErrorCode: "OWNER_SIG_INVALID" }).success).toBe(false)
    expect(OwnerSecurityBlockEventSchema.safeParse({ ...valid, count: 0 }).success).toBe(false)
    expect(OwnerSecurityBlockEventSchema.safeParse({ ...valid, referenceId: "bad_ref" }).success).toBe(false)
    expect(OwnerSecurityBlockEventSchema.safeParse({ ...valid, messageSeq: 0 }).success).toBe(false)
    expect(OwnerSecurityBlockEventSchema.safeParse({ ...valid, machineLabel: "   " }).success).toBe(false)
  })

  it("enforces strict 50-item FIFO eviction of oldest entries across distinct windows", () => {
    const stepMs = OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000
    let items: OwnerSecurityBlockEvent[] = []
    for (let i = 1; i <= 65; i += 1) {
      const occurredAt = BASE_NOW + i * stepMs
      const merged = mergeOwnerSecurityBlockRing(
        items,
        makeEvent({
          eventId: `blk_evt_${i}`,
          occurredAt,
          referenceId: `blk_ref_${String(i).padStart(4, "0")}`,
          targetLabel: `Bot ${i}`,
        }),
        { nowMs: occurredAt + 1_000 },
      )
      items = merged.items
    }
    expect(items).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
    expect(items[0]?.eventId).toBe("blk_evt_65")
    expect(items[49]?.eventId).toBe("blk_evt_16")
    expect(items.some((i) => i.eventId === "blk_evt_15")).toBe(false)

    // Backdated event older than all 50 entries does not evict newer alerts or report changed
    const latestNow = BASE_NOW + 65 * stepMs + 1_000
    const ancient = mergeOwnerSecurityBlockRing(
      items,
      makeEvent({
        eventId: "blk_evt_ancient",
        occurredAt: BASE_NOW,
        referenceId: "blk_ref_old1",
        targetLabel: "Old",
      }),
      { nowMs: latestNow },
    )
    expect(ancient.changed).toBe(false)
    expect(ancient.mergedItem).toBeUndefined()
    expect(ancient.items).toHaveLength(50)
  })

  it("prunes entries older than 7-day TTL and entries at or before clearedBefore", () => {
    const expired = makeEvent({ eventId: "expired", occurredAt: BASE_NOW - OWNER_SECURITY_BLOCK_TTL_MS - 1 })
    const exactTtl = makeEvent({ eventId: "exact_ttl", occurredAt: BASE_NOW - OWNER_SECURITY_BLOCK_TTL_MS })
    const beforeClear = makeEvent({ eventId: "before_clear", occurredAt: BASE_NOW - 10_000 })
    const atClear = makeEvent({ eventId: "at_clear", occurredAt: BASE_NOW - 5_000 })
    const afterClear = makeEvent({ eventId: "after_clear", occurredAt: BASE_NOW - 1_000 })

    expect(
      pruneOwnerSecurityBlockRing([expired, exactTtl], { nowMs: BASE_NOW }).map((i) => i.eventId),
    ).toEqual(["exact_ttl"])

    expect(
      pruneOwnerSecurityBlockRing(
        [expired, exactTtl, beforeClear, atClear, afterClear],
        { nowMs: BASE_NOW, clearedBefore: BASE_NOW - 5_000 },
      ).map((i) => i.eventId),
    ).toEqual(["after_clear"])
  })

  it(
    "P0-3/P1-2: coalesces by (machineId, category, hint) without evicting older alerts and updates latest metadata",
    () => {
    const realOld = makeEvent({
      eventId: "blk_real_old",
      occurredAt: BASE_NOW - 600_000,
      machineId: "cm_healthy",
      category: "bot_settings",
      hint: "unexpected",
      targetLabel: "Real Bot",
      referenceId: "blk_real001",
    })
    const spam1 = makeEvent({
      eventId: "blk_spam_1",
      occurredAt: BASE_NOW,
      category: "message",
      hint: "device_reapproval",
      channelRef: "/.dm/gus#1813",
      messageSeq: 1,
      targetLabel: "First",
      referenceId: "blk_spam001",
    })

    let items: OwnerSecurityBlockEvent[] = [realOld, spam1]
    for (let i = 1; i <= 100; i += 1) {
      const merged = mergeOwnerSecurityBlockRing(
        items,
        makeEvent({
          eventId: `blk_spam_burst_${i}`,
          occurredAt: BASE_NOW + i * 1_000,
          category: "message",
          hint: "device_reapproval",
          channelRef: `/srv#1/ch-${i}`,
          messageSeq: i + 10,
          targetLabel: `Forged Bot ${i}`,
          referenceId: `blk_burst${String(i).padStart(3, "0")}`,
        }),
        { nowMs: BASE_NOW + 120_000 },
      )
      expect(merged.changed).toBe(true)
      expect(merged.mergedItem?.eventId).toBe("blk_spam_1")
      expect(merged.mergedItem?.referenceId).toBe("blk_spam001")
      items = merged.items
    }

    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      eventId: "blk_spam_1",
      referenceId: "blk_spam001",
      count: 101,
      occurredAt: BASE_NOW + 100_000,
      targetLabel: "Forged Bot 100",
      channelRef: "/srv#1/ch-100",
      messageSeq: 110,
    })
    expect(items[1]?.eventId).toBe("blk_real_old")

    // P1-2: coalescing onto a different channel without messageSeq clears stale messageSeq
    const channelSwitch = mergeOwnerSecurityBlockRing(
      items,
      makeEvent({
        eventId: "blk_spam_switch",
        occurredAt: BASE_NOW + 105_000,
        category: "message",
        hint: "device_reapproval",
        channelRef: "/srv#1/ch-other",
        messageSeq: undefined,
        targetLabel: "Other Channel",
        referenceId: "blk_sw001",
      }),
      { nowMs: BASE_NOW + 120_000 },
    )
    expect(channelSwitch.items[0]).toMatchObject({
      eventId: "blk_spam_1",
      channelRef: "/srv#1/ch-other",
      targetLabel: "Other Channel",
    })
    expect(channelSwitch.items[0]?.messageSeq).toBeUndefined()

    // Outside the 5-minute coalesce window, a new entry is created
    const later = mergeOwnerSecurityBlockRing(
      items,
      makeEvent({
        eventId: "blk_spam_later",
        occurredAt: BASE_NOW + 100_000 + OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1,
        category: "message",
        hint: "device_reapproval",
        referenceId: "blk_later01",
      }),
      { nowMs: BASE_NOW + 100_000 + OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 10 },
    )
    expect(later.items).toHaveLength(3)
    expect(later.items[0]?.eventId).toBe("blk_spam_later")
  })

  it("deduplicates cross-channel deliveries idempotently by eventId using max count", () => {
    const first = makeEvent({ eventId: "blk_same", occurredAt: BASE_NOW, count: 1 })
    const localUpdated = makeEvent({ eventId: "blk_same", occurredAt: BASE_NOW + 2_000, count: 3 })

    const r1 = mergeOwnerSecurityBlockRing([first], localUpdated, { nowMs: BASE_NOW + 5_000 })
    expect(r1.changed).toBe(true)
    expect(r1.items).toHaveLength(1)
    expect(r1.items[0]).toMatchObject({ eventId: "blk_same", count: 3, occurredAt: BASE_NOW + 2_000 })

    const r2 = mergeOwnerSecurityBlockRing(r1.items, first, { nowMs: BASE_NOW + 5_000 })
    expect(r2.changed).toBe(false)
    expect(r2.items[0]).toMatchObject({ eventId: "blk_same", count: 3, occurredAt: BASE_NOW + 2_000 })

    // P0-1: cross-machine eventId collision does NOT overwrite another machine's entry
    const crossMachine = mergeOwnerSecurityBlockRing(
      r1.items,
      makeEvent({ eventId: "blk_same", machineId: "cm_2", count: 99, occurredAt: BASE_NOW + 3_000 }),
      { nowMs: BASE_NOW + 5_000 },
    )
    expect(crossMachine.changed).toBe(true)
    expect(crossMachine.items).toHaveLength(2)
    expect(crossMachine.items.find((i) => i.machineId === "cm_1")?.count).toBe(3)
    expect(crossMachine.items.find((i) => i.machineId === "cm_2")?.count).toBe(99)
  })

  it(
    "P0-1: enforces max-min fair per-machine eviction across 3 machines so spam preserves floor(50/M) slots",
    () => {
    const stepMs = OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000
    const all: OwnerSecurityBlockEvent[] = []
    // Machine B (15 older alerts) and Machine C (10 older alerts)
    for (let i = 1; i <= 15; i += 1) {
      all.push(makeEvent({ eventId: `blk_b_${i}`, machineId: "cm_b", occurredAt: BASE_NOW + i * stepMs }))
    }
    for (let i = 1; i <= 10; i += 1) {
      all.push(makeEvent({ eventId: `blk_c_${i}`, machineId: "cm_c", occurredAt: BASE_NOW + i * stepMs }))
    }
    // Machine A spams 60 newer multi-window alerts
    for (let i = 1; i <= 60; i += 1) {
      all.push(makeEvent({ eventId: `blk_a_${i}`, machineId: "cm_a", occurredAt: BASE_NOW + (20 + i) * stepMs }))
    }
    const latestNow = BASE_NOW + 85 * stepMs
    const pruned = pruneOwnerSecurityBlockRing(all, { nowMs: latestNow })
    expect(pruned).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
    expect(pruned.filter((i) => i.machineId === "cm_b")).toHaveLength(15)
    expect(pruned.filter((i) => i.machineId === "cm_c")).toHaveLength(10)
    expect(pruned.filter((i) => i.machineId === "cm_a")).toHaveLength(25)

    // Balanced 3-machine flood (30 each = 90 total) -> every machine retains >= floor(50 / 3) = 16 slots
    const heavy: OwnerSecurityBlockEvent[] = []
    for (const m of ["cm_x", "cm_y", "cm_z"] as const) {
      for (let i = 1; i <= 30; i += 1) {
        heavy.push(makeEvent({ eventId: `blk_${m}_${i}`, machineId: m, occurredAt: BASE_NOW + i * stepMs }))
      }
    }
    const fair = pruneOwnerSecurityBlockRing(heavy, { nowMs: BASE_NOW + 35 * stepMs })
    expect(fair).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
    for (const m of ["cm_x", "cm_y", "cm_z"] as const) {
      expect(fair.filter((i) => i.machineId === m).length).toBeGreaterThanOrEqual(Math.floor(50 / 3))
    }
  })

  it("maps internal error codes cleanly to user-facing hints without leaking raw codes", () => {
    expect(mapOwnerSecurityBlockHint("OWNER_DEVICE_REVOKED")).toBe("device_reapproval")
    expect(mapOwnerSecurityBlockHint("OWNER_KEY_REVOKED")).toBe("device_reapproval")
    expect(mapOwnerSecurityBlockHint("OWNER_KEY_UNKNOWN")).toBe("device_reapproval")
    expect(mapOwnerSecurityBlockHint("OWNER_UNTRUSTED_SIGNER")).toBe("device_reapproval")
    expect(mapOwnerSecurityBlockHint("OWNER_SIG_REQUIRED")).toBe("device_reapproval")
    expect(mapOwnerSecurityBlockHint("OWNER_CLOCK_SKEW")).toBe("clock_or_sync")
    expect(mapOwnerSecurityBlockHint("OWNER_SIG_REPLAYED")).toBe("clock_or_sync")
    expect(mapOwnerSecurityBlockHint("OWNER_SIG_EXPIRED")).toBe("clock_or_sync")
    expect(mapOwnerSecurityBlockHint("OWNER_REVOCATION_STALE")).toBe("clock_or_sync")
    expect(mapOwnerSecurityBlockHint("OWNER_PAYLOAD_HASH_MISMATCH")).toBe("unexpected")
    expect(mapOwnerSecurityBlockHint("OWNER_SIG_INVALID")).toBe("unexpected")
    expect(mapOwnerSecurityBlockHint("UNKNOWN_CODE")).toBe("unexpected")
  })
})

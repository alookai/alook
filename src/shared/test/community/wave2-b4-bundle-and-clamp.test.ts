import { describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  clampWorkTurnEmbed,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatchForContract,
  prepareCommunityDeliveryEvents,
  prepareValidatedCommunityDeliveryEvents,
  WORK_TURN_EMBED_KIND,
  WS_EVENTS,
  type WorkTurnEmbed,
} from "../../src/index"

describe("Wave 2 B4: clampWorkTurnEmbed & bundle encoding invariants", () => {
  it("accounts for JSON array commas and enforces final <= maxBytes safety check on tight boundaries", () => {
    const blocks = Array.from({ length: 40 }, (_, i) => ({
      kind: "text" as const,
      text: `blk-${String(i).padStart(2, "0")}`,
    }))
    const embed: WorkTurnEmbed = {
      kind: WORK_TURN_EMBED_KIND,
      version: 1,
      turnId: "turn-comma-test",
      runtime: "claude",
      status: "completed",
      blocks,
    }
    const fullBytes = Buffer.byteLength(JSON.stringify(embed), "utf8")
    // Pick a tight maxBytes strictly below fullBytes by just a few bytes (smaller than the 39 JSON commas!)
    for (const delta of [1, 5, 15, 39, 100, 400]) {
      const limit = fullBytes - delta
      const clamped = clampWorkTurnEmbed(embed, limit)
      const actualBytes = Buffer.byteLength(JSON.stringify(clamped), "utf8")
      expect(actualBytes).toBeLessThanOrEqual(limit)
    }
  })

  it("sheds large 100-block embeds in priority order while staying strictly <= maxBytes", () => {
    const blocks = Array.from({ length: 100 }, (_, i) =>
      i % 2 === 0
        ? {
            kind: "tool_call" as const,
            callId: `call-${i}`,
            name: "Read",
            category: "read" as const,
            status: "completed" as const,
            outputPreview: "x".repeat(400),
            diff: { added: 1, removed: 0, preview: "d".repeat(400) },
          }
        : { kind: "reasoning" as const, text: "r".repeat(600) },
    )
    const embed: WorkTurnEmbed = {
      kind: WORK_TURN_EMBED_KIND,
      version: 1,
      turnId: "turn-big",
      runtime: "claude",
      status: "completed",
      blocks,
    }
    const clamped = clampWorkTurnEmbed(embed, 4_096)
    expect(Buffer.byteLength(JSON.stringify(clamped), "utf8")).toBeLessThanOrEqual(4_096)
  })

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

  it("clampWorkTurnEmbed trims long text blocks, strips tool_call previews, and enforces final pop guard", () => {
    // 1. Long text block (> 512 chars) alongside another block -> halves text block
    const multiTextEmbed: WorkTurnEmbed = {
      kind: WORK_TURN_EMBED_KIND,
      version: 1,
      turnId: "turn-long-text",
      runtime: "claude",
      status: "completed",
      blocks: [
        { kind: "text", text: "a".repeat(1200) },
        { kind: "text", text: "keep" },
      ],
    }
    const clampedText = clampWorkTurnEmbed(multiTextEmbed, 500)
    expect(Buffer.byteLength(JSON.stringify(clampedText), "utf8")).toBeLessThanOrEqual(500)

    // 2. Single tool_call block with outputPreview/target -> strips preview first, then drops block if still over budget
    const toolEmbed: WorkTurnEmbed = {
      kind: WORK_TURN_EMBED_KIND,
      version: 1,
      turnId: "turn-tool",
      runtime: "claude",
      status: "completed",
      blocks: [
        {
          kind: "tool_call",
          callId: "call-1",
          name: "Bash",
          category: "command",
          status: "completed",
          target: "/very/long/target/path",
          outputPreview: "output ".repeat(200),
        },
      ],
    }
    const strippedTool = clampWorkTurnEmbed(toolEmbed, 320)
    expect(Buffer.byteLength(JSON.stringify(strippedTool), "utf8")).toBeLessThanOrEqual(320)
    expect(strippedTool.blocks.length).toBe(1)

    const droppedTool = clampWorkTurnEmbed(toolEmbed, 160)
    expect(droppedTool.blocks).toEqual([])
  })
})

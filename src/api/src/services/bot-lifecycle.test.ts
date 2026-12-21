import { queries, type Database } from "@alook/shared/db"
import { describe, expect, it, vi } from "vitest"
import { createBotFromValidatedBody, parseAuditLogPayload } from "./bot-lifecycle"

describe("parseAuditLogPayload", () => {
  it("returns null for Object.prototype property names instead of throwing", () => {
    for (const kind of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      expect(parseAuditLogPayload(kind, "{}")).toBeNull()
    }
  })

  it("returns null for unknown kinds, invalid JSON, or schema mismatches", () => {
    expect(parseAuditLogPayload("unknown_kind", "{}")).toBeNull()
    expect(parseAuditLogPayload("text", "{not-json")).toBeNull()
    expect(parseAuditLogPayload("text", JSON.stringify({ text: "" }))).toBeNull()
  })

  it("parses valid payloads for known kinds", () => {
    const payload = { text: "hello", truncated: false, chars: 5 }
    expect(parseAuditLogPayload("text", JSON.stringify(payload))).toEqual(payload)
  })
})

describe("createBotFromValidatedBody paywall telemetry", () => {
  it("records bot.create paywall error on BOT_LIMIT_REACHED and fails open if WAE throws", async () => {
    const spy = vi.spyOn(queries.productPlan, "getBotCapacitySummary").mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      limit: 3,
      ownedCount: 3,
      activeCount: 3,
    })
    const writeDataPoint = vi.fn()
    const body = { name: "Bot", machineId: "m1", runtime: "claude-code" } as Parameters<typeof createBotFromValidatedBody>[3]
    try {
      const res = await createBotFromValidatedBody(
        { WS_DO_WORKER: {} as Fetcher, ANALYTICS: { writeDataPoint } },
        {} as Database,
        "u1",
        body,
      )
      expect(res.status).toBe(409)
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        blobs: expect.arrayContaining(["operation", "bot.create", "u1", "api", "server", "paywall", "free", "error", "bot_limit_reached"]),
      }))

      const failRes = await createBotFromValidatedBody(
        { WS_DO_WORKER: {} as Fetcher, ANALYTICS: { writeDataPoint: () => { throw new Error("wae down") } } },
        {} as Database,
        "u1",
        body,
      )
      expect(failRes.status).toBe(409)
    } finally {
      spy.mockRestore()
    }
  })
})

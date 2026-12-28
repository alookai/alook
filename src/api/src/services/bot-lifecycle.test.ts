import { queries, type Database } from "@alook/shared/db"
import { describe, expect, it, vi } from "vitest"
import { completeBotCreation, createBotFromValidatedBody, parseAuditLogPayload } from "./bot-lifecycle"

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

  it("records bot.create ok on success and error on race-condition entitlement limit", async () => {
    const capacitySpy = vi.spyOn(queries.productPlan, "getBotCapacitySummary").mockResolvedValue({
      plan: { id: "studio", displayName: "Studio" },
      isFounder: false,
      limit: 10,
      ownedCount: 1,
      activeCount: 1,
    })
    const machineSpy = vi.spyOn(queries.communityBot, "getMachineForOwner").mockResolvedValue({
      id: "m1",
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
    } as never)
    const createSpy = vi.spyOn(queries.communityBot, "createBot")
    const isLimitSpy = vi.spyOn(queries.communityBot, "isBotEntitlementLimitError")
    const userSpy = vi.spyOn(queries.user, "getUserPublic").mockResolvedValue({
      id: "u1",
      name: "Alice",
      discriminator: "0001",
    } as never)
    const dmSpy = vi.spyOn(queries.communityDm, "createOrGetDM").mockResolvedValue({ id: "dm_1" } as never)
    const friendSpy = vi.spyOn(queries.communityFriendship, "ensureNewSiblingBotFriendships").mockResolvedValue(undefined as never)
    const writeDataPoint = vi.fn()
    const body = { name: "Helper", description: "desc", machineId: "m1", runtime: "claude", greet: false } as Parameters<typeof createBotFromValidatedBody>[3]

    try {
      const limitErr = new Error("BOT_LIMIT_REACHED")
      createSpy.mockRejectedValueOnce(limitErr)
      isLimitSpy.mockReturnValueOnce(true)
      const raceRes = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ sent: 1 })) } as unknown as Fetcher, ANALYTICS: { writeDataPoint } },
        {} as Database,
        "u1",
        body,
      )
      expect(raceRes.status).toBe(409)
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        blobs: expect.arrayContaining(["operation", "bot.create", "u1", "paywall", "studio", "error", "bot_limit_reached"]),
      }))

      writeDataPoint.mockClear()
      createSpy.mockResolvedValueOnce({
        botId: "b_1",
        name: "Helper",
        discriminator: "0002",
        description: "desc",
        image: null,
      } as never)
      const okRes = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ sent: 1 })) } as unknown as Fetcher, ANALYTICS: { writeDataPoint } },
        {} as Database,
        "u1",
        body,
      )
      expect(okRes.status).toBe(201)
      expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
        blobs: ["operation", "bot.create", "u1", "api", "server", expect.any(String), "bot_create", "claude", "ok", "", ""],
      }))
    } finally {
      capacitySpy.mockRestore()
      machineSpy.mockRestore()
      createSpy.mockRestore()
      isLimitSpy.mockRestore()
      userSpy.mockRestore()
      dmSpy.mockRestore()
      friendSpy.mockRestore()
    }
  })

  it("re-reads live bot presence from D1 after creation instead of trusting pre-create machine.status", async () => {
    const capacitySpy = vi.spyOn(queries.productPlan, "getBotCapacitySummary").mockResolvedValue({
      plan: { id: "studio", displayName: "Studio" },
      isFounder: false,
      limit: 10,
      ownedCount: 0,
      activeCount: 0,
    })
    const machineSpy = vi.spyOn(queries.communityBot, "getMachineForOwner")
    const createSpy = vi.spyOn(queries.communityBot, "createBot")
    const userSpy = vi.spyOn(queries.user, "getUserPublic").mockResolvedValue({
      id: "u1",
      name: "Alice",
      discriminator: "0001",
    } as never)
    const dmSpy = vi.spyOn(queries.communityDm, "createOrGetDM").mockResolvedValue({ id: "dm_1" } as never)
    const friendSpy = vi
      .spyOn(queries.communityFriendship, "ensureNewSiblingBotFriendships")
      .mockResolvedValue(undefined as never)
    const presenceSpy = vi.spyOn(queries.communityMachine, "getBotPresenceStates")
    const peersSpy = vi.spyOn(queries.communityFriendship, "listDirectPresencePeersForUsers")
      .mockResolvedValue(new Map())
    const serversSpy = vi.spyOn(queries.communityMember, "listServerIdsForUsers")
      .mockResolvedValue(new Map())
    const body = {
      name: "Helper",
      description: "desc",
      machineId: "m1",
      runtime: "claude",
      greet: false,
    } as Parameters<typeof createBotFromValidatedBody>[3]

    try {
      // Direction A: machine online before create, offline before fanout -> offline, no BOT_RUNTIME_UPDATE
      machineSpy.mockResolvedValueOnce({
        id: "m1",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
      } as never)
      createSpy.mockResolvedValueOnce({
        botId: "b_off",
        name: "Helper",
        discriminator: "0002",
        description: "desc",
        image: null,
      } as never)
      presenceSpy.mockResolvedValueOnce({
        botUserIds: new Set(["b_off"]),
        onlineBotUserIds: new Set(),
        botStatuses: [],
      })
      const fetchA = vi.fn(async (_req: string | Request, _init?: RequestInit) => Response.json({ sent: 1 }))
      const resA = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: fetchA } as unknown as Fetcher },
        {} as Database,
        "u1",
        body,
      )
      expect(resA.status).toBe(201)
      expect((await resA.json() as { bot: { presence: string } }).bot.presence).toBe("offline")
      expect(fetchA.mock.calls.some((call) => String(call[1]?.body ?? "").includes("bot.runtime_update"))).toBe(false)

      // Direction A (mid-fanout drop): bot online on first check, offline on re-check -> HTTP returns offline
      machineSpy.mockResolvedValueOnce({
        id: "m1",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
      } as never)
      createSpy.mockResolvedValueOnce({
        botId: "b_mid",
        name: "Helper",
        discriminator: "0006",
        description: "desc",
        image: null,
      } as never)
      presenceSpy
        .mockResolvedValueOnce({
          botUserIds: new Set(["b_mid"]),
          onlineBotUserIds: new Set(["b_mid"]),
          botStatuses: [],
        })
        .mockResolvedValueOnce({
          botUserIds: new Set(["b_mid"]),
          onlineBotUserIds: new Set(),
          botStatuses: [],
        })
      const fetchMid = vi.fn(async (_req: string | Request, _init?: RequestInit) => Response.json({ sent: 1 }))
      const resMid = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: fetchMid } as unknown as Fetcher },
        {} as Database,
        "u1",
        body,
      )
      expect(resMid.status).toBe(201)
      expect((await resMid.json() as { bot: { presence: string } }).bot.presence).toBe("offline")
      expect(fetchMid.mock.calls.some((call) => String(call[1]?.body ?? "").includes("bot.runtime_update"))).toBe(false)

      // Direction B: machine stays online -> live D1 confirms online + BOT_RUNTIME_UPDATE emitted
      machineSpy.mockResolvedValueOnce({
        id: "m1",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
      } as never)
      createSpy.mockResolvedValueOnce({
        botId: "b_on",
        name: "Helper",
        discriminator: "0003",
        description: "desc",
        image: null,
      } as never)
      presenceSpy.mockResolvedValue({
        botUserIds: new Set(["b_on"]),
        onlineBotUserIds: new Set(["b_on"]),
        botStatuses: [],
      })
      const fetchB = vi.fn(async (_req: string | Request, _init?: RequestInit) => Response.json({ sent: 1 }))
      const resB = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: fetchB } as unknown as Fetcher },
        {} as Database,
        "u1",
        body,
      )
      expect(resB.status).toBe(201)
      expect((await resB.json() as { bot: { presence: string } }).bot.presence).toBe("online")
      expect(fetchB.mock.calls.some((call) => String(call[1]?.body ?? "").includes("bot.runtime_update"))).toBe(true)

      // Direction B fallback: getBotPresenceStates fails -> HTTP falls back without dirty broadcast
      machineSpy.mockResolvedValueOnce({
        id: "m1",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
      } as never)
      createSpy.mockResolvedValueOnce({
        botId: "b_err",
        name: "Helper",
        discriminator: "0004",
        description: "desc",
        image: null,
      } as never)
      presenceSpy.mockRejectedValueOnce(new Error("d1_down"))
      const fetchC = vi.fn(async (_req: string | Request, _init?: RequestInit) => Response.json({ sent: 1 }))
      const resC = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: fetchC } as unknown as Fetcher },
        {} as Database,
        "u1",
        body,
      )
      expect(resC.status).toBe(201)
      expect((await resC.json() as { bot: { presence: string } }).bot.presence).toBe("online")
      expect(fetchC.mock.calls.some((call) => String(call[1]?.body ?? "").includes("bot.runtime_update"))).toBe(false)

      // completeBotCreation default options path (no options argument)
      presenceSpy.mockResolvedValueOnce({
        botUserIds: new Set(["b_def"]),
        onlineBotUserIds: new Set(),
        botStatuses: [],
      })
      const wakeSpy = vi.spyOn(queries.communityBot, "getBotWakeContext").mockResolvedValueOnce({
        state: "not_ready",
      } as never)
      const defRes = await completeBotCreation(
        { WS_DO_WORKER: { fetch: fetchC } as unknown as Fetcher },
        {} as Database,
        "u1",
        { name: "Alice", discriminator: "0001" },
        [{ id: "b_def", name: "Def", discriminator: "0005", description: "", machineId: "m1" }],
      )
      wakeSpy.mockRestore()
      expect(defRes.dmIds.get("b_def")).toBe("dm_1")
      expect(defRes.onlineBotIds).toEqual(new Set())
    } finally {
      capacitySpy.mockRestore()
      machineSpy.mockRestore()
      createSpy.mockRestore()
      userSpy.mockRestore()
      dmSpy.mockRestore()
      friendSpy.mockRestore()
      presenceSpy.mockRestore()
      peersSpy.mockRestore()
      serversSpy.mockRestore()
    }
  })
})

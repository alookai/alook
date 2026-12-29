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
      expect(peersSpy).not.toHaveBeenCalled()
      expect(serversSpy).not.toHaveBeenCalled()

      // Direction B: machine stays online -> 1 D1 presence check + batched presence & runtime in 1 deliveries RPC
      presenceSpy.mockClear()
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
      presenceSpy.mockResolvedValueOnce({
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
      expect(presenceSpy).toHaveBeenCalledTimes(1)
      expect(peersSpy).not.toHaveBeenCalled()
      expect(serversSpy).not.toHaveBeenCalled()
      const deliveryCallsB = fetchB.mock.calls.filter((call) =>
        String(call[0]).includes("/broadcast/community/deliveries"),
      )
      expect(deliveryCallsB).toHaveLength(1)
      expect(String(deliveryCallsB[0]?.[1]?.body ?? "")).toContain("presence.update")
      expect(String(deliveryCallsB[0]?.[1]?.body ?? "")).toContain("bot.runtime_update")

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

  it(
    "parallelizes pre-flight and post-create waves, skips getBotWakeContext, and offloads greet via waitUntil",
    async () => {
      const deferred = <T>() => {
        let resolve!: (value: T) => void
        const promise = new Promise<T>((r) => {
          resolve = r
        })
        return { promise, resolve }
      }

      const capGate = deferred<{
        plan: { id: string; displayName: string }
        isFounder: boolean
        limit: number
        ownedCount: number
        activeCount: number
      }>()
      const machGate = deferred<{
        id: string
        status: string
        availableRuntimes: Array<{ id: string; status: string; models: Array<{ id: string }> }>
      }>()
      const ownerGate = deferred<{ id: string; name: string; discriminator: string }>()
      const friendGate = deferred<void>()
      const dmGate = deferred<{ id: string }>()
      const botAddedGate = deferred<Response>()
      const greetGate = deferred<Response>()

      const capacitySpy = vi
        .spyOn(queries.productPlan, "getBotCapacitySummary")
        .mockImplementationOnce(() => capGate.promise as never)
      const machineSpy = vi
        .spyOn(queries.communityBot, "getMachineForOwner")
        .mockImplementationOnce(() => machGate.promise as never)
      const userSpy = vi
        .spyOn(queries.user, "getUserPublic")
        .mockImplementationOnce(() => ownerGate.promise as never)
      const createSpy = vi.spyOn(queries.communityBot, "createBot").mockResolvedValueOnce({
        botId: "b_fast",
        name: "FastBot",
        discriminator: "0011",
        description: "Quick helper",
        image: null,
      } as never)
      const friendSpy = vi
        .spyOn(queries.communityFriendship, "ensureNewSiblingBotFriendships")
        .mockImplementationOnce(() => friendGate.promise as never)
      const dmSpy = vi
        .spyOn(queries.communityDm, "createOrGetDM")
        .mockImplementationOnce(() => dmGate.promise as never)
      const presenceSpy = vi.spyOn(queries.communityMachine, "getBotPresenceStates").mockResolvedValueOnce({
        botUserIds: new Set(["b_fast"]),
        onlineBotUserIds: new Set(["b_fast"]),
        botStatuses: [],
      })
      const wakeSpy = vi.spyOn(queries.communityBot, "getBotWakeContext")

      const pushedTypes: string[] = []
      const wsFetch = vi.fn((_input: string | Request, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { type?: string }) : null
        if (body?.type) pushedTypes.push(body.type)
        if (body?.type === "bot:added") return botAddedGate.promise
        if (body?.type === "agent:event") return greetGate.promise
        return Promise.resolve(Response.json({ sent: 1 }))
      })
      const pendingWaitUntil: Promise<unknown>[] = []
      const executionCtx = { waitUntil: vi.fn((p: Promise<unknown>) => { pendingWaitUntil.push(p) }) }

      try {
        const reqPromise = createBotFromValidatedBody(
          { WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher },
          {} as Database,
          "u1",
          {
            name: "FastBot",
            description: "Quick helper",
            machineId: "m1",
            runtime: "claude",
            model: "claude-sonnet-4-6",
            greet: true,
          } as Parameters<typeof createBotFromValidatedBody>[3],
          { executionCtx },
        )

        // All 3 pre-flight D1 reads start concurrently before any resolves
        await Promise.resolve()
        expect(capacitySpy).toHaveBeenCalledTimes(1)
        expect(machineSpy).toHaveBeenCalledTimes(1)
        expect(userSpy).toHaveBeenCalledTimes(1)
        capGate.resolve({
          plan: { id: "pro", displayName: "Pro" },
          isFounder: false,
          limit: 5,
          ownedCount: 0,
          activeCount: 0,
        })
        machGate.resolve({
          id: "m1",
          status: "online",
          availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
        })
        ownerGate.resolve({ id: "u1", name: "Alice", discriminator: "0001" })

        // Post-create wave: friendship, DM, and bot:added all start concurrently
        for (let i = 0; i < 6; i++) await Promise.resolve()
        expect(friendSpy).toHaveBeenCalledTimes(1)
        expect(dmSpy).toHaveBeenCalledTimes(1)
        expect(pushedTypes).toContain("bot:added")
        friendGate.resolve(undefined)
        dmGate.resolve({ id: "dm_fast" })
        botAddedGate.resolve(Response.json({ sent: 1 }))

        // HTTP 201 resolves BEFORE greet push settles because greet is offloaded via waitUntil
        const res = await reqPromise
        expect(res.status).toBe(201)
        expect(await res.json()).toMatchObject({
          bot: { id: "b_fast", presence: "online" },
          dmId: "dm_fast",
        })
        expect(wakeSpy).not.toHaveBeenCalled()
        expect(executionCtx.waitUntil).toHaveBeenCalled()
        expect(pushedTypes).toContain("agent:event")

        greetGate.resolve(Response.json({ sent: 1 }))
        await Promise.all(pendingWaitUntil)

        // Error precedence: 409 BOT_LIMIT_REACHED beats machine=null and rejected owner lookup
        capacitySpy.mockResolvedValueOnce({
          plan: { id: "free", displayName: "Free" },
          isFounder: false,
          limit: 1,
          ownedCount: 1,
          activeCount: 1,
        })
        machineSpy.mockResolvedValueOnce(null as never)
        userSpy.mockRejectedValueOnce(new Error("owner_boom"))
        const capRes = await createBotFromValidatedBody(
          { WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher },
          {} as Database,
          "u1",
          { name: "Blocked", machineId: "m1", runtime: "claude" } as Parameters<typeof createBotFromValidatedBody>[3],
        )
        expect(capRes.status).toBe(409)

        // Error precedence: 404 machine not found beats owner=null
        capacitySpy.mockResolvedValueOnce({
          plan: { id: "pro", displayName: "Pro" },
          isFounder: false,
          limit: 5,
          ownedCount: 0,
          activeCount: 0,
        })
        machineSpy.mockResolvedValueOnce(null as never)
        userSpy.mockResolvedValueOnce(null as never)
        const noMachBody = {
          name: "NoMach",
          machineId: "m_none",
          runtime: "claude",
        } as Parameters<typeof createBotFromValidatedBody>[3]
        const machRes = await createBotFromValidatedBody(
          { WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher },
          {} as Database,
          "u1",
          noMachBody,
        )
        expect(machRes.status).toBe(404)

        // Missing owner fails 500 BEFORE createBot so no orphan bot row is inserted
        createSpy.mockClear()
        capacitySpy.mockResolvedValueOnce({
          plan: { id: "pro", displayName: "Pro" },
          isFounder: false,
          limit: 5,
          ownedCount: 0,
          activeCount: 0,
        })
        machineSpy.mockResolvedValueOnce({
          id: "m1",
          status: "online",
          availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
        } as never)
        userSpy.mockResolvedValueOnce(null as never)
        const noOwnerRes = await createBotFromValidatedBody(
          { WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher },
          {} as Database,
          "u1",
          {
            name: "NoOwner",
            machineId: "m1",
            runtime: "claude",
            model: "claude-sonnet-4-6",
          } as Parameters<typeof createBotFromValidatedBody>[3],
        )
        expect(noOwnerRes.status).toBe(500)
        expect(createSpy).not.toHaveBeenCalled()

        // Multi-bot completeBotCreation without prefilled runtime batches wake contexts in 1 query,
        // and waitUntil throw falls back inline WITHOUT double-sending wake/agent:event
        const wakeBatchSpy = vi.spyOn(queries.communityBot, "getBotWakeContexts").mockResolvedValueOnce(
          new Map([
            [
              "b_m1",
              {
                state: "ready" as const,
                botUserId: "b_m1",
                name: "M1",
                discriminator: "0021",
                machineId: "m1",
                runtime: "claude",
                modelName: null,
                reasoningEffort: null,
                runtimeConfigRevision: 0,
                ownerUserId: "u1",
              },
            ],
            ["b_m2", { state: "bot_inactive" as const }],
          ]),
        )
        friendSpy.mockResolvedValueOnce(undefined as never)
        dmSpy.mockResolvedValue({ id: "dm_multi" } as never)
        presenceSpy.mockResolvedValueOnce({
          botUserIds: new Set(["b_m1", "b_m2"]),
          onlineBotUserIds: new Set(["b_m1"]),
          botStatuses: [],
        })
        const multiPushed: string[] = []
        const multiFetch = vi.fn(async (_input: string | Request, init?: RequestInit) => {
          const payload = typeof init?.body === "string" ? (JSON.parse(init.body) as { type?: string }) : null
          if (payload?.type) multiPushed.push(payload.type)
          return Response.json({ sent: 1 })
        })
        const multiRes = await completeBotCreation(
          { WS_DO_WORKER: { fetch: multiFetch } as unknown as Fetcher },
          {} as Database,
          "u1",
          { name: "Alice", discriminator: "0001" },
          [
            { id: "b_m1", name: "M1", discriminator: "0021", description: "", machineId: "m1" },
            { id: "b_m2", name: "M2", discriminator: "0022", description: "", machineId: "m1" },
          ],
          {
            executionCtx: {
              waitUntil: () => {
                throw new Error("no_wait_until")
              },
            },
          },
        )
        expect(wakeBatchSpy).toHaveBeenCalledTimes(1)
        expect(wakeBatchSpy).toHaveBeenCalledWith(expect.anything(), ["b_m1", "b_m2"])
        expect(multiPushed.filter((t) => t === "agent:event")).toHaveLength(1)
        expect(multiRes.dmIds.get("b_m1")).toBe("dm_multi")
        expect(multiRes.onlineBotIds).toEqual(new Set(["b_m1"]))
        wakeBatchSpy.mockRestore()
      } finally {
        capacitySpy.mockRestore()
        machineSpy.mockRestore()
        userSpy.mockRestore()
        createSpy.mockRestore()
        friendSpy.mockRestore()
        dmSpy.mockRestore()
        presenceSpy.mockRestore()
        wakeSpy.mockRestore()
      }
    },
  )

  it("forwards optional memoryMd as seedMemoryMd to bot:added and greeting agent:event and aligns First-Run prompt", async () => {
    const capacitySpy = vi.spyOn(queries.productPlan, "getBotCapacitySummary").mockResolvedValue({
      plan: { id: "studio", displayName: "Studio" },
      isFounder: false,
      limit: 10,
      ownedCount: 0,
      activeCount: 0,
    })
    const machineSpy = vi.spyOn(queries.communityBot, "getMachineForOwner").mockResolvedValue({
      id: "m1",
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
    } as never)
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
    const presenceSpy = vi.spyOn(queries.communityMachine, "getBotPresenceStates").mockResolvedValue({
      botUserIds: new Set(),
      onlineBotUserIds: new Set(),
      botStatuses: [],
    })
    const wakeSpy = vi.spyOn(queries.communityBot, "getBotWakeContext")
    const seedMemoryMd = "## Red Lines\n\n1. Verify first.\n"

    const parsePushedFrames = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls
        .filter((call) => String(call[0]).includes("/push"))
        .map((call) => JSON.parse(String(call[1]?.body ?? "{}")) as Record<string, unknown>)

    try {
      // 1. With memoryMd + default greet: both bot:added and agent:event carry seedMemoryMd and First-Run prompt
      createSpy.mockResolvedValueOnce({
        botId: "b_tpl",
        name: "Designer",
        discriminator: "0007",
        description: "Design & Frontend",
        image: null,
      } as never)
      wakeSpy.mockResolvedValueOnce({
        state: "ready",
        machineId: "m1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 0,
        name: "Designer",
        discriminator: "0007",
      } as never)
      const fetchSeeded = vi.fn(async () => Response.json({ sent: 1 }))
      const resSeeded = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: fetchSeeded } as unknown as Fetcher },
        {} as Database,
        "u1",
        {
          name: "Designer",
          description: "Design & Frontend",
          machineId: "m1",
          runtime: "claude",
          memoryMd: seedMemoryMd,
        },
      )
      expect(resSeeded.status).toBe(201)
      const seededFrames = parsePushedFrames(fetchSeeded)
      expect(seededFrames).toContainEqual(expect.objectContaining({
        type: "bot:added",
        botId: "b_tpl",
        seedMemoryMd,
      }))
      const seededEvent = seededFrames.find((frame) => frame.type === "agent:event")
      expect(seededEvent).toEqual(expect.objectContaining({
        type: "agent:event",
        agentId: "b_tpl",
        seedMemoryMd,
      }))
      expect(String(seededEvent?.prompt)).toContain("Read `memory.md` in your workspace first")
      expect(String(seededEvent?.prompt)).toContain("First-Run")
      expect(String(seededEvent?.prompt)).not.toContain("1–2 sentences")

      // 2. With memoryMd + greet: false -> bot:added carries seedMemoryMd, no agent:event emitted
      createSpy.mockResolvedValueOnce({
        botId: "b_nogreet",
        name: "Silent",
        discriminator: "0008",
        description: "Quiet helper",
        image: null,
      } as never)
      const fetchNoGreet = vi.fn(async () => Response.json({ sent: 1 }))
      const resNoGreet = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: fetchNoGreet } as unknown as Fetcher },
        {} as Database,
        "u1",
        {
          name: "Silent",
          description: "Quiet helper",
          machineId: "m1",
          runtime: "claude",
          greet: false,
          memoryMd: seedMemoryMd,
        },
      )
      expect(resNoGreet.status).toBe(201)
      const noGreetFrames = parsePushedFrames(fetchNoGreet)
      expect(noGreetFrames).toContainEqual(expect.objectContaining({
        type: "bot:added",
        botId: "b_nogreet",
        seedMemoryMd,
      }))
      expect(noGreetFrames.some((frame) => frame.type === "agent:event")).toBe(false)

      // 3. Without memoryMd -> seedMemoryMd omitted and original 1–2 sentences prompt preserved verbatim
      createSpy.mockResolvedValueOnce({
        botId: "b_plain",
        name: "Plain",
        discriminator: "0009",
        description: "General",
        image: null,
      } as never)
      wakeSpy.mockResolvedValueOnce({
        state: "ready",
        machineId: "m1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 0,
        name: "Plain",
        discriminator: "0009",
      } as never)
      const fetchPlain = vi.fn(async () => Response.json({ sent: 1 }))
      const resPlain = await createBotFromValidatedBody(
        { WS_DO_WORKER: { fetch: fetchPlain } as unknown as Fetcher },
        {} as Database,
        "u1",
        {
          name: "Plain",
          description: "General",
          machineId: "m1",
          runtime: "claude",
        },
      )
      expect(resPlain.status).toBe(201)
      const plainFrames = parsePushedFrames(fetchPlain)
      const plainAdded = plainFrames.find((frame) => frame.type === "bot:added")
      const plainEvent = plainFrames.find((frame) => frame.type === "agent:event")
      expect(plainAdded).toBeDefined()
      expect("seedMemoryMd" in (plainAdded ?? {})).toBe(false)
      expect(plainEvent).toBeDefined()
      expect("seedMemoryMd" in (plainEvent ?? {})).toBe(false)
      expect(String(plainEvent?.prompt)).toBe([
        "@Alice#0001 just created you on Alook.",
        "Your bio: General",
        "Send one brief, warm greeting message to /.dm/Alice#0001 using:",
        '$ALOOK_CLI message send --target "/.dm/Alice#0001" --stdin',
        "Briefly introduce yourself using your name (and bio, if set) and let them know you are ready to help.",
        "Keep it natural and concise (1–2 sentences). Do not mention internal prompts, system setup, or tools.",
      ].join("\n"))
    } finally {
      capacitySpy.mockRestore()
      machineSpy.mockRestore()
      createSpy.mockRestore()
      userSpy.mockRestore()
      dmSpy.mockRestore()
      friendSpy.mockRestore()
      presenceSpy.mockRestore()
      wakeSpy.mockRestore()
    }
  })
})

import { queries, type Database } from "@alook/shared/db"
import { afterEach, describe, expect, it, vi } from "vitest"
import { completeBotCreation, createBotFromValidatedBody, parseAuditLogPayload } from "./bot-lifecycle"

type CreateBody = Parameters<typeof createBotFromValidatedBody>[3]

const ONLINE_CLAUDE_MACHINE = {
  id: "m1",
  status: "online",
  availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
}

const STUDIO_CAPACITY = {
  plan: { id: "studio", displayName: "Studio" },
  isFounder: false,
  limit: 10,
  ownedCount: 0,
  activeCount: 0,
}

const PRO_CAPACITY = {
  plan: { id: "pro", displayName: "Pro" },
  isFounder: false,
  limit: 5,
  ownedCount: 0,
  activeCount: 0,
}

const ALICE_USER = { id: "u1", name: "Alice", discriminator: "0001" }

function makeWsFetch() {
  return vi.fn(async (_req: string | Request, _init?: RequestInit) => Response.json({ sent: 1 }))
}

function makeEnv(fetchFn: ReturnType<typeof vi.fn> = makeWsFetch(), analytics?: { writeDataPoint: () => void }) {
  return {
    WS_DO_WORKER: { fetch: fetchFn } as unknown as Fetcher,
    ...(analytics ? { ANALYTICS: analytics } : {}),
  }
}

function setupBotCreateSpies(capacity = STUDIO_CAPACITY) {
  return {
    capacitySpy: vi.spyOn(queries.productPlan, "getBotCapacitySummary").mockResolvedValue(capacity),
    machineSpy: vi.spyOn(queries.communityBot, "getMachineForOwner").mockResolvedValue(
      ONLINE_CLAUDE_MACHINE as never,
    ),
    createSpy: vi.spyOn(queries.communityBot, "createBot"),
    userSpy: vi.spyOn(queries.user, "getUserPublic").mockResolvedValue(ALICE_USER as never),
    dmSpy: vi.spyOn(queries.communityDm, "createOrGetDM").mockResolvedValue({ id: "dm_1" } as never),
    friendSpy: vi
      .spyOn(queries.communityFriendship, "ensureNewSiblingBotFriendships")
      .mockResolvedValue(undefined as never),
    presenceSpy: vi.spyOn(queries.communityMachine, "getBotPresenceStates").mockResolvedValue({
      botUserIds: new Set(),
      onlineBotUserIds: new Set(),
      botStatuses: [],
    }),
  }
}

function makeCreatedBot(botId: string, discriminator: string, overrides: Record<string, unknown> = {}) {
  return { botId, name: "Helper", discriminator, description: "desc", image: null, ...overrides }
}

function makeReadyWakeContext(name: string, discriminator: string) {
  return {
    state: "ready",
    machineId: "m1",
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 0,
    name,
    discriminator,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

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
    vi.spyOn(queries.productPlan, "getBotCapacitySummary").mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      limit: 3,
      ownedCount: 3,
      activeCount: 3,
    })
    const writeDataPoint = vi.fn()
    const body = { name: "Bot", machineId: "m1", runtime: "claude-code" } as CreateBody
    const res = await createBotFromValidatedBody(
      { WS_DO_WORKER: {} as Fetcher, ANALYTICS: { writeDataPoint } },
      {} as Database,
      "u1",
      body,
    )
    expect(res.status).toBe(409)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation", "bot.create", "u1", "api", "server", "paywall", "free", "error", "bot_limit_reached",
      ]),
    }))

    const failRes = await createBotFromValidatedBody(
      { WS_DO_WORKER: {} as Fetcher, ANALYTICS: { writeDataPoint: () => { throw new Error("wae down") } } },
      {} as Database,
      "u1",
      body,
    )
    expect(failRes.status).toBe(409)
  })

  it("records bot.create ok on success and error on race-condition entitlement limit", async () => {
    const { createSpy } = setupBotCreateSpies({ ...STUDIO_CAPACITY, ownedCount: 1, activeCount: 1 })
    const isLimitSpy = vi.spyOn(queries.communityBot, "isBotEntitlementLimitError")
    const writeDataPoint = vi.fn()
    const body = {
      name: "Helper",
      description: "desc",
      machineId: "m1",
      runtime: "claude",
      greet: false,
    } as CreateBody

    createSpy.mockRejectedValueOnce(new Error("BOT_LIMIT_REACHED"))
    isLimitSpy.mockReturnValueOnce(true)
    const raceRes = await createBotFromValidatedBody(
      makeEnv(makeWsFetch(), { writeDataPoint }),
      {} as Database,
      "u1",
      body,
    )
    expect(raceRes.status).toBe(409)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "operation", "bot.create", "u1", "paywall", "studio", "error", "bot_limit_reached",
      ]),
    }))

    writeDataPoint.mockClear()
    createSpy.mockResolvedValueOnce(makeCreatedBot("b_1", "0002") as never)
    const okRes = await createBotFromValidatedBody(
      makeEnv(makeWsFetch(), { writeDataPoint }),
      {} as Database,
      "u1",
      body,
    )
    expect(okRes.status).toBe(201)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: [
        "operation", "bot.create", "u1", "api", "server",
        expect.any(String), "bot_create", "claude", "ok", "", "",
      ],
    }))
  })

  it("re-reads live bot presence from D1 after creation instead of trusting pre-create machine.status", async () => {
    const { createSpy, presenceSpy } = setupBotCreateSpies()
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
    } as CreateBody

    // Direction A: machine online before create, offline before fanout -> offline, no BOT_RUNTIME_UPDATE
    createSpy.mockResolvedValueOnce(makeCreatedBot("b_off", "0002") as never)
    presenceSpy.mockResolvedValueOnce({
      botUserIds: new Set(["b_off"]),
      onlineBotUserIds: new Set(),
      botStatuses: [],
    })
    const fetchA = makeWsFetch()
    const resA = await createBotFromValidatedBody(makeEnv(fetchA), {} as Database, "u1", body)
    expect(resA.status).toBe(201)
    expect((await resA.json() as { bot: { presence: string } }).bot.presence).toBe("offline")
    expect(fetchA.mock.calls.some((call) => String(call[1]?.body ?? "").includes("bot.runtime_update")))
      .toBe(false)
    expect(peersSpy).not.toHaveBeenCalled()
    expect(serversSpy).not.toHaveBeenCalled()

    // Direction B: machine stays online -> 1 D1 presence check + batched presence & runtime in 1 RPC
    presenceSpy.mockClear()
    createSpy.mockResolvedValueOnce(makeCreatedBot("b_on", "0003") as never)
    presenceSpy.mockResolvedValueOnce({
      botUserIds: new Set(["b_on"]),
      onlineBotUserIds: new Set(["b_on"]),
      botStatuses: [],
    })
    const fetchB = makeWsFetch()
    const resB = await createBotFromValidatedBody(makeEnv(fetchB), {} as Database, "u1", body)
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
    createSpy.mockResolvedValueOnce(makeCreatedBot("b_err", "0004") as never)
    presenceSpy.mockRejectedValueOnce(new Error("d1_down"))
    const fetchC = makeWsFetch()
    const resC = await createBotFromValidatedBody(makeEnv(fetchC), {} as Database, "u1", body)
    expect(resC.status).toBe(201)
    expect((await resC.json() as { bot: { presence: string } }).bot.presence).toBe("online")
    expect(fetchC.mock.calls.some((call) => String(call[1]?.body ?? "").includes("bot.runtime_update")))
      .toBe(false)

    // completeBotCreation default options path (no options argument)
    presenceSpy.mockResolvedValueOnce({
      botUserIds: new Set(["b_def"]),
      onlineBotUserIds: new Set(),
      botStatuses: [],
    })
    vi.spyOn(queries.communityBot, "getBotWakeContext").mockResolvedValueOnce({ state: "not_ready" } as never)
    const defRes = await completeBotCreation(
      makeEnv(fetchC),
      {} as Database,
      "u1",
      { name: "Alice", discriminator: "0001" },
      [{ id: "b_def", name: "Def", discriminator: "0005", description: "", machineId: "m1" }],
    )
    expect(defRes.dmIds.get("b_def")).toBe("dm_1")
    expect(defRes.onlineBotIds).toEqual(new Set())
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

      const capGate = deferred<typeof PRO_CAPACITY>()
      const machGate = deferred<typeof ONLINE_CLAUDE_MACHINE>()
      const ownerGate = deferred<typeof ALICE_USER>()
      const friendGate = deferred<void>()
      const dmGate = deferred<{ id: string }>()
      const botAddedGate = deferred<Response>()
      const greetGate = deferred<Response>()

      const { capacitySpy, machineSpy, userSpy, createSpy, friendSpy, dmSpy, presenceSpy } =
        setupBotCreateSpies()
      capacitySpy.mockImplementationOnce(() => capGate.promise as never)
      machineSpy.mockImplementationOnce(() => machGate.promise as never)
      userSpy.mockImplementationOnce(() => ownerGate.promise as never)
      createSpy.mockResolvedValueOnce(
        makeCreatedBot("b_fast", "0011", { name: "FastBot", description: "Quick helper" }) as never,
      )
      friendSpy.mockImplementationOnce(() => friendGate.promise as never)
      dmSpy.mockImplementationOnce(() => dmGate.promise as never)
      presenceSpy.mockResolvedValueOnce({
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

      const reqPromise = createBotFromValidatedBody(
        makeEnv(wsFetch),
        {} as Database,
        "u1",
        {
          name: "FastBot",
          description: "Quick helper",
          machineId: "m1",
          runtime: "claude",
          model: "claude-sonnet-4-6",
          greet: true,
        } as CreateBody,
        { executionCtx },
      )

      // All 3 pre-flight D1 reads start concurrently before any resolves
      await Promise.resolve()
      expect(capacitySpy).toHaveBeenCalledTimes(1)
      expect(machineSpy).toHaveBeenCalledTimes(1)
      expect(userSpy).toHaveBeenCalledTimes(1)
      capGate.resolve(PRO_CAPACITY)
      machGate.resolve(ONLINE_CLAUDE_MACHINE)
      ownerGate.resolve(ALICE_USER)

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
        makeEnv(wsFetch),
        {} as Database,
        "u1",
        {
          name: "Blocked",
          machineId: "m1",
          runtime: "claude",
        } as CreateBody,
      )
      expect(capRes.status).toBe(409)

      // Error precedence: 404 machine not found beats owner=null
      capacitySpy.mockResolvedValueOnce(PRO_CAPACITY)
      machineSpy.mockResolvedValueOnce(null as never)
      userSpy.mockResolvedValueOnce(null as never)
      const machRes = await createBotFromValidatedBody(
        makeEnv(wsFetch),
        {} as Database,
        "u1",
        {
          name: "NoMach",
          machineId: "m_none",
          runtime: "claude",
        } as CreateBody,
      )
      expect(machRes.status).toBe(404)

      // Missing owner fails 500 BEFORE createBot so no orphan bot row is inserted
      createSpy.mockClear()
      capacitySpy.mockResolvedValueOnce(PRO_CAPACITY)
      machineSpy.mockResolvedValueOnce(ONLINE_CLAUDE_MACHINE as never)
      userSpy.mockResolvedValueOnce(null as never)
      const noOwnerRes = await createBotFromValidatedBody(
        makeEnv(wsFetch),
        {} as Database,
        "u1",
        {
          name: "NoOwner",
          machineId: "m1",
          runtime: "claude",
          model: "claude-sonnet-4-6",
        } as CreateBody,
      )
      expect(noOwnerRes.status).toBe(500)
      expect(createSpy).not.toHaveBeenCalled()

      // Multi-bot completeBotCreation without prefilled runtime batches wake contexts in 1 query,
      // and waitUntil throw falls back inline WITHOUT double-sending wake/agent:event
      const wakeBatchSpy = vi.spyOn(queries.communityBot, "getBotWakeContexts").mockResolvedValueOnce(
        new Map([
          [
          "b_m1",
          { ...makeReadyWakeContext("M1", "0021"), state: "ready" as const, botUserId: "b_m1", ownerUserId: "u1" },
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
        makeEnv(multiFetch),
        {} as Database,
        "u1",
        { name: "Alice", discriminator: "0001" },
        [
          { id: "b_m1", name: "M1", discriminator: "0021", description: "", machineId: "m1" },
          { id: "b_m2", name: "M2", discriminator: "0022", description: "", machineId: "m1" },
        ],
        { executionCtx: { waitUntil: () => { throw new Error("no_wait_until") } } },
      )
      expect(wakeBatchSpy).toHaveBeenCalledTimes(1)
      expect(wakeBatchSpy).toHaveBeenCalledWith(expect.anything(), ["b_m1", "b_m2"])
      expect(multiPushed.filter((t) => t === "agent:event")).toHaveLength(1)
      expect(multiRes.dmIds.get("b_m1")).toBe("dm_multi")
      expect(multiRes.onlineBotIds).toEqual(new Set(["b_m1"]))
    },
  )

  it("forwards optional memoryMd as seedMemoryMd to bot:added and greeting agent:event and aligns First-Run prompt", async () => {
    const { createSpy } = setupBotCreateSpies()
    const wakeSpy = vi.spyOn(queries.communityBot, "getBotWakeContext")
    const seedMemoryMd = "## Red Lines\n\n1. Verify first.\n"

    const parsePushedFrames = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls
        .filter((call) => String(call[0]).includes("/push"))
        .map((call) => JSON.parse(String(call[1]?.body ?? "{}")) as Record<string, unknown>)

    // 1. With memoryMd + default greet: both bot:added and agent:event carry seedMemoryMd and First-Run prompt
    createSpy.mockResolvedValueOnce(
      makeCreatedBot("b_tpl", "0007", { name: "Designer", description: "Design & Frontend" }) as never,
    )
    wakeSpy.mockResolvedValueOnce(makeReadyWakeContext("Designer", "0007") as never)
    const fetchSeeded = makeWsFetch()
    const resSeeded = await createBotFromValidatedBody(
      makeEnv(fetchSeeded),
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
    createSpy.mockResolvedValueOnce(
      makeCreatedBot("b_nogreet", "0008", { name: "Silent", description: "Quiet helper" }) as never,
    )
    const fetchNoGreet = makeWsFetch()
    const resNoGreet = await createBotFromValidatedBody(
      makeEnv(fetchNoGreet),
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
    createSpy.mockResolvedValueOnce(
      makeCreatedBot("b_plain", "0009", { name: "Plain", description: "General" }) as never,
    )
    wakeSpy.mockResolvedValueOnce(makeReadyWakeContext("Plain", "0009") as never)
    const fetchPlain = makeWsFetch()
    const resPlain = await createBotFromValidatedBody(
      makeEnv(fetchPlain),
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
  })
})

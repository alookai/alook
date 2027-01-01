import * as crypto from "node:crypto"
import {
  OWNER_AUTH_CTRL_DOMAIN,
  buildOwnerSigningInput,
  canonicalizeOwnerAuthJson,
  type OwnerAuthEnvelope,
} from "@alook/shared/owner-auth"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeExecutionCtx,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    findActiveCredentialByBearer: vi.fn(),
    getBotPresenceStates: vi.fn(),
    isBotOnline: vi.fn(),
    listMachinesForUser: vi.fn(),
    clearBotActivityPresetOnDeactivate: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    listBotsForOwner: vi.fn(),
    getBotDailyTokenUsageForOwner: vi.fn(),
    getBotOwnedBy: vi.fn(),
    getMachineForOwner: vi.fn(),
    createBot: vi.fn(),
    updateBot: vi.fn(),
    persistBotProfileOwnerAuthIfMissing: vi.fn(),
    updateBotRuntimeConfig: vi.fn(),
    updateBotAllowRemoteMachines: vi.fn(),
    softDeleteBot: vi.fn(),
    listBotServerMemberships: vi.fn(),
    listBotChannelFollowTargets: vi.fn(),
    listBotScheduleEventIds: vi.fn(),
    setBotActive: vi.fn(),
    getBotWakeContext: vi.fn(),
  },
  communityBotCreation: {
    getCreationRequest: vi.fn(),
    decideCreationRequest: vi.fn(),
    projectCreationRequest: vi.fn((row: unknown) => row),
    BotCreationError: class extends Error {
      status = 400
      code = "ERR"
    },
  },
  productPlan: {
    resolveBotsMaxForUser: vi.fn(),
    getBotCapacitySummary: vi.fn(),
  },
  user: {
    getUserPublic: vi.fn(),
    getUserInternal: vi.fn(),
  },
  communityUserProfile: { getProfile: vi.fn() },
  communityFriendship: {
    ensureNewSiblingBotFriendships: vi.fn(),
    getFriendUserIds: vi.fn(),
    listDirectPresencePeersForUsers: vi.fn(),
    listActiveFriendshipsForBot: vi.fn(),
    buildCancelledCardBroadcastsForFriendships: vi.fn(),
  },
  communityGroupDm: { listGroupDmChannelIdsForUser: vi.fn() },
  communityDm: {
    createOrGetDM: vi.fn(),
    listDmPeerUserIds: vi.fn(),
    listGroupDmPeerUserIds: vi.fn(),
  },
  communityMember: {
    getCoMemberUserIds: vi.fn(),
    getVisibleBotCoMemberUserIds: vi.fn(),
    listMemberUserIds: vi.fn(),
    listServerIdsForUsers: vi.fn(),
  },
  communityMembersResolver: { resolveChannelContentRecipientUserIds: vi.fn() },
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "bots-owner-profile-auth-secret"
const BOTS_PATH = "/api/community/bots"
const OWNER_ID = "owner-1"
const MACHINE_ID = "mach-1"
const BOT_ID = "bot_aaaaaaaaaaaaaaaaaaaa"

function genKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  const spki = publicKey.export({ format: "der", type: "spki" })
  const rawPub = spki.subarray(spki.length - 32)
  const pubKey = rawPub.toString("base64url")
  const keyId = crypto.createHash("sha256").update(rawPub).digest().subarray(0, 16).toString("base64url")
  return { pubKey, keyId, privateKey }
}

function signControl(
  kp: ReturnType<typeof genKeyPair>,
  payload: unknown,
  opts: { ownerUserId?: string; machineId?: string; scope?: OwnerAuthEnvelope["scope"]; iat?: number } = {},
): OwnerAuthEnvelope {
  const iat = opts.iat ?? Date.now()
  const exp = iat + 120_000
  const nonce = crypto.randomBytes(16).toString("base64url")
  const payloadHash = crypto.createHash("sha256").update(canonicalizeOwnerAuthJson(payload)).digest("hex")
  const fields = {
    v: 1 as const,
    keyId: kp.keyId,
    ownerUserId: opts.ownerUserId ?? OWNER_ID,
    machineId: opts.machineId ?? MACHINE_ID,
    scope: opts.scope ?? ("bot:bind" as const),
    nonce,
    iat,
    exp,
    payloadHash,
  }
  const input = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, fields)
  const sig = crypto.sign(null, Buffer.from(input, "utf8"), kp.privateKey).toString("base64url")
  return { ...fields, alg: "ed25519", pubKey: kp.pubKey, sig }
}

function makeEnvWithSecurity(opts: {
  inventoryStatus?: number
  inventory?: Record<string, unknown>
  revocationList?: Record<string, unknown> | null
}) {
  const wsCalls: Array<{ url: string; body: Record<string, unknown> | null }> = []
  const analyticsEvents: Array<Record<string, unknown>> = []
  const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.includes("/owner-security/inventory")) {
      const status = opts.inventoryStatus ?? 200
      if (status !== 200) return Response.json({ error: "unavailable" }, { status })
      return Response.json({
        inventory: opts.inventory ?? {},
        revocationList: opts.revocationList ?? null,
      })
    }
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null
    wsCalls.push({ url, body })
    return Response.json({ sent: 1 })
  })
  const baseEnv = makeApiEnv(SECRET, { wsFetch })
  const env = {
    ...baseEnv,
    ANALYTICS: {
      writeDataPoint: vi.fn((dp: { blobs?: string[]; doubles?: number[] }) => {
        analyticsEvents.push({ blobs: dp.blobs, doubles: dp.doubles })
      }),
    },
  }
  return { env, wsCalls, analyticsEvents }
}

const req = createRouteRequester(app, SECRET, { token: "tok_owner_auth", makeEnv: () => makeApiEnv(SECRET) })

describe("bot owner-auth fail-closed pre-write verify & durable profile_owner_auth persistence", () => {
  const root = genKeyPair()
  const other = genKeyPair()

  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: OWNER_ID, name: "Gus", discriminator: "1813" }),
    )
    q.user.getUserPublic.mockResolvedValue({ id: OWNER_ID, name: "Gus", discriminator: "1813" })
    q.communityUserProfile.getProfile.mockResolvedValue({ bannerColor: null })
    q.communityDm.listDmPeerUserIds.mockResolvedValue([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValue([])
    q.communityFriendship.getFriendUserIds.mockResolvedValue([])
    q.communityMember.getCoMemberUserIds.mockResolvedValue([])
    q.communityMember.getVisibleBotCoMemberUserIds.mockResolvedValue([])
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: BOT_ID,
      ownerUserId: OWNER_ID,
      name: "OldName",
      discriminator: "1234",
      description: "Pinned bio",
      image: null,
      avatarVersion: 0,
      avatarObjectKey: null,
      machineId: MACHINE_ID,
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      isActive: true,
      allowRemoteMachines: true,
    })
    q.communityBot.getMachineForOwner.mockResolvedValue({
      id: MACHINE_ID,
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
      ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true },
    })
    q.communityBot.updateBot.mockImplementation(async (_db, id, _owner, data) => ({
      botId: id,
      name: data.name ?? "OldName",
      discriminator: "1234",
      description: data.description ?? "Pinned bio",
      image: null,
      avatarVersion: 0,
      previousImage: null,
      previousAvatarObjectKey: null,
    }))
    q.productPlan.getBotCapacitySummary.mockResolvedValue({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 0,
      activeCount: 0,
    })
    q.communityMachine.getBotPresenceStates.mockResolvedValue({ onlineBotUserIds: new Set([BOT_ID]) })
    q.communityFriendship.ensureNewSiblingBotFriendships.mockResolvedValue(undefined)
    q.communityDm.createOrGetDM.mockResolvedValue({ id: "dm_1" })
  })

  it("PATCH /bots/:id rejects unsigned rename with 403 OWNER_SIG_REQUIRED before mutating D1", async () => {
    const { env, analyticsEvents } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })
    const res = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, { body: { name: "NewName" }, env })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: { code: "not_allowed" } })
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()
    expect(analyticsEvents.some((e) => (e.blobs as string[]).includes("owner_auth.bot_profile_write")
      && (e.blobs as string[]).includes("owner_sig_required"))).toBe(true)
  })

  it("PATCH /bots/:id fails closed with 503 OWNER_INVENTORY_UNAVAILABLE when enforced & DO unavailable or root missing", async () => {
    const ownerAuth = signControl(root, { type: "bot:updated", botId: BOT_ID, name: "NewName" })
    const down = makeEnvWithSecurity({ inventoryStatus: 503 })
    const r1 = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "NewName", ownerAuth },
      env: down.env,
    })
    expect(r1.status).toBe(503)
    expect(await r1.json()).toMatchObject({ error: { code: "temporarily_unavailable" } })
    expect(down.analyticsEvents.some((e) => (e.blobs as string[]).includes("owner_inventory_unavailable"))).toBe(true)
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()

    const noRoot = makeEnvWithSecurity({ inventory: { revocationRev: 0, trustedDevices: [] } })
    const r2 = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "NewName", ownerAuth },
      env: noRoot.env,
    })
    expect(r2.status).toBe(503)
    expect(await r2.json()).toMatchObject({ error: { code: "temporarily_unavailable" } })
    expect(noRoot.analyticsEvents.some((e) => (e.blobs as string[]).includes("owner_inventory_unavailable"))).toBe(true)
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()
  })

  it("PATCH /bots/:id rejects invalid/wrong-key ownerAuth with 403 OWNER_SIG_INVALID before mutating D1", async () => {
    const badAuth = signControl(other, { type: "bot:updated", botId: BOT_ID, name: "NewName" })
    const { env, analyticsEvents } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })
    const res = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "NewName", ownerAuth: badAuth },
      env,
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: { code: "not_allowed" } })
    expect(analyticsEvents.some((e) => (e.blobs as string[]).includes("owner_sig_invalid"))).toBe(true)
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()
  })

  it("PATCH /bots/:id verifies name-only rename proof, persists profileOwnerAuth, and omits description on WS frame for N-1 daemons", async () => {
    const ownerAuth = signControl(root, { type: "bot:updated", botId: BOT_ID, name: "NewName" })
    const { env, wsCalls } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })
    const { ctx, flush } = makeExecutionCtx()
    const res = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "NewName", ownerAuth },
      env,
      execCtx: ctx,
    })
    await flush()
    expect(res.status).toBe(200)
    expect(q.communityBot.updateBot).toHaveBeenCalledWith(
      expect.anything(),
      BOT_ID,
      OWNER_ID,
      expect.objectContaining({ name: "NewName", profileOwnerAuth: ownerAuth }),
    )
    const wsFrame = wsCalls.find((c) => c.body?.type === "bot:updated")?.body
    expect(wsFrame).toBeDefined()
    expect(wsFrame?.name).toBe("NewName")
    expect(wsFrame?.ownerAuth).toEqual(ownerAuth)
    expect("description" in (wsFrame ?? {})).toBe(false)
  })

  it("PATCH /bots/:id accepts N-1 legacy rename-only proof with existing description and includes description on WS", async () => {
    const legacyAuth = signControl(root, {
      type: "bot:updated",
      botId: BOT_ID,
      name: "NewName",
      description: "Pinned bio",
    })
    const { env, wsCalls } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })
    const { ctx, flush } = makeExecutionCtx()
    const res = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "NewName", ownerAuth: legacyAuth },
      env,
      execCtx: ctx,
    })
    await flush()
    expect(res.status).toBe(200)
    const wsFrame = wsCalls.find((c) => c.body?.type === "bot:updated")?.body
    expect(wsFrame?.description).toBe("Pinned bio")
  })

  it("PATCH /bots/:id supports signed no-op heal when name is unchanged to repair already-split bots", async () => {
    const healAuth = signControl(root, { type: "bot:updated", botId: BOT_ID, name: "OldName" })
    const { env, wsCalls } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })
    const { ctx, flush } = makeExecutionCtx()
    const res = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", ownerAuth: healAuth },
      env,
      execCtx: ctx,
    })
    await flush()
    expect(res.status).toBe(200)
    expect(q.communityBot.updateBot).toHaveBeenCalledWith(
      expect.anything(),
      BOT_ID,
      OWNER_ID,
      expect.objectContaining({ name: "OldName", profileOwnerAuth: healAuth }),
    )
    expect(wsCalls.some((c) => c.body?.type === "bot:updated" && c.body?.ownerAuth !== undefined)).toBe(true)
  })

  it("PATCH /bots/:id on unpinned machine does not block when DO unavailable or root absent", async () => {
    q.communityBot.getMachineForOwner.mockResolvedValue({
      id: MACHINE_ID,
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
      ownerSecurity: { ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true },
    })
    const ownerAuth = signControl(root, { type: "bot:updated", botId: BOT_ID, name: "NewName" })
    const down = makeEnvWithSecurity({ inventoryStatus: 503 })
    const r1 = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "NewName", ownerAuth },
      env: down.env,
    })
    expect(r1.status).toBe(200)
    expect(q.communityBot.updateBot).toHaveBeenLastCalledWith(
      expect.anything(),
      BOT_ID,
      OWNER_ID,
      expect.not.objectContaining({ profileOwnerAuth: expect.anything() }),
    )

    const noRoot = makeEnvWithSecurity({ inventory: { revocationRev: 0, trustedDevices: [] } })
    const r2 = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "NewName", ownerAuth },
      env: noRoot.env,
    })
    expect(r2.status).toBe(200)
  })

  it("POST /bots enforces fail-closed 403/503 and persists profileOwnerAuth only when memoryMd is absent", async () => {
    const { env, analyticsEvents } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })
    // 1. Unsigned create on enforced machine -> 403 OWNER_SIG_REQUIRED
    const rUnsigned = await req.human("POST", BOTS_PATH, {
      body: { name: "Fresh", machineId: MACHINE_ID, runtime: "claude", model: "claude-sonnet-4-6", greet: false },
      env,
    })
    expect(rUnsigned.status).toBe(403)
    expect(await rUnsigned.json()).toMatchObject({ error: { code: "not_allowed" } })
    expect(analyticsEvents.some((e) => (e.blobs as string[]).includes("owner_sig_required"))).toBe(true)
    expect(q.communityBot.createBot).not.toHaveBeenCalled()

    // 1b. DO unavailable on enforced create -> 503 OWNER_INVENTORY_UNAVAILABLE
    const downCreate = makeEnvWithSecurity({ inventoryStatus: 503 })
    const rDown = await req.human("POST", BOTS_PATH, {
      body: {
        botId: BOT_ID,
        name: "Fresh",
        machineId: MACHINE_ID,
        runtime: "claude",
        model: "claude-sonnet-4-6",
        ownerAuth: signControl(root, { type: "bot:added", botId: BOT_ID, name: "Fresh" }),
        greet: false,
      },
      env: downCreate.env,
    })
    expect(rDown.status).toBe(503)
    expect(await rDown.json()).toMatchObject({ error: { code: "temporarily_unavailable" } })
    expect(q.communityBot.createBot).not.toHaveBeenCalled()

    // 2. Signed create without botId -> 403 OWNER_SIG_INVALID
    const badCreateAuth = signControl(root, { type: "bot:added", botId: BOT_ID, name: "Fresh" })
    const rNoBotId = await req.human("POST", BOTS_PATH, {
      body: {
        name: "Fresh",
        machineId: MACHINE_ID,
        runtime: "claude",
        model: "claude-sonnet-4-6",
        ownerAuth: badCreateAuth,
        greet: false,
      },
      env,
    })
    expect(rNoBotId.status).toBe(403)
    expect(q.communityBot.createBot).not.toHaveBeenCalled()

    // 3. Valid signed create (no memoryMd) -> 201 & persists profileOwnerAuth
    q.communityBot.createBot.mockResolvedValue({
      botId: BOT_ID,
      name: "Fresh",
      discriminator: "1234",
      description: "Bio",
      image: null,
    })
    const okAuth = signControl(root, { type: "bot:added", botId: BOT_ID, name: "Fresh", description: "Bio" })
    const rOk = await req.human("POST", BOTS_PATH, {
      body: {
        botId: BOT_ID,
        name: "Fresh",
        description: "Bio",
        machineId: MACHINE_ID,
        runtime: "claude",
        model: "claude-sonnet-4-6",
        ownerAuth: okAuth,
        greet: false,
      },
      env,
    })
    expect(rOk.status).toBe(201)
    expect(q.communityBot.createBot).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ botId: BOT_ID, profileOwnerAuth: okAuth }),
    )

    // 4. Valid signed create WITH memoryMd -> 201 & persists durable wrapped { envelope, seedMemoryMd } proof
    const memAuth = signControl(root, {
      type: "bot:added",
      botId: BOT_ID,
      name: "Fresh",
      seedMemoryMd: "# Seed",
    })
    const rMem = await req.human("POST", BOTS_PATH, {
      body: {
        botId: BOT_ID,
        name: "Fresh",
        memoryMd: "# Seed",
        machineId: MACHINE_ID,
        runtime: "claude",
        model: "claude-sonnet-4-6",
        ownerAuth: memAuth,
        greet: false,
      },
      env,
    })
    expect(rMem.status).toBe(201)
    expect(q.communityBot.createBot).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        botId: BOT_ID,
        profileOwnerAuth: { envelope: memAuth, seedMemoryMd: "# Seed" },
      }),
    )
  })

  it("PATCH creation-requests and /active verify and persist durable profileOwnerAuth", async () => {
    const { env } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })

    // 1. Creation approval card on enforced machine: missing ownerAuth -> 403, valid -> 200 persists proof
    const pendingRow = {
      id: "req_card_1",
      requesterId: "bot_req",
      ownerId: OWNER_ID,
      channelId: "dm_1",
      messageId: "msg_1",
      status: "pending" as const,
      bots: [{
        itemId: BOT_ID,
        name: "CardBot",
        description: "From card",
        machineId: MACHINE_ID,
        backendId: "claude",
        model: null,
        reasoningEffort: null,
        machineName: "Mac",
        createdBot: null,
      }],
      createdAt: "2027-01-01T00:00:00.000Z",
      resolvedAt: null,
      decisionNonce: null,
    }
    q.communityMachine.listMachinesForUser.mockResolvedValue([{
      id: MACHINE_ID,
      status: "online",
      ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true },
    }])
    q.communityBotCreation.getCreationRequest.mockResolvedValue(pendingRow)
    const rCardUnsigned = await req.human("PATCH", `${BOTS_PATH}/creation-requests/req_card_1`, {
      body: { decision: "approve" },
      env,
    })
    expect(rCardUnsigned.status).toBe(403)
    expect(q.communityBotCreation.decideCreationRequest).not.toHaveBeenCalled()

    const cardAuth = signControl(root, {
      type: "bot:added",
      botId: BOT_ID,
      name: "CardBot",
      description: "From card",
    })
    q.communityBotCreation.decideCreationRequest.mockResolvedValueOnce({
      changed: true,
      row: {
        ...pendingRow,
        status: "approved",
        bots: [{
          ...pendingRow.bots[0]!,
          createdBot: { id: BOT_ID, name: "CardBot", discriminator: "1234", image: null, avatarVersion: 0 },
        }],
      },
    })
    const rCardOk = await req.human("PATCH", `${BOTS_PATH}/creation-requests/req_card_1`, {
      body: { decision: "approve", ownerAuth: cardAuth },
      env,
    })
    expect(rCardOk.status).toBe(200)
    expect(q.communityBotCreation.decideCreationRequest).toHaveBeenCalledWith(
      expect.anything(),
      OWNER_ID,
      "req_card_1",
      "approve",
      { profileOwnerAuthByBotId: { [BOT_ID]: cardAuth } },
    )

    // 2. PATCH /bots/:id/active on enforced machine: missing ownerAuth -> 403, valid -> 200 persists proof
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: BOT_ID,
      ownerUserId: OWNER_ID,
      name: "SleepyBot",
      discriminator: "1234",
      description: "Bio",
      machineId: MACHINE_ID,
      runtime: "claude",
      isActive: false,
    })
    const rActUnsigned = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}/active`, {
      body: { active: true },
      env,
    })
    expect(rActUnsigned.status).toBe(403)
    expect(q.communityBot.setBotActive).not.toHaveBeenCalled()

    const reactAuth = signControl(root, {
      type: "bot:added",
      botId: BOT_ID,
      name: "SleepyBot",
      description: "Bio",
    })
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: {
        id: BOT_ID,
        ownerUserId: OWNER_ID,
        name: "SleepyBot",
        discriminator: "1234",
        description: "Bio",
        machineId: MACHINE_ID,
        isActive: true,
      },
    })
    const rActOk = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}/active`, {
      body: { active: true, ownerAuth: reactAuth },
      env,
    })
    expect(rActOk.status).toBe(200)
    expect(q.communityBot.setBotActive).toHaveBeenCalledWith(
      expect.anything(),
      BOT_ID,
      OWNER_ID,
      true,
      { profileOwnerAuth: reactAuth },
    )
  })

  it("GET /bots exposes explicit needsProfileOwnerAuthBackfill boolean for humans and omits it for bot actors", async () => {
    const baseBot = {
      id: BOT_ID,
      name: "OldName",
      discriminator: "1234",
      description: "Pinned bio",
      image: null,
      avatarVersion: 1,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      isActive: true,
      allowRemoteMachines: true,
      presence: "online" as const,
      statusEmoji: null,
      statusText: null,
      tokenUsageTimeZone: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastRefreshContextAt: null,
    }
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { ...baseBot, id: "bot_needs", needsProfileOwnerAuthBackfill: true },
      { ...baseBot, id: "bot_done" },
    ])
    q.productPlan.resolveBotsMaxForUser.mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      value: 3,
    })

    const humanRes = await req.human("GET", BOTS_PATH)
    expect(humanRes.status).toBe(200)
    const humanBody = (await humanRes.json()) as {
      bots: Array<{ id: string; needsProfileOwnerAuthBackfill?: boolean }>
    }
    expect(humanBody.bots.find((b) => b.id === "bot_needs")?.needsProfileOwnerAuthBackfill).toBe(true)
    expect(humanBody.bots.find((b) => b.id === "bot_done")?.needsProfileOwnerAuthBackfill).toBe(false)

    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ agentId: "bot_needs", userId: OWNER_ID, machineId: MACHINE_ID }),
    )
    q.user.getUserInternal.mockResolvedValue({
      id: "bot_needs",
      isBot: true,
      ownerUserId: OWNER_ID,
      deletedAt: null,
    })
    q.communityBot.getBotBinding.mockResolvedValue({
      botUserId: "bot_needs",
      machineId: MACHINE_ID,
      isActive: true,
    })
    const botRes = await req.bot("GET", BOTS_PATH, { bearer: "crk_test_runner" })
    expect(botRes.status).toBe(200)
    const botBody = (await botRes.json()) as { bots: Array<Record<string, unknown>> }
    expect("needsProfileOwnerAuthBackfill" in (botBody.bots[0] ?? {})).toBe(false)
  })

  it("PATCH /bots/:id profileOwnerAuthBackfill persists atomically with 2A guardrail and never mutates name/bio", async () => {
    const { env, wsCalls, analyticsEvents } = makeEnvWithSecurity({
      inventory: { rootKeyId: root.keyId, rootPubKey: root.pubKey, revocationRev: 0, trustedDevices: [] },
    })

    // 1. Fresh heal with hydrated name + description -> persists proof, skips updateBot, pushes WS w/ description
    q.communityBot.persistBotProfileOwnerAuthIfMissing.mockResolvedValueOnce(true)
    const fullAuth = signControl(root, {
      type: "bot:updated",
      botId: BOT_ID,
      name: "OldName",
      description: "Pinned bio",
    })
    const rFresh = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", description: "Pinned bio", profileOwnerAuthBackfill: true, ownerAuth: fullAuth },
      env,
    })
    expect(rFresh.status).toBe(200)
    expect(await rFresh.json()).toMatchObject({ applied: true, deliveryError: false, application: "unchanged" })
    expect(q.communityBot.persistBotProfileOwnerAuthIfMissing).toHaveBeenCalledWith(
      expect.anything(),
      BOT_ID,
      OWNER_ID,
      fullAuth,
    )
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()
    expect(wsCalls.at(-1)?.body).toMatchObject({
      type: "bot:updated",
      botId: BOT_ID,
      name: "OldName",
      description: "Pinned bio",
      ownerAuth: fullAuth,
    })
    expect(analyticsEvents.some((e) => (e.blobs as string[]).includes("bot_patch_backfill"))).toBe(true)

    // 2. Name-only heal (oversized bio fallback) -> omits description on WS frame
    wsCalls.length = 0
    q.communityBot.persistBotProfileOwnerAuthIfMissing.mockResolvedValueOnce(true)
    const nameOnlyAuth = signControl(root, { type: "bot:updated", botId: BOT_ID, name: "OldName" })
    const rNameOnly = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", profileOwnerAuthBackfill: true, ownerAuth: nameOnlyAuth },
      env,
    })
    expect(rNameOnly.status).toBe(200)
    expect(await rNameOnly.json()).toMatchObject({ applied: true })
    expect("description" in (wsCalls.at(-1)?.body ?? {})).toBe(false)

    // 3. Already backfilled -> 200 idempotent no-op, 0 DB write, 0 WS push
    wsCalls.length = 0
    q.communityBot.persistBotProfileOwnerAuthIfMissing.mockClear()
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({
      id: BOT_ID,
      ownerUserId: OWNER_ID,
      name: "OldName",
      discriminator: "1234",
      description: "Pinned bio",
      image: null,
      avatarVersion: 1,
      avatarObjectKey: null,
      machineId: MACHINE_ID,
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      isActive: true,
      allowRemoteMachines: true,
      hasProfileOwnerAuth: true,
    })
    const rAlready = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", description: "Pinned bio", profileOwnerAuthBackfill: true, ownerAuth: fullAuth },
      env,
    })
    expect(rAlready.status).toBe(200)
    expect(await rAlready.json()).toMatchObject({ applied: false })
    expect(q.communityBot.persistBotProfileOwnerAuthIfMissing).not.toHaveBeenCalled()
    expect(wsCalls).toHaveLength(0)

    // 4. Concurrent rename / bio mismatch -> 200 idempotent no-op, never reverts name/bio
    const staleNameAuth = signControl(root, { type: "bot:updated", botId: BOT_ID, name: "StaleName" })
    const rRenameRace = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "StaleName", profileOwnerAuthBackfill: true, ownerAuth: staleNameAuth },
      env,
    })
    expect(rRenameRace.status).toBe(200)
    expect(await rRenameRace.json()).toMatchObject({ applied: false })
    expect(q.communityBot.persistBotProfileOwnerAuthIfMissing).not.toHaveBeenCalled()
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()
    expect(wsCalls).toHaveLength(0)

    const staleBioAuth = signControl(root, {
      type: "bot:updated",
      botId: BOT_ID,
      name: "OldName",
      description: "Stale bio",
    })
    const rBioRace = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", description: "Stale bio", profileOwnerAuthBackfill: true, ownerAuth: staleBioAuth },
      env,
    })
    expect(rBioRace.status).toBe(200)
    expect(await rBioRace.json()).toMatchObject({ applied: false })
    expect(q.communityBot.persistBotProfileOwnerAuthIfMissing).not.toHaveBeenCalled()

    // 5. Multi-tab race (persist returns false) -> 200 idempotent no-op, 0 WS push
    q.communityBot.persistBotProfileOwnerAuthIfMissing.mockResolvedValueOnce(false)
    const rTabRace = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", description: "Pinned bio", profileOwnerAuthBackfill: true, ownerAuth: fullAuth },
      env,
    })
    expect(rTabRace.status).toBe(200)
    expect(await rTabRace.json()).toMatchObject({ applied: false })
    expect(wsCalls).toHaveLength(0)

    // 6. Inactive bot -> persists proof, 0 WS push
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({
      id: BOT_ID,
      ownerUserId: OWNER_ID,
      name: "OldName",
      discriminator: "1234",
      description: "Pinned bio",
      image: null,
      avatarVersion: 1,
      avatarObjectKey: null,
      machineId: MACHINE_ID,
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      isActive: false,
      allowRemoteMachines: true,
    })
    q.communityBot.persistBotProfileOwnerAuthIfMissing.mockResolvedValueOnce(true)
    const rInactive = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", description: "Pinned bio", profileOwnerAuthBackfill: true, ownerAuth: fullAuth },
      env,
    })
    expect(rInactive.status).toBe(200)
    expect(await rInactive.json()).toMatchObject({ applied: true })
    expect(wsCalls).toHaveLength(0)

    // 7. Invalid / missing ownerAuth on enforced machine -> 403, 0 DB write
    const badAuth = signControl(other, { type: "bot:updated", botId: BOT_ID, name: "OldName" })
    const rInvalid = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", profileOwnerAuthBackfill: true, ownerAuth: badAuth },
      env,
    })
    expect(rInvalid.status).toBe(403)
    const rUnsigned = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", profileOwnerAuthBackfill: true },
      env,
    })
    expect(rUnsigned.status).toBe(403)

    // 8. Unpinned machine without ownerAuth or missing name/machineId -> 200 no-op
    q.communityBot.getMachineForOwner.mockResolvedValueOnce({
      id: MACHINE_ID,
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy" }],
      ownerSecurity: { ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true },
    })
    const rUnpinned = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { name: "OldName", profileOwnerAuthBackfill: true },
      env,
    })
    expect(rUnpinned.status).toBe(200)
    expect(await rUnpinned.json()).toMatchObject({ applied: false })

    const rNoName = await req.human("PATCH", `${BOTS_PATH}/${BOT_ID}`, {
      body: { description: "Pinned bio", profileOwnerAuthBackfill: true },
      env,
    })
    expect(rNoName.status).toBe(200)
    expect(await rNoName.json()).toMatchObject({ applied: false })
  })
})

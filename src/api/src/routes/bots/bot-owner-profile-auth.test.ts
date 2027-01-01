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
    updateBotRuntimeConfig: vi.fn(),
    updateBotAllowRemoteMachines: vi.fn(),
    softDeleteBot: vi.fn(),
    listBotServerMemberships: vi.fn(),
    listBotChannelFollowTargets: vi.fn(),
    listBotScheduleEventIds: vi.fn(),
    setBotActive: vi.fn(),
    getBotWakeContext: vi.fn(),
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

    // 4. Valid signed create WITH memoryMd -> 201 & does NOT persist un-reconstructible profileOwnerAuth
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
      expect.not.objectContaining({ profileOwnerAuth: expect.anything() }),
    )
  })
})

import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockResolveMessageTarget = vi.fn()
const mockResolveTargetForMember = vi.fn()
const mockRequireMessageSurfaceAccess = vi.fn()
const mockRequireChannelAccess = vi.fn()

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityMachine: {
    findActiveCredentialByBearer: vi.fn(),
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    listMachinesForUser: vi.fn(),
    mintAgentRunnerKey: vi.fn(),
  },
  communityBot: {
    listBotsForMachine: vi.fn(),
    listAllowedRemoteBotIdsForMachine: vi.fn(),
    getBotBinding: vi.fn(),
  },
  communityBatchReads: {
    getEnrollableBotForMachine: vi.fn(),
  },
  communitySchedule: {
    getEarliestNextRunMs: vi.fn(),
  },
  communityChannel: {
    resolveChannelAccessContext: vi.fn(),
  },
  communityAgentInbox: {
    listMessagesBySeq: vi.fn(),
    toAgentMessages: vi.fn(),
  },
  communityMessage: {
    getMessageByChannelAndSeq: vi.fn(),
  },
  communityMessageTag: {
    listDistinctTagsForChannel: vi.fn(),
  },
}))

vi.mock("../services/db", () => makeMockDbServices({ select: vi.fn() }))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q, { preserveD1Retry: true }))
vi.mock("../services/resolve-ref", async () => {
  const actual = await vi.importActual<typeof import("../services/resolve-ref")>("../services/resolve-ref")
  return {
    ...actual,
    resolveMessageTarget: (...args: unknown[]) => mockResolveMessageTarget(...args),
    resolveTargetForMember: (...args: unknown[]) => mockResolveTargetForMember(...args),
  }
})
vi.mock("../services/permissions", async () => {
  const actual = await vi.importActual<typeof import("../services/permissions")>("../services/permissions")
  return {
    ...actual,
    requireChannelAccess: (...args: unknown[]) => mockRequireChannelAccess(...args),
    requireMessageSurfaceAccess: (...args: unknown[]) => mockRequireMessageSurfaceAccess(...args),
  }
})

import { app } from "../app"

const SECRET = "d1-retry-parity-secret"
const req = createRouteRequester(app, SECRET, {
  token: "tok_d1_parity",
  makeEnv: () => makeApiEnv(SECRET),
})

const daemonAuthHeader = { Authorization: "Bearer cmk_live" }

describe("API route withD1Retry parity", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    q.communityMachine.findActiveCredentialByBearer.mockResolvedValue({
      machineId: "m_1",
      userId: "u_owner",
      sessionEpoch: 1,
    })
    q.user.getUserInternal.mockResolvedValue({
      id: "bot_1",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
    })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityBatchReads.getEnrollableBotForMachine.mockResolvedValue({
      id: "bot_1",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
      binding: { machineId: "m_1", isActive: true },
    })
    mockResolveMessageTarget.mockResolvedValue({ ok: true, value: { target: { channelId: "ch_1" } } })
    mockRequireMessageSurfaceAccess.mockResolvedValue({ ok: true })
    mockRequireChannelAccess.mockResolvedValue({ ok: true, value: { channel: { id: "ch_1" } } })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValue({
      channel: { id: "ch_1", serverId: "srv_1", name: "general", type: "text", archived: 0 },
      anchor: { id: "ch_1", serverId: "srv_1", name: "general", type: "text", archived: 0 },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: true,
      permission: "write",
    })
  })

  it(
    "retries transient SQLITE_BUSY on channel message CLI reads and fails fast on constraint or overload",
    async () => {
    q.communityAgentInbox.listMessagesBySeq
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce({ items: [{ id: "m1" }], hasMore: false, latestSeq: 7 })
    q.communityAgentInbox.toAgentMessages
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce([{ seq: "#7", text: "hi" }])

    const okRes = await req.bot("GET", "/api/community/channels/ch_1/messages?limit=10")
    expect(okRes.status).toBe(200)
    expect(q.communityAgentInbox.listMessagesBySeq).toHaveBeenCalledTimes(2)
    expect(q.communityAgentInbox.toAgentMessages).toHaveBeenCalledTimes(2)
    await expect(okRes.json()).resolves.toMatchObject({ latestSeq: 7, hasMore: false })

    q.communityAgentInbox.listMessagesBySeq.mockReset()
    q.communityAgentInbox.listMessagesBySeq.mockRejectedValueOnce(makeD1Error("sqlite_constraint"))
    const constraintRes = await req.bot("GET", "/api/community/channels/ch_1/messages?limit=10")
    expect(constraintRes.status).toBe(500)
    expect(q.communityAgentInbox.listMessagesBySeq).toHaveBeenCalledTimes(1)

    q.communityAgentInbox.listMessagesBySeq.mockReset()
    q.communityAgentInbox.listMessagesBySeq.mockRejectedValueOnce(makeD1Error("d1_overloaded"))
    const overloadRes = await req.bot("GET", "/api/community/channels/ch_1/messages?limit=10")
    expect(overloadRes.status).toBe(503)
    expect(overloadRes.headers.get("Retry-After")).toBe("2")
    expect(q.communityAgentInbox.listMessagesBySeq).toHaveBeenCalledTimes(1)
  })

  it("retries transient SQLITE_BUSY on seq lookup and channel tags while failing fast on overload", async () => {
    q.communityMessage.getMessageByChannelAndSeq
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce({ id: "msg_7" })
    const seqOk = await req.bot("GET", "/api/community/channels/ch_1/messages/seq/7")
    expect(seqOk.status).toBe(200)
    await expect(seqOk.json()).resolves.toEqual({ id: "msg_7" })
    expect(q.communityMessage.getMessageByChannelAndSeq).toHaveBeenCalledTimes(2)

    q.communityMessage.getMessageByChannelAndSeq.mockReset()
    q.communityMessage.getMessageByChannelAndSeq.mockRejectedValueOnce(makeD1Error("sqlite_constraint"))
    const seqConstraint = await req.bot("GET", "/api/community/channels/ch_1/messages/seq/7")
    expect(seqConstraint.status).toBe(500)
    expect(q.communityMessage.getMessageByChannelAndSeq).toHaveBeenCalledTimes(1)

    q.communityMessage.getMessageByChannelAndSeq.mockReset()
    q.communityMessage.getMessageByChannelAndSeq.mockRejectedValueOnce(makeD1Error("d1_overloaded"))
    const seqOverload = await req.bot("GET", "/api/community/channels/ch_1/messages/seq/7")
    expect(seqOverload.status).toBe(503)
    expect(seqOverload.headers.get("Retry-After")).toBe("2")
    expect(q.communityMessage.getMessageByChannelAndSeq).toHaveBeenCalledTimes(1)

    q.communityMessageTag.listDistinctTagsForChannel
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce(["bug"])
    const tagsOk = await req.human("GET", "/api/community/channels/ch_1/messages/tags")
    expect(tagsOk.status).toBe(200)
    await expect(tagsOk.json()).resolves.toEqual({ tags: ["bug"] })
    expect(q.communityMessageTag.listDistinctTagsForChannel).toHaveBeenCalledTimes(2)

    q.communityMessageTag.listDistinctTagsForChannel.mockReset()
    q.communityMessageTag.listDistinctTagsForChannel.mockRejectedValueOnce(makeD1Error("d1_overloaded"))
    const tagsOverload = await req.human("GET", "/api/community/channels/ch_1/messages/tags")
    expect(tagsOverload.status).toBe(503)
    expect(q.communityMessageTag.listDistinctTagsForChannel).toHaveBeenCalledTimes(1)
  })

  it("retries transient SQLITE_BUSY across GET /daemon/bots and POST /daemon/enroll-agent", async () => {
    q.communityBot.listBotsForMachine
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce([{ id: "bot_1" }])
    q.communityBot.listAllowedRemoteBotIdsForMachine
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce(["bot_remote"])
    q.communityMachine.listMachinesForUser
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce([{ id: "m_1" }, { id: "m_peer" }])
    q.communitySchedule.getEarliestNextRunMs
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce(123_456)

    const botsOk = await req.raw("GET", "/api/community/daemon/bots", { headers: daemonAuthHeader })
    expect(botsOk.status).toBe(200)
    await expect(botsOk.json()).resolves.toMatchObject({
      bots: [{ id: "bot_1" }],
      allowedRemoteBotIds: ["bot_remote"],
      allowedPeerMachineIds: ["m_peer"],
      hasActiveSchedules: true,
    })
    expect(q.communityBot.listBotsForMachine).toHaveBeenCalledTimes(2)
    expect(q.communityBot.listAllowedRemoteBotIdsForMachine).toHaveBeenCalledTimes(2)
    expect(q.communityMachine.listMachinesForUser).toHaveBeenCalledTimes(2)
    expect(q.communitySchedule.getEarliestNextRunMs).toHaveBeenCalledTimes(2)

    q.communityBot.listBotsForMachine.mockReset()
    q.communityBot.listBotsForMachine.mockRejectedValueOnce(makeD1Error("sqlite_constraint"))
    q.communityBot.listAllowedRemoteBotIdsForMachine.mockResolvedValueOnce([])
    q.communityMachine.listMachinesForUser.mockResolvedValueOnce([])
    q.communitySchedule.getEarliestNextRunMs.mockResolvedValueOnce(null)
    const botsConstraint = await req.raw("GET", "/api/community/daemon/bots", { headers: daemonAuthHeader })
    expect(botsConstraint.status).toBe(500)
    expect(q.communityBot.listBotsForMachine).toHaveBeenCalledTimes(1)

    q.communityBot.listBotsForMachine.mockReset()
    q.communityBot.listBotsForMachine.mockRejectedValueOnce(makeD1Error("d1_overloaded"))
    q.communityBot.listAllowedRemoteBotIdsForMachine.mockResolvedValueOnce([])
    q.communityMachine.listMachinesForUser.mockResolvedValueOnce([])
    q.communitySchedule.getEarliestNextRunMs.mockResolvedValueOnce(null)
    const botsOverload = await req.raw("GET", "/api/community/daemon/bots", { headers: daemonAuthHeader })
    expect(botsOverload.status).toBe(503)
    expect(botsOverload.headers.get("Retry-After")).toBe("2")
    expect(q.communityBot.listBotsForMachine).toHaveBeenCalledTimes(1)

    q.communityMachine.mintAgentRunnerKey
      .mockRejectedValueOnce(makeD1Error("sqlite_busy"))
      .mockResolvedValueOnce({ runnerKey: "crk_retry_ok" })
    const enrollOk = await req.raw("POST", "/api/community/daemon/enroll-agent", {
      headers: daemonAuthHeader,
      body: { agentId: "bot_1" },
    })
    expect(enrollOk.status).toBe(200)
    await expect(enrollOk.json()).resolves.toEqual({ runnerKey: "crk_retry_ok", expiresAt: null })
    expect(q.communityMachine.mintAgentRunnerKey).toHaveBeenCalledTimes(2)

    q.communityMachine.mintAgentRunnerKey.mockReset()
    q.communityMachine.mintAgentRunnerKey.mockRejectedValueOnce(makeD1Error("sqlite_constraint"))
    const enrollConstraint = await req.raw("POST", "/api/community/daemon/enroll-agent", {
      headers: daemonAuthHeader,
      body: { agentId: "bot_1" },
    })
    expect(enrollConstraint.status).toBe(500)
    expect(q.communityMachine.mintAgentRunnerKey).toHaveBeenCalledTimes(1)

    q.communityMachine.mintAgentRunnerKey.mockReset()
    q.communityMachine.mintAgentRunnerKey.mockRejectedValueOnce(makeD1Error("d1_overloaded"))
    const enrollOverload = await req.raw("POST", "/api/community/daemon/enroll-agent", {
      headers: daemonAuthHeader,
      body: { agentId: "bot_1" },
    })
    expect(enrollOverload.status).toBe(503)
    expect(enrollOverload.headers.get("Retry-After")).toBe("2")
    expect(q.communityMachine.mintAgentRunnerKey).toHaveBeenCalledTimes(1)
  })
})

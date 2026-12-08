import { beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, CommunityMessagePostedSchema, type AgentWakeCommand } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  resolveMessageTarget: vi.fn(),
  getCommunityMessageReplay: vi.fn(),
  createCommunityMessage: vi.fn(),
  mapPostedMessageForApi: vi.fn(),
  readCommunityMessageProfiles: vi.fn(),
  buildLocalMachineWakeCommands: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  getBotBinding: vi.fn(),
  toAgentMessage: vi.fn(),
  getLatestSeqForScope: vi.fn(),
  getReadState: vi.fn(),
  hasDeliverableUnreadForAgentScope: vi.fn(),
}))

vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
  return {
    ...actual,
    withD1Retry: async <T>(fn: () => Promise<T>) => fn(),
    queries: {
      ...actual.queries,
      communityMachine: {
        ...actual.queries.communityMachine,
        getMachineByIdForUser: mocks.getMachineByIdForUser,
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: mocks.getBotBinding,
      },
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        toAgentMessage: mocks.toAgentMessage,
        getLatestSeqForScope: mocks.getLatestSeqForScope,
        hasDeliverableUnreadForAgentScope: mocks.hasDeliverableUnreadForAgentScope,
      },
      communityReadState: {
        ...actual.queries.communityReadState,
        getReadState: mocks.getReadState,
      },
    },
  }
})

vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }))
vi.mock("../messages/message-door", () => ({ resolveMessageTarget: mocks.resolveMessageTarget }))
vi.mock("./message-handler.server", () => ({
  createCommunityMessage: mocks.createCommunityMessage,
  getCommunityMessageReplay: mocks.getCommunityMessageReplay,
}))
vi.mock("./message-payload.server", () => ({
  mapPostedMessageForApi: mocks.mapPostedMessageForApi,
  readCommunityMessageProfiles: mocks.readCommunityMessageProfiles,
}))
vi.mock("./message-dispatcher.server", () => ({
  buildLocalMachineWakeCommands: mocks.buildLocalMachineWakeCommands,
}))

import { handleBotSend, handleHumanSend } from "./message-send.server"

const sampleWake: AgentWakeCommand = {
  type: "agent:wake",
  agentId: "bot_same_machine",
  launchId: "launch_local_1",
  config: { runtime: "codex" },
  unreadNotice: {
    kind: "unread_notice",
    channel: "/srv#1000/general",
    latestSeq: 9,
    channelId: "ch_1",
  },
}

const sampleMessageResource = {
  id: "msg_1",
  channelId: "ch_1",
  seq: 9,
  authorId: "u_human",
  authorName: "Alice",
  authorAvatar: null,
  authorAvatarVersion: 0,
  createdAt: "2026-12-03T00:00:00.000Z",
  type: "chat" as const,
  content: "hello bot",
  replyToId: null,
  clientNonce: "nonce_1",
  attachments: [],
}

describe("handleHumanSend & handleBotSend localWakes ownership gate", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
    mocks.resolveMessageTarget.mockResolvedValue({
      ok: true,
      value: { target: { kind: "channel", channelId: "ch_1", serverId: "srv_1" } },
    })
    mocks.getCommunityMessageReplay.mockResolvedValue(null)
    mocks.createCommunityMessage.mockResolvedValue({
      ok: true,
      row: { id: "msg_1", channelId: "ch_1", seq: 9, authorId: "u_human", content: "hello bot" },
      attachments: [],
      deduped: false,
    })
    mocks.mapPostedMessageForApi.mockResolvedValue({
      message: sampleMessageResource,
      relatedMessages: [],
    })
    mocks.readCommunityMessageProfiles.mockResolvedValue([
      { id: "u_human", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 },
    ])
    mocks.buildLocalMachineWakeCommands.mockResolvedValue([sampleWake])
    mocks.toAgentMessage.mockResolvedValue({
      seq: "#9",
      channel: "/srv#1000/general",
      sender: "@BotA#0001",
      content: { text: "hello bot" },
      time: "2026-12-03T00:00:00.000Z",
    })
    mocks.getLatestSeqForScope.mockResolvedValue(8)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 8 })
    mocks.hasDeliverableUnreadForAgentScope.mockResolvedValue(false)
  })

  it("human arm (W1): omits localWakes and performs zero ownership lookup when header is absent", async () => {
    const res = await handleHumanSend(
      {} as never,
      "u_human",
      {} as never,
      { id: "ch_1" },
      { content: "hello bot", nonce: "nonce_1" },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(res.status).toBe(201)
    const body = CommunityMessagePostedSchema.parse(await res.json())
    expect(body.localWakes).toBeUndefined()
    expect(mocks.getMachineByIdForUser).not.toHaveBeenCalled()
    expect(mocks.buildLocalMachineWakeCommands).not.toHaveBeenCalled()
  })

  it("human arm: silently ignores unowned X-Alook-Local-Machine-Id without leaking existence", async () => {
    mocks.getMachineByIdForUser.mockResolvedValue(null)
    const res = await handleHumanSend(
      {} as never,
      "u_human",
      {} as never,
      { id: "ch_1" },
      { content: "hello bot", nonce: "nonce_1" },
      BUSINESS_SCHEMA_VERSION,
      { localMachineId: "cm_someone_elses_machine" },
    )
    expect(res.status).toBe(201)
    const body = CommunityMessagePostedSchema.parse(await res.json())
    expect(body.localWakes).toBeUndefined()
    expect(mocks.getMachineByIdForUser).toHaveBeenCalledWith(expect.anything(), "u_human", "cm_someone_elses_machine")
    expect(mocks.buildLocalMachineWakeCommands).not.toHaveBeenCalled()
  })

  it("human arm: returns localWakes for owned machine while keeping cloud broadcast unconditionally active", async () => {
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "cm_owned_1", userId: "u_human" })
    const res = await handleHumanSend(
      {} as never,
      "u_human",
      {} as never,
      { id: "ch_1" },
      { content: "hello bot", nonce: "nonce_1" },
      BUSINESS_SCHEMA_VERSION,
      { localMachineId: "cm_owned_1" },
    )
    expect(res.status).toBe(201)
    const body = CommunityMessagePostedSchema.parse(await res.json())
    expect(body.localWakes).toEqual([sampleWake])
    // Cloud WS fallback inside createCommunityMessage is NOT deferred/suppressed.
    expect(mocks.createCommunityMessage).toHaveBeenCalledWith(
      expect.not.objectContaining({ deferBroadcast: true }),
    )
    expect(mocks.buildLocalMachineWakeCommands).toHaveBeenCalledWith(expect.anything(), "msg_1", "cm_owned_1")
  })

  it("bot arm: verifies calling bot machineId before emitting localWakes and skips when absent or mismatched", async () => {
    // 1. Header absent -> zero binding lookup
    const noHeader = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      { channel: "/srv#1000/general", content: { text: "ping" } },
      { requireAlignment: false },
    )
    expect(noHeader.status).toBe(200)
    expect(await noHeader.json()).not.toHaveProperty("localWakes")
    expect(mocks.getBotBinding).not.toHaveBeenCalled()

    // 2. Mismatched machineId -> silently ignored
    mocks.getBotBinding.mockResolvedValue({ machineId: "cm_actual_machine", isActive: true })
    const mismatch = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      { channel: "/srv#1000/general", content: { text: "ping" } },
      { requireAlignment: false, localMachineId: "cm_other_machine" },
    )
    expect(mismatch.status).toBe(200)
    expect(await mismatch.json()).not.toHaveProperty("localWakes")
    expect(mocks.buildLocalMachineWakeCommands).not.toHaveBeenCalled()

    // 3. Matching active machineId -> returns localWakes while keeping cloud broadcast active
    const matched = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      { channel: "/srv#1000/general", content: { text: "ping" } },
      { requireAlignment: false, localMachineId: "cm_actual_machine" },
    )
    expect(matched.status).toBe(200)
    expect(await matched.json()).toMatchObject({
      state: "sent",
      localWakes: [sampleWake],
    })
    expect(mocks.buildLocalMachineWakeCommands).toHaveBeenCalledWith(expect.anything(), "msg_1", "cm_actual_machine")
  })
})

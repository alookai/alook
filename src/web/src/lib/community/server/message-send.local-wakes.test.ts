import { beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, CommunityMessagePostedSchema, type AgentWakeCommand } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  resolveMessageTarget: vi.fn(),
  getCommunityMessageReplay: vi.fn(),
  createCommunityMessage: vi.fn(),
  createMessageWithThread: vi.fn(),
  mapPostedMessageForApi: vi.fn(),
  readCommunityMessageProfiles: vi.fn(),
  buildLocalMachineWakeCommands: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  getBotBinding: vi.fn(),
  toAgentMessage: vi.fn(),
  getLatestSeqForScope: vi.fn(),
  getReadState: vi.fn(),
  hasDeliverableUnreadForAgentScope: vi.fn(),
  applyBotAckCursors: vi.fn(),
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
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
vi.mock("./create-channels.server", () => ({
  createMessageWithThread: mocks.createMessageWithThread,
}))
vi.mock("./message-payload.server", () => ({
  mapPostedMessageForApi: mocks.mapPostedMessageForApi,
  readCommunityMessageProfiles: mocks.readCommunityMessageProfiles,
}))
vi.mock("./message-dispatcher.server", () => ({
  buildLocalMachineWakeCommands: mocks.buildLocalMachineWakeCommands,
}))
vi.mock("./bot-inbox-ack.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bot-inbox-ack.server")>()
  return {
    ...actual,
    applyBotAckCursors: (...a: unknown[]) => mocks.applyBotAckCursors(...a),
  }
})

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
    mocks.applyBotAckCursors.mockImplementation(async (_db: unknown, _botUserId: unknown, cursors: Array<{ channel: string; seq: number }>) => ({
      ok: true,
      applied: cursors.map(({ channel, seq }) => ({ channel, seq })),
      failed: [],
    }))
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

  it("bot arm: uses Math.max(lastReadSeq, seenUpToSeq, targetAckCursor.seq) for alignment and piggybacks sibling channel acks on send", async () => {
    mocks.getLatestSeqForScope.mockResolvedValue(10)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 8 })
    mocks.hasDeliverableUnreadForAgentScope.mockResolvedValue(false)
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "msg_1", channelId: "ch_1", seq: 11, authorId: "bot_sender", content: "aligned via beacon" },
      attachments: [],
      deduped: false,
    })

    const sent = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/SRV#1000/general",
        content: { text: "aligned via beacon" },
        seenUpToSeq: 5,
        ackCursors: [
          { channel: "/srv#1000/general", channelId: "ch_1", seq: 10 },
          { channel: "/srv#1000/other", channelId: "ch_2", seq: 4 },
        ],
      },
      { requireAlignment: true },
    )
    expect(sent.status).toBe(200)
    await expect(sent.json()).resolves.toMatchObject({
      state: "sent",
      ackApplied: [
        { channel: "/srv#1000/general", seq: 10 },
        { channel: "/srv#1000/other", seq: 4 },
      ],
    })
    expect(mocks.hasDeliverableUnreadForAgentScope).not.toHaveBeenCalled()
    expect(mocks.applyBotAckCursors).toHaveBeenCalledOnce()
    expect(mocks.applyBotAckCursors).toHaveBeenCalledWith(
      expect.anything(),
      "bot_sender",
      [{ channel: "/srv#1000/other", channelId: "ch_2", seq: 4 }],
      { isolateTransientErrors: true },
    )
  })

  it("bot arm: blocks when newer messages arrived beyond ackCursors without acking sibling channels", async () => {
    mocks.getLatestSeqForScope.mockResolvedValue(11)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 8 })
    mocks.hasDeliverableUnreadForAgentScope.mockResolvedValue(true)

    const blocked = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "stale beacon" },
        ackCursors: [
          { channel: "/srv#1000/general", channelId: "ch_1", seq: 10 },
          { channel: "/srv#1000/other", channelId: "ch_2", seq: 4 },
        ],
      },
      { requireAlignment: true },
    )
    expect(blocked.status).toBe(200)
    await expect(blocked.json()).resolves.toEqual({
      state: "blocked",
      reason: "unaligned",
      unreadCount: 1,
      latestSeq: 11,
    })
    expect(mocks.hasDeliverableUnreadForAgentScope).toHaveBeenCalledWith(expect.anything(), "bot_sender", "ch_1", 10)
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()
    expect(mocks.applyBotAckCursors).not.toHaveBeenCalled()
  })

  it("bot arm: never regresses alignment when seenUpToSeq is lower than readState.lastReadSeq", async () => {
    mocks.getLatestSeqForScope.mockResolvedValue(8)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 8 })

    const res = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "ok" },
        seenUpToSeq: 3,
      },
      { requireAlignment: true },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ state: "sent" })
    expect(mocks.hasDeliverableUnreadForAgentScope).not.toHaveBeenCalled()
  })

  it("bot arm: validates out-of-range targetAckSeq (> committedSeq) via applyBotAckCursors instead of fabricating ackApplied", async () => {
    mocks.getLatestSeqForScope.mockResolvedValue(5)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 5 })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "msg_6", channelId: "ch_1", seq: 6, authorId: "bot_sender", content: "hi" },
      attachments: [],
      deduped: false,
    })
    mocks.applyBotAckCursors.mockResolvedValueOnce({
      ok: false,
      applied: [],
      failed: [{ channel: "/srv#1000/general", seq: 999, code: "no_such_seq", error: "no message with seq #999" }],
    })

    const res = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "hi" },
        ackCursors: [{ channel: "/srv#1000/general", channelId: "ch_1", seq: 999 }],
      },
      { requireAlignment: true },
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      state: "sent",
      ackApplied: [],
      ackFailed: [{ channel: "/srv#1000/general", seq: 999, code: "no_such_seq" }],
    })
    expect(mocks.applyBotAckCursors).toHaveBeenCalledWith(
      expect.anything(),
      "bot_sender",
      [{ channel: "/srv#1000/general", channelId: "ch_1", seq: 999 }],
      { isolateTransientErrors: true },
    )
  })

  it("bot arm: does not fabricate ackApplied for off-by-one targetAckSeq === committedSeq (latestSeq + 1)", async () => {
    mocks.getLatestSeqForScope.mockResolvedValue(5)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 5 })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "msg_6", channelId: "ch_1", seq: 6, authorId: "bot_sender", content: "hi" },
      attachments: [],
      deduped: false,
    })
    mocks.applyBotAckCursors.mockResolvedValueOnce({
      ok: true,
      applied: [{ channel: "/srv#1000/general", seq: 6 }],
      failed: [],
    })

    const res = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "hi" },
        ackCursors: [{ channel: "/srv#1000/general", channelId: "ch_1", seq: 6 }],
      },
      { requireAlignment: true },
    )
    expect(res.status).toBe(200)
    expect(mocks.applyBotAckCursors).toHaveBeenCalledWith(
      expect.anything(),
      "bot_sender",
      [{ channel: "/srv#1000/general", channelId: "ch_1", seq: 6 }],
      { isolateTransientErrors: true },
    )
  })

  it("bot arm: preserves both old and renamed target-channel refs in ackApplied after a mid-turn channel rename", async () => {
    mocks.getLatestSeqForScope.mockResolvedValue(10)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 0 })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "msg_11", channelId: "ch_1", seq: 11, authorId: "bot_sender", content: "hi" },
      attachments: [],
      deduped: false,
    })

    const res = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/new",
        content: { text: "hi" },
        ackCursors: [
          { channel: "/srv#1000/old", channelId: "ch_1", seq: 8 },
          { channel: "/srv#1000/new", channelId: "ch_1", seq: 10 },
        ],
      },
      { requireAlignment: true },
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      state: "sent",
      ackApplied: [
        { channel: "/srv#1000/new", channelId: "ch_1", seq: 10 },
      ],
    })
  })

  it("bot arm: idempotent nonce replay routes target ackCursors through applyBotAckCursors instead of fabricating from replayed seq", async () => {
    mocks.getCommunityMessageReplay.mockResolvedValueOnce({
      row: { id: "msg_11", channelId: "ch_1", seq: 11, authorId: "bot_sender", content: "hi" },
      attachments: [],
    })
    mocks.applyBotAckCursors.mockResolvedValueOnce({
      ok: true,
      applied: [{ channel: "/srv#1000/general", seq: 10 }],
      failed: [],
    })

    const res = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "hi" },
        nonce: "nonce_replay",
        ackCursors: [{ channel: "/srv#1000/general", channelId: "ch_1", seq: 10 }],
      },
      { requireAlignment: true },
    )
    expect(res.status).toBe(200)
    expect(mocks.getCommunityMessageReplay).toHaveBeenCalledWith(
      expect.objectContaining({ clientNonce: "nonce_replay" }),
    )
    expect(mocks.applyBotAckCursors).toHaveBeenCalledWith(
      expect.anything(),
      "bot_sender",
      [{ channel: "/srv#1000/general", channelId: "ch_1", seq: 10 }],
      { isolateTransientErrors: true },
    )
    await expect(res.json()).resolves.toMatchObject({
      state: "sent",
      deduped: true,
      ackApplied: [{ channel: "/srv#1000/general", seq: 10 }],
    })
  })

  it("bot arm: 409 CAS conflict race after initial alignment check never calls applyBotAckCursors", async () => {
    mocks.getLatestSeqForScope.mockResolvedValue(5)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 5 })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: "Channel advanced concurrently",
    })

    const res = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "race" },
        ackCursors: [{ channel: "/srv#1000/other", channelId: "ch_2", seq: 3 }],
      },
      { requireAlignment: true },
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned" })
    expect(mocks.applyBotAckCursors).not.toHaveBeenCalled()
  })

  it("bot arm: forum opener with ackCursors applies piggybacked cursors cleanly", async () => {
    mocks.resolveMessageTarget.mockResolvedValueOnce({
      ok: true,
      value: {
        target: { kind: "forum", channelId: "ch_forum", serverId: "srv_1", type: "forum" },
      },
    })
    mocks.getLatestSeqForScope.mockResolvedValue(2)
    mocks.getReadState.mockResolvedValue({ lastReadSeq: 2 })
    mocks.createMessageWithThread.mockResolvedValueOnce({
      ok: true,
      message: { id: "msg_f3", channelId: "ch_forum", seq: 3, authorId: "bot_sender", content: "topic" },
      thread: { id: "th_f3" },
      deduped: false,
    })
    mocks.applyBotAckCursors.mockResolvedValueOnce({
      ok: true,
      applied: [{ channel: "/srv#1000/other", seq: 7 }],
      failed: [],
    })

    const res = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/forum",
        content: { text: "topic" },
        ackCursors: [
          { channel: "/srv#1000/forum", channelId: "ch_forum", seq: 2 },
          { channel: "/srv#1000/other", channelId: "ch_2", seq: 7 },
        ],
      },
      { requireAlignment: true },
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      state: "sent",
      threadId: "th_f3",
      ackApplied: [
        { channel: "/srv#1000/forum", channelId: "ch_forum", seq: 2 },
        { channel: "/srv#1000/other", seq: 7 },
      ],
    })
  })

  it("bot arm: forum opener 409 CAS conflict skips piggybacked ackCursors; throwing applyBotAckCursors still returns HTTP 200 state: sent", async () => {
    mocks.resolveMessageTarget.mockResolvedValueOnce({
      ok: true,
      value: {
        target: { kind: "forum", channelId: "ch_forum", serverId: "srv_1", type: "forum" },
      },
    })
    mocks.getLatestSeqForScope.mockResolvedValueOnce(2)
    mocks.getReadState.mockResolvedValueOnce({ lastReadSeq: 2 })
    mocks.createMessageWithThread.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: "Channel advanced concurrently",
    })

    const conflictRes = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/forum",
        content: { text: "race topic" },
        ackCursors: [{ channel: "/srv#1000/other", channelId: "ch_2", seq: 7 }],
      },
      { requireAlignment: true },
    )
    expect(conflictRes.status).toBe(200)
    await expect(conflictRes.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned" })
    expect(mocks.applyBotAckCursors).not.toHaveBeenCalled()

    // Even if applyBotAckCursors throws unexpectedly after message persistence, send MUST still return HTTP 200 state: "sent"!
    mocks.resolveMessageTarget.mockResolvedValueOnce({
      ok: true,
      value: {
        target: { kind: "channel", channelId: "ch_1", serverId: "srv_1", type: "text" },
      },
    })
    mocks.getLatestSeqForScope.mockResolvedValueOnce(5)
    mocks.getReadState.mockResolvedValueOnce({ lastReadSeq: 5 })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "msg_6", channelId: "ch_1", seq: 6, authorId: "bot_sender", content: "delivered" },
      deduped: false,
    })
    mocks.applyBotAckCursors.mockRejectedValueOnce(new Error("unexpected D1 outage"))

    const sentRes = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "delivered" },
        ackCursors: [{ channel: "/srv#1000/other", channelId: "ch_2", seq: 7 }],
      },
      { requireAlignment: true },
    )
    expect(sentRes.status).toBe(200)
    await expect(sentRes.json()).resolves.toMatchObject({ state: "sent" })
  })

  it("persists pii_redactions embed on bot sends only and ignores piiSpans/embeds on human sends", async () => {
    const botRes = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "Key *** redacted" },
        piiSpans: [{ start: 4, end: 7, filterId: "custom.secret", filterName: "Project X Secret" }],
      },
      { requireAlignment: false },
    )
    expect(botRes.status).toBe(200)
    expect(mocks.createCommunityMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        authorId: "bot_sender",
        authorKind: "bot",
        embeds: JSON.stringify([
          {
            kind: "pii_redactions",
            spans: [{ start: 4, end: 7, filterId: "custom.secret", filterName: "Project X Secret" }],
          },
        ]),
      }),
    )

    // Invalid out-of-bounds piiSpans on bot send is rejected 400.
    const badBotRes = await handleBotSend(
      {} as never,
      "bot_sender",
      {} as never,
      {
        channel: "/srv#1000/general",
        content: { text: "short" },
        piiSpans: [{ start: 0, end: 99, filterId: "custom.secret", filterName: "Project X Secret" }],
      },
      { requireAlignment: false },
    )
    expect(badBotRes.status).toBe(400)

    // Human send never persists piiSpans or caller-supplied embeds.
    mocks.createCommunityMessage.mockClear()
    const humanRes = await handleHumanSend(
      {} as never,
      "u_human",
      {} as never,
      { id: "ch_1" },
      {
        content: "Key *** forged",
        nonce: "nonce_human_pii",
        piiSpans: [{ start: 4, end: 7, filterId: "forged", filterName: "Forged" }],
        embeds: [{ kind: "pii_redactions", spans: [{ start: 4, end: 7, filterId: "forged", filterName: "Forged" }] }],
      },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(humanRes.status).toBe(201)
    const humanCreateCall = mocks.createCommunityMessage.mock.calls[0]?.[0] as { embeds?: unknown }
    expect(humanCreateCall.embeds).toBeUndefined()
  })
})

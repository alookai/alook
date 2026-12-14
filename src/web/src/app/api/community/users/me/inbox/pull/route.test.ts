import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: { DB: {} } })),
}))
const primaryDb = { primary: true }
const mockGetDb = vi.fn(() => ({ primary: false }))
const mockGetPrimaryDb = vi.fn(() => primaryDb)
vi.mock("@/lib/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))
vi.mock("@/lib/auth", () => ({
  createAuth: vi.fn(() => ({
    api: { getSession: vi.fn(async () => ({ headers: new Headers(), response: null })) },
  })),
  getAuth: vi.fn(() => ({
    api: { getSession: vi.fn(async () => ({ headers: new Headers(), response: null })) },
  })),
}))

const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockListUnreadMessagesForAgent = vi.fn()
const mockListAccessVisibleAnchorScopeForUser = vi.fn()
const mockLoadUserNotificationSettingLookup = vi.fn()
const mockToAgentMessages = vi.fn()
const mockListByMessageIds = vi.fn()
const mockCountMarksForUser = vi.fn()
const mockApplyBotAckCursors = vi.fn()

vi.mock("@/lib/community/server/bot-inbox-ack.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/server/bot-inbox-ack.server")>()
  return {
    ...actual,
    applyBotAckCursors: (...a: unknown[]) => mockApplyBotAckCursors(...a),
  }
})

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMachine: { findActiveAgentRunnerKeyByBearer: (...a: unknown[]) => mockFindActiveAgentRunnerKeyByBearer(...a) },
  user: { getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a) },
  communityBot: { getBotBinding: (...a: unknown[]) => mockGetBotBinding(...a) },
  communityAgentInbox: { listAccessVisibleAnchorScopeForUser: (...a: unknown[]) => mockListAccessVisibleAnchorScopeForUser(...a), listUnreadMessagesForAgent: (...a: unknown[]) => mockListUnreadMessagesForAgent(...a), toAgentMessages: (...a: unknown[]) => mockToAgentMessages(...a) },
  communityNotificationEligibility: { loadUserNotificationSettingLookup: (...a: unknown[]) => mockLoadUserNotificationSettingLookup(...a) },
  communityMessageMark: { countMarksForUser: (...a: unknown[]) => mockCountMarksForUser(...a) },
  communityAttachment: { listByMessageIds: (...a: unknown[]) => mockListByMessageIds(...a) },
}))

import { POST } from "./route"

// Bot arm of POST users/me/inbox/pull (folds the flat inboxPull verb). The pull
// is self-scoped to the voucher's bot (users/me/* family invariant): the body
// schema is `{ max? }` only — NO target-user param — so a bot can only pull its
// own inbox. A no-crk_ request falls to the human arm → 401.
function req(body?: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/community/users/me/inbox/pull", {
    method: "POST",
    headers: { "content-type": "application/json", ...(new Headers(headers).has("Authorization") ? {} : { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }), ...headers },
    ...(body !== undefined ? { body } : {}),
  })
}

describe("POST /api/community/users/me/inbox/pull — bot arm (folds inboxPull)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", runtime: "claude", isActive: true })
    mockToAgentMessages.mockImplementation((_db: unknown, rows: unknown[]) => Promise.resolve(rows))
    mockListByMessageIds.mockResolvedValue([])
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue({
      topLevelServerChannels: [{ id: "c_1", type: "text", serverId: "s_1", parentChannelId: null, archived: 0 }],
      dmAndGroupChannels: [],
      anchorChannelIds: ["c_1"],
    })
    mockLoadUserNotificationSettingLookup.mockResolvedValue({
      serverLevels: new Map(),
      channelLevels: new Map(),
    })
    mockCountMarksForUser.mockResolvedValue(0)
    mockApplyBotAckCursors.mockImplementation(async (_db: unknown, _botUserId: unknown, cursors: Array<{ channel: string; seq: number }>) => ({
      ok: true,
      applied: cursors.map(({ channel, seq }) => ({ channel, seq })),
      failed: [],
    }))
  })

  it("401 without Authorization (human arm, no session)", async () => {
    const res = await POST(req(undefined))
    expect(res.status).toBe(401)
  })

  it("400 on invalid JSON body", async () => {
    const res = await POST(req("not-json", { Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(400)
  })

  it.each([
    {
      name: "max type",
      body: { max: "5" },
      details: {
        formErrors: [],
        fieldErrors: { max: ["Invalid input: expected number, received string"] },
      },
    },
    {
      name: "body type",
      body: [],
      details: {
        formErrors: ["Invalid input: expected object, received array"],
        fieldErrors: {},
      },
    },
  ])("rejects schema-invalid $name with the original details wire before inbox work", async ({ body, details }) => {
    const res = await POST(req(JSON.stringify(body), { Authorization: "Bearer crk_abc" }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: "invalid payload", details })
    expect(mockFindActiveAgentRunnerKeyByBearer).toHaveBeenCalledOnce()
    for (const [name, mock] of Object.entries({
      visibility: mockListAccessVisibleAnchorScopeForUser,
      notificationSettings: mockLoadUserNotificationSettingLookup,
      unread: mockListUnreadMessagesForAgent,
      marks: mockCountMarksForUser,
      attachments: mockListByMessageIds,
      hydration: mockToAgentMessages,
    })) expect(mock, name).not.toHaveBeenCalled()
  })

  it("returns an empty page for an inactive bot without querying or hydrating inbox data", async () => {
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: false },
    })

    const res = await POST(req(undefined, { Authorization: "Bearer crk_abc" }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ messages: [], hasMore: false, markedCount: 0 })
    expect(mockListAccessVisibleAnchorScopeForUser).not.toHaveBeenCalled()
    expect(mockLoadUserNotificationSettingLookup).not.toHaveBeenCalled()
    expect(mockListUnreadMessagesForAgent).not.toHaveBeenCalled()
    expect(mockCountMarksForUser).not.toHaveBeenCalled()
    expect(mockListByMessageIds).not.toHaveBeenCalled()
    expect(mockToAgentMessages).not.toHaveBeenCalled()
    expect(mockFindActiveAgentRunnerKeyByBearer).toHaveBeenCalledOnce()
  })

  it("self-scoped: pull always queries the caller's OWN userId (bot_1), never a body-supplied target", async () => {
    mockListUnreadMessagesForAgent.mockResolvedValue([{ id: "m_1" }])
    // A body carrying a rogue `userId` must be ignored — the scope comes from the
    // credential, not the payload (users/me/* family invariant).
    const res = await POST(req(JSON.stringify({ max: 5, userId: "someone_else" }), { Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    expect(mockListUnreadMessagesForAgent).toHaveBeenCalledWith(expect.anything(), "bot_1", {
      max: 6,
      anchorScope: {
        topLevelServerChannels: [{ id: "c_1", type: "text", serverId: "s_1", parentChannelId: null, archived: 0 }],
        dmAndGroupChannels: [],
        anchorChannelIds: ["c_1"],
      },
      settings: {
        serverLevels: new Map(),
        channelLevels: new Map(),
      },
      resolvedChannels: expect.any(Map),
    })
    expect(mockListAccessVisibleAnchorScopeForUser).toHaveBeenCalledOnce()
    expect(mockLoadUserNotificationSettingLookup).toHaveBeenCalledWith(primaryDb, "bot_1", {
      includeServerDefaults: true,
    })
    expect(mockCountMarksForUser).toHaveBeenCalledWith(expect.anything(), "bot_1", {
      visibleAnchorChannelIds: ["c_1"],
    })
  })

  it("hasMore + probe-row trim behave (unread > max)", async () => {
    mockListUnreadMessagesForAgent.mockResolvedValue([{ id: "m_1" }, { id: "m_2" }, { id: "m_3" }])
    const res = await POST(req(JSON.stringify({ max: 2 }), { Authorization: "Bearer crk_abc" }))
    const body = await res.json()
    expect(body.hasMore).toBe(true)
    expect(body.messages).toHaveLength(2)
  })

  it("preserves a rich cross-surface batch with DM replyTo and attachments", async () => {
    const rows = [
      { id: "m_dm", channelId: "dm_1", seq: 152, replyToId: "m_dm_earlier" },
      { id: "m_thread", channelId: "thread_1", seq: 3, replyToId: null },
      { id: "m_forum", channelId: "forum_1", seq: 29, replyToId: null },
    ]
    const messages = [
      {
        seq: "#152",
        channel: "/.dm/Alice#0042",
        sender: "@Alice#0042",
        content: {
          text: "see attached",
          replyTo: { seq: "#147", sender: "@Alice#0042" },
          attachments: [{ id: "att_1", filename: "proof.png", contentType: "image/png", size: 12544 }],
        },
        time: "2026-08-28T09:34:14.873Z",
      },
      {
        seq: "#3",
        channel: "/Demo#1234/support/#29",
        sender: "@Bob#0043",
        content: { text: "thread update" },
        time: "2026-08-28T09:47:02.247Z",
      },
      {
        seq: "#29",
        channel: "/Demo#1234/support",
        sender: "@Bob#0043",
        content: { text: "forum title" },
        hint: "This is a forum post, please reply in /Demo#1234/support/#29.",
        time: "2026-08-28T09:47:45.404Z",
      },
    ]
    mockListUnreadMessagesForAgent.mockResolvedValue(rows)
    mockListByMessageIds.mockResolvedValue([{
      id: "att_1",
      messageId: "m_dm",
      filename: "proof.png",
      contentType: "image/png",
      size: 12544,
    }])
    mockToAgentMessages.mockResolvedValue(messages)

    const res = await POST(req(JSON.stringify({ max: 3 }), { Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      messages,
      hasMore: false,
      markedCount: 0,
      ackCursors: [
        { channel: "/.dm/Alice#0042", channelId: "dm_1", seq: 152 },
        { channel: "/Demo#1234/support/#29", channelId: "thread_1", seq: 3 },
        { channel: "/Demo#1234/support", channelId: "forum_1", seq: 29 },
      ],
    })
    expect(mockGetPrimaryDb).toHaveBeenCalledOnce()
    expect(mockListUnreadMessagesForAgent).toHaveBeenCalledWith(primaryDb, "bot_1", expect.any(Object))
    expect(mockListByMessageIds).toHaveBeenCalledWith(expect.anything(), ["m_dm", "m_thread", "m_forum"])
    const attachments = await (mockToAgentMessages.mock.calls[0]![3] as Promise<Map<string, unknown>>)
    expect([...attachments.entries()]).toEqual([["m_dm", [{
      id: "att_1",
      filename: "proof.png",
      contentType: "image/png",
      size: 12544,
    }]]])
    expect(mockToAgentMessages.mock.calls[0]![4]).toEqual({
      prefetchedChannels: expect.any(Map),
    })
  })

  it("returns the numeric markedCount in the HTTP response unchanged", async () => {
    mockListUnreadMessagesForAgent.mockResolvedValue([])
    mockCountMarksForUser.mockResolvedValue(3)
    const res = await POST(req(JSON.stringify({ max: 5 }), { Authorization: "Bearer crk_abc" }))
    await expect(res.json()).resolves.toEqual({
      messages: [],
      hasMore: false,
      markedCount: 3,
    })
    expect(mockListByMessageIds).not.toHaveBeenCalled()
    expect(mockToAgentMessages).not.toHaveBeenCalled()
  })

  it("retries a transient D1 error (withD1Retry armor carried over)", async () => {
    mockListUnreadMessagesForAgent
      .mockRejectedValueOnce(new Error("D1_ERROR: internal error; reference = abc123"))
      .mockResolvedValueOnce([{ id: "m_1" }])
    const res = await POST(req(JSON.stringify({ max: 5 }), { Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    expect(mockListUnreadMessagesForAgent).toHaveBeenCalledTimes(2)
  })

  it("fails open to numeric zero when mark count exhausts retries without changing unread delivery", async () => {
    mockListUnreadMessagesForAgent.mockResolvedValue([{ id: "m_1" }, { id: "m_2" }])
    mockCountMarksForUser.mockRejectedValue(new Error("D1_ERROR: SQLITE_BUSY: database is locked"))
    const res = await POST(req(JSON.stringify({ max: 1 }), { Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      messages: [{ id: "m_1" }],
      hasMore: true,
      markedCount: 0,
    })
    expect(mockListUnreadMessagesForAgent).toHaveBeenCalledOnce()
    expect(mockCountMarksForUser).toHaveBeenCalledTimes(4)
    expect(mockToAgentMessages).toHaveBeenCalledWith(
      expect.anything(),
      [{ id: "m_1" }],
      "bot_1",
      expect.any(Promise),
      { prefetchedChannels: expect.any(Map) },
    )
    await expect(mockToAgentMessages.mock.calls[0]![3]).resolves.toBeInstanceOf(Map)
  })

  it("keeps unread failures strict even when mark count succeeds", async () => {
    mockListUnreadMessagesForAgent.mockRejectedValue(new Error("unread hard failure"))
    const pull = POST(req(JSON.stringify({ max: 5 }), { Authorization: "Bearer crk_abc" }))
    await expect(pull).rejects.toThrow("unread hard failure")
    expect(mockToAgentMessages).not.toHaveBeenCalled()
  })

  it("keeps an orphan-DM message owed after a loud hydration failure and redelivers it after repair", async () => {
    const owed = { id: "owed_message_internal", channelId: "dm_channel_internal", seq: 7 }
    mockListUnreadMessagesForAgent.mockResolvedValue([owed])
    mockToAgentMessages
      .mockRejectedValueOnce(new Error("DM peer identity unavailable"))
      .mockResolvedValueOnce([{ seq: "#7", channel: "/.dm/Bob#0042", sender: "@Alice#1234", content: { text: "still owed" } }])

    const first = POST(req(JSON.stringify({ max: 5 }), { Authorization: "Bearer crk_abc" }))
    await expect(first).rejects.toThrow("DM peer identity unavailable")
    await expect(first).rejects.not.toThrow(/owed_message_internal|dm_channel_internal/)

    const repaired = await POST(req(JSON.stringify({ max: 5 }), { Authorization: "Bearer crk_abc" }))
    expect(repaired.status).toBe(200)
    expect(await repaired.json()).toMatchObject({
      messages: [{ seq: "#7", channel: "/.dm/Bob#0042", content: { text: "still owed" } }],
    })
    expect(mockListUnreadMessagesForAgent).toHaveBeenCalledTimes(2)
    expect(mockListUnreadMessagesForAgent.mock.results.map((r) => r.value)).toHaveLength(2)
  })

  it("applies pre-pull ackCursors before listing unread and acks newly pulled cursors in one request when ackPulled is true", async () => {
    const callOrder: string[] = []
    mockApplyBotAckCursors.mockImplementation(async (_db: unknown, _botUserId: unknown, cursors: Array<{ channel: string; seq: number }>) => {
      callOrder.push(`ack:${cursors.map((c) => `${c.channel}#${c.seq}`).join(",")}`)
      return { ok: true, applied: cursors.map(({ channel, seq }) => ({ channel, seq })), failed: [] }
    })
    mockListUnreadMessagesForAgent.mockImplementation(async () => {
      callOrder.push("listUnread")
      return [{ id: "m_new", channelId: "c_1", seq: 11 }]
    })
    mockToAgentMessages.mockResolvedValue([
      { seq: "#11", channel: "/Demo#1234/general", sender: "@Alice#1234", content: { text: "newer" }, time: "2026-12-10T00:00:00Z" },
    ])

    const res = await POST(req(
      JSON.stringify({
        max: 20,
        ackCursors: [
          { channel: "/Demo#1234/general", channelId: "c_1", seq: 10 },
          { channel: "/Demo#1234/other", channelId: "c_2", seq: 5 },
        ],
        ackPulled: true,
      }),
      { Authorization: "Bearer crk_abc" },
    ))

    expect(res.status).toBe(200)
    expect(callOrder).toEqual([
      "ack:/Demo#1234/general#10,/Demo#1234/other#5",
      "listUnread",
      "ack:/Demo#1234/general#11",
    ])
    await expect(res.json()).resolves.toMatchObject({
      hasMore: false,
      markedCount: 0,
      ackApplied: [
        { channel: "/Demo#1234/general", seq: 11 },
        { channel: "/Demo#1234/other", seq: 5 },
      ],
      ackFailed: [],
    })
  })

  it("returns ackApplied even when pre-pull ackCursors clear everything and no newer unread messages remain", async () => {
    mockListUnreadMessagesForAgent.mockResolvedValue([])
    const res = await POST(req(
      JSON.stringify({
        ackCursors: [{ channel: "/Demo#1234/general", channelId: "c_1", seq: 10 }],
        ackPulled: true,
      }),
      { Authorization: "Bearer crk_abc" },
    ))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      messages: [],
      hasMore: false,
      markedCount: 0,
      ackApplied: [{ channel: "/Demo#1234/general", seq: 10 }],
      ackFailed: [],
    })
    expect(mockApplyBotAckCursors).toHaveBeenCalledOnce()
  })

  it("isolates transient D1 ack failures during ackPulled so HTTP 200 still returns all pulled messages with partial ackApplied/ackFailed", async () => {
    mockListUnreadMessagesForAgent.mockResolvedValue([
      { id: "m_a", channelId: "c_a", seq: 4 },
      { id: "m_b", channelId: "c_b", seq: 9 },
    ])
    mockToAgentMessages.mockResolvedValue([
      { seq: "#4", channel: "/Demo#1234/alpha", sender: "@Alice#1234", content: { text: "msg-a" }, time: "2026-12-10T00:00:00Z" },
      { seq: "#9", channel: "/Demo#1234/beta", sender: "@Bob#1234", content: { text: "msg-b" }, time: "2026-12-10T00:00:01Z" },
    ])
    mockApplyBotAckCursors.mockResolvedValueOnce({
      ok: false,
      applied: [{ channel: "/Demo#1234/alpha", seq: 4 }],
      failed: [{ channel: "/Demo#1234/beta", seq: 9, code: "transient_error", error: "D1_ERROR: busy" }],
    })

    const res = await POST(req(
      JSON.stringify({ max: 20, ackPulled: true }),
      { Authorization: "Bearer crk_abc" },
    ))

    expect(res.status).toBe(200)
    expect(mockApplyBotAckCursors).toHaveBeenCalledWith(
      primaryDb,
      "bot_1",
      [
        { channel: "/Demo#1234/alpha", channelId: "c_a", seq: 4 },
        { channel: "/Demo#1234/beta", channelId: "c_b", seq: 9 },
      ],
      { isolateTransientErrors: true },
    )
    await expect(res.json()).resolves.toMatchObject({
      messages: [
        { seq: "#4", channel: "/Demo#1234/alpha", content: { text: "msg-a" } },
        { seq: "#9", channel: "/Demo#1234/beta", content: { text: "msg-b" } },
      ],
      ackApplied: [{ channel: "/Demo#1234/alpha", seq: 4 }],
      ackFailed: [{ channel: "/Demo#1234/beta", seq: 9, code: "transient_error", error: "D1_ERROR: busy" }],
    })
  })

  it("never calls applyBotAckCursors for an inactive bot even when ackCursors and ackPulled are supplied", async () => {
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValueOnce({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: false },
    })

    const res = await POST(req(
      JSON.stringify({
        max: 20,
        ackPulled: true,
        ackCursors: [{ channel: "/Demo#1234/alpha", channelId: "c_a", seq: 4 }],
      }),
      { Authorization: "Bearer crk_abc" },
    ))

    expect(res.status).toBe(200)
    expect(mockApplyBotAckCursors).not.toHaveBeenCalled()
    await expect(res.json()).resolves.toEqual({ messages: [], hasMore: false, markedCount: 0 })
  })

  it("handles ackCursors with omitted ackPulled, merges pre-ack transient fail with post-ack applied, and rejects invalid ackCursors with 400", async () => {
    // 1. ackCursors with omitted ackPulled (defaults to false): applies pre-ack ONLY, does not ack pulled messages.
    mockApplyBotAckCursors.mockResolvedValueOnce({
      ok: true,
      applied: [{ channel: "/Demo#1234/old", channelId: "c_old", seq: 2 }],
      failed: [],
    })
    mockListUnreadMessagesForAgent.mockResolvedValueOnce([{ id: "m_1", channelId: "c_new", seq: 5 }])
    mockToAgentMessages.mockResolvedValueOnce([
      { seq: "#5", channel: "/Demo#1234/new", sender: "@Alice#1234", content: { text: "peek" }, time: "2026-12-10T00:00:00Z" },
    ])
    const peekRes = await POST(req(
      JSON.stringify({ ackCursors: [{ channel: "/Demo#1234/old", channelId: "c_old", seq: 2 }] }),
      { Authorization: "Bearer crk_abc" },
    ))
    expect(peekRes.status).toBe(200)
    expect(mockApplyBotAckCursors).toHaveBeenCalledTimes(1)
    await expect(peekRes.json()).resolves.toMatchObject({
      messages: [{ seq: "#5", channel: "/Demo#1234/new" }],
      ackApplied: [{ channel: "/Demo#1234/old", channelId: "c_old", seq: 2 }],
      ackFailed: [],
    })

    // 2. Pre-ack transient_error on c_1#5 superseded by post-ack applied on c_1#6 merges cleanly with ok: true!
    mockApplyBotAckCursors
      .mockResolvedValueOnce({
        ok: false,
        applied: [],
        failed: [{ channel: "/Demo#1234/general", channelId: "c_1", seq: 5, code: "transient_error", error: "D1 busy" }],
      })
      .mockResolvedValueOnce({
        ok: true,
        applied: [{ channel: "/Demo#1234/general", channelId: "c_1", seq: 6 }],
        failed: [],
      })
    mockListUnreadMessagesForAgent.mockResolvedValueOnce([{ id: "m_6", channelId: "c_1", seq: 6 }])
    mockToAgentMessages.mockResolvedValueOnce([
      { seq: "#6", channel: "/Demo#1234/general", sender: "@Alice#1234", content: { text: "msg6" }, time: "2026-12-10T00:00:01Z" },
    ])
    const mergeRes = await POST(req(
      JSON.stringify({ ackCursors: [{ channel: "/Demo#1234/general", channelId: "c_1", seq: 5 }], ackPulled: true }),
      { Authorization: "Bearer crk_abc" },
    ))
    expect(mergeRes.status).toBe(200)
    await expect(mergeRes.json()).resolves.toMatchObject({
      ackApplied: [{ channel: "/Demo#1234/general", channelId: "c_1", seq: 6 }],
      ackFailed: [],
    })

    // 3. Invalid ackCursors returns 400.
    const badRes = await POST(req(
      JSON.stringify({ ackCursors: [{ channel: "", seq: -1 }] }),
      { Authorization: "Bearer crk_abc" },
    ))
    expect(badRes.status).toBe(400)
  })
})

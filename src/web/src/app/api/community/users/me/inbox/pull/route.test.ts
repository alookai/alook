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

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityMachine: { findActiveAgentRunnerKeyByBearer: (...a: unknown[]) => mockFindActiveAgentRunnerKeyByBearer(...a) },
      user: { getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a) },
      communityBot: {
        getBotBinding: (...a: unknown[]) => mockGetBotBinding(...a),
      },
      communityAgentInbox: {
        listAccessVisibleAnchorScopeForUser: (...a: unknown[]) => mockListAccessVisibleAnchorScopeForUser(...a),
        listUnreadMessagesForAgent: (...a: unknown[]) => mockListUnreadMessagesForAgent(...a),
        toAgentMessages: (...a: unknown[]) => mockToAgentMessages(...a),
      },
      communityNotificationEligibility: {
        loadUserNotificationSettingLookup: (...a: unknown[]) => mockLoadUserNotificationSettingLookup(...a),
      },
      communityMessageMark: {
        countMarksForUser: (...a: unknown[]) => mockCountMarksForUser(...a),
      },
      communityAttachment: {
        listByMessageIds: (...a: unknown[]) => mockListByMessageIds(...a),
      },
    },
  }
})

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
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({ userId: "owner_1", machineId: "m_1", agentId: "bot_1" })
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
    expect(mockGetBotBinding).toHaveBeenCalledOnce()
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
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", runtime: "claude", isActive: false })

    const res = await POST(req(undefined, { Authorization: "Bearer crk_abc" }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ messages: [], hasMore: false, markedCount: 0 })
    expect(mockListAccessVisibleAnchorScopeForUser).not.toHaveBeenCalled()
    expect(mockLoadUserNotificationSettingLookup).not.toHaveBeenCalled()
    expect(mockListUnreadMessagesForAgent).not.toHaveBeenCalled()
    expect(mockCountMarksForUser).not.toHaveBeenCalled()
    expect(mockListByMessageIds).not.toHaveBeenCalled()
    expect(mockToAgentMessages).not.toHaveBeenCalled()
    expect(mockGetBotBinding).toHaveBeenCalledOnce()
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
    expect(mockLoadUserNotificationSettingLookup).toHaveBeenCalledWith(primaryDb, "bot_1")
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
})

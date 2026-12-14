import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { ALOOK_FORWARD_EMBED_KIND } from "@alook/shared"

const mockResolveMessageTarget = vi.fn()
const mockSendHumanForwardedMessage = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockGetMessagesByIdsInScope = vi.fn()
const mockListByMessageIds = vi.fn()
const mockIsChannelPrivate = vi.fn()
const mockGetServer = vi.fn()

vi.mock("@/lib/db", () => ({ getPrimaryDb: vi.fn(() => ({})) }))
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("@/lib/community/messages/message-door", () => ({
  resolveMessageTarget: (...args: unknown[]) => mockResolveMessageTarget(...args),
}))
vi.mock("@/lib/community/server/message-send.server", () => ({
  sendHumanForwardedMessage: (...args: unknown[]) => mockSendHumanForwardedMessage(...args),
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMessage: {
    getMessagesByIdsInScope: (...args: unknown[]) => mockGetMessagesByIdsInScope(...args),
  },
  communityAttachment: {
    listByMessageIds: (...args: unknown[]) => mockListByMessageIds(...args),
  },
  communityChannel: {
    isChannelPrivate: (...args: unknown[]) => mockIsChannelPrivate(...args),
  },
  communityServer: {
    getServer: (...args: unknown[]) => mockGetServer(...args),
  },
}))
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())

import { POST } from "./route"

function postForward(body: unknown) {
  return new NextRequest("http://localhost/api/community/messages/forward", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST /api/community/messages/forward", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
    mockListByMessageIds.mockResolvedValue([])
    mockIsChannelPrivate.mockResolvedValue(false)
    mockGetServer.mockResolvedValue({ id: "srv_1", name: "Acme", discriminator: "1234" })
    mockSendHumanForwardedMessage.mockResolvedValue(
      NextResponse.json({ message: { id: "msg_new", seq: 10 } }, { status: 201 }),
    )
  })

  it("preserves public channel attribution within the same server and reuses attachments", async () => {
    mockResolveMessageTarget
      .mockResolvedValueOnce({
        ok: true,
        value: {
          target: { kind: "channel", channelId: "ch_src", serverId: "srv_1" },
          isDm: false,
          access: {
            surface: "channel",
            channel: { id: "ch_src", serverId: "srv_1", name: "general", parentChannelId: null },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          target: { kind: "channel", channelId: "ch_dst", serverId: "srv_1" },
          isDm: false,
          access: {
            surface: "channel",
            channel: { id: "ch_dst", serverId: "srv_1", name: "design", parentChannelId: null },
          },
        },
      })
    mockGetMessagesByIdsInScope.mockResolvedValue([
      {
        id: "m_1",
        seq: 42,
        type: "chat",
        authorId: "u_alice",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Launch checklist is green",
        embeds: null,
        createdAt: "2026-12-09T12:00:00.000Z",
      },
    ])
    mockListByMessageIds.mockResolvedValue([
      { id: "att_1", messageId: "m_1", filename: "shot.png", contentType: "image/png", size: 1024 },
    ])

    const res = await POST(postForward({
      sourceChannelId: "ch_src",
      targetChannelId: "ch_dst",
      messageIds: ["m_1"],
      comment: "Take a look",
    }), {} as any)

    expect(res.status).toBe(201)
    const call = mockSendHumanForwardedMessage.mock.calls[0]?.[0]
    expect(call.attachmentIds).toEqual(["att_1"])
    expect(call.content).toBe("Take a look")
    const embeds = JSON.parse(call.embeds)
    expect(embeds[0]).toMatchObject({
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "channel",
      sourceLabel: "#general",
      sourceRef: "/Acme#1234/general#42",
    })
  })

  it("strips channel name and ref when forwarding from a private channel to a DM", async () => {
    mockIsChannelPrivate.mockResolvedValue(true)
    mockResolveMessageTarget
      .mockResolvedValueOnce({
        ok: true,
        value: {
          target: { kind: "channel", channelId: "ch_priv", serverId: "srv_1" },
          isDm: false,
          access: {
            surface: "channel",
            channel: { id: "ch_priv", serverId: "srv_1", name: "secret-ops", parentChannelId: null },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          target: { kind: "dm", channelId: "dm_1", serverId: null },
          isDm: true,
          access: { surface: "dm", dm: { id: "dm_1", otherUserId: "u_bob" } },
        },
      })
    mockGetMessagesByIdsInScope.mockResolvedValue([
      {
        id: "m_2",
        seq: 7,
        type: "chat",
        authorId: "u_alice",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Private note",
        embeds: null,
        createdAt: "2026-12-09T12:00:00.000Z",
      },
    ])

    const res = await POST(postForward({
      sourceChannelId: "ch_priv",
      targetChannelId: "dm_1",
      messageIds: ["m_2"],
    }), {} as any)

    expect(res.status).toBe(201)
    const call = mockSendHumanForwardedMessage.mock.calls[0]?.[0]
    const embeds = JSON.parse(call.embeds)
    expect(embeds[0].sourceLabel).toBeUndefined()
    expect(embeds[0].sourceRef).toBeUndefined()
  })

  it("rejects forwarding into read-only channels or forums", async () => {
    mockResolveMessageTarget
      .mockResolvedValueOnce({
        ok: true,
        value: {
          target: { kind: "dm", channelId: "dm_1", serverId: null },
          isDm: true,
          access: { surface: "dm", dm: { id: "dm_1", otherUserId: "u_bob" } },
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        error: "This channel is read-only",
      })

    const res = await POST(postForward({
      sourceChannelId: "dm_1",
      targetChannelId: "ch_ro",
      messageIds: ["m_1"],
    }), {} as any)

    expect(res.status).toBe(403)
    expect(mockSendHumanForwardedMessage).not.toHaveBeenCalled()
  })

  it("carries boolean piiFiltered on forwarded attachment summaries without leaking filter names or IDs", async () => {
    mockResolveMessageTarget
      .mockResolvedValueOnce({
        ok: true,
        value: {
          target: { kind: "channel", channelId: "ch_src", serverId: "srv_1" },
          isDm: false,
          access: {
            surface: "channel",
            channel: { id: "ch_src", serverId: "srv_1", name: "general", parentChannelId: null },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          target: { kind: "channel", channelId: "ch_dst", serverId: "srv_1" },
          isDm: false,
          access: {
            surface: "channel",
            channel: { id: "ch_dst", serverId: "srv_1", name: "design", parentChannelId: null },
          },
        },
      })
    mockGetMessagesByIdsInScope.mockResolvedValue([
      {
        id: "m_bot",
        seq: 5,
        type: "chat",
        authorId: "bot_1",
        authorName: "Bot",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Here is the report",
        embeds: null,
        createdAt: "2026-12-13T04:00:00.000Z",
      },
    ])
    mockListByMessageIds.mockResolvedValue([
      {
        id: "att_pii",
        messageId: "m_bot",
        filename: "report.md",
        contentType: "text/markdown",
        size: 128,
        piiFilters: JSON.stringify([{ filterId: "custom.secret", filterName: "Project X Secret" }]),
      },
    ])

    const res = await POST(postForward({
      sourceChannelId: "ch_src",
      targetChannelId: "ch_dst",
      messageIds: ["m_bot"],
    }), {} as any)

    expect(res.status).toBe(201)
    const call = mockSendHumanForwardedMessage.mock.calls[0]?.[0]
    expect(call.attachmentIds).toEqual(["att_pii"])
    const embeds = JSON.parse(call.embeds)
    expect(embeds[0].items[0].attachments).toEqual([
      { id: "att_pii", filename: "report.md", contentType: "text/markdown", size: 128, piiFiltered: true },
    ])
    expect(call.embeds).not.toContain("Project X Secret")
    expect(call.embeds).not.toContain("custom.secret")
  })
})

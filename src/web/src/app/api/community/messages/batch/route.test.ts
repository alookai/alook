import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const { mockRequireMessageSurfaceAccess, mockGetMessagesByIdsInScope, mockGetFirstMessageByChannelIds, mockGetDirectChildThreadsByIds } = vi.hoisted(() => ({
  mockRequireMessageSurfaceAccess: vi.fn(),
  mockGetMessagesByIdsInScope: vi.fn(),
  mockGetFirstMessageByChannelIds: vi.fn(),
  mockGetDirectChildThreadsByIds: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ userId: "user_1" }))
vi.mock("@/lib/community/server/permissions.server", () => ({ requireMessageSurfaceAccess: mockRequireMessageSurfaceAccess }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMessage: {
    getMessagesByIdsInScope: mockGetMessagesByIdsInScope,
    getFirstMessageResourcesByChannelIds: mockGetFirstMessageByChannelIds,
  },
  communityChannel: { getDirectChildThreadsByIds: mockGetDirectChildThreadsByIds },
}))

import { POST } from "./route"

function request(body: unknown) {
  return new NextRequest("http://localhost/api/community/messages/batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST /api/community/messages/batch", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireMessageSurfaceAccess.mockResolvedValue({ ok: true })
    mockGetMessagesByIdsInScope.mockResolvedValue([{ id: "message_1", channelId: "forum_1" }])
    mockGetFirstMessageByChannelIds.mockResolvedValue([{ id: "reply_1", channelId: "thread_1" }])
    mockGetDirectChildThreadsByIds.mockResolvedValue([{ id: "thread_1" }])
  })

  it("gates the parent once and validates all requested direct children in one query", async () => {
    const response = await POST(request({ channelId: "forum_1", ids: ["message_1"], firstInChannelIds: ["thread_1"] }))

    expect(response.status).toBe(200)
    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledWith(expect.anything(), ["message_1"], { channelId: "forum_1" })
    expect(mockRequireMessageSurfaceAccess).toHaveBeenCalledWith(expect.anything(), "forum_1", "user_1")
    expect(mockRequireMessageSurfaceAccess).toHaveBeenCalledTimes(1)
    expect(mockGetDirectChildThreadsByIds).toHaveBeenCalledWith(expect.anything(), "forum_1", ["thread_1"])
  })

  it("does not query messages when the parent scope is inaccessible", async () => {
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: false, status: 404, error: "channel not found" })

    const response = await POST(request({ channelId: "private_forum", ids: ["message_1"] }))

    expect(response.status).toBe(404)
    expect(mockGetMessagesByIdsInScope).not.toHaveBeenCalled()
  })

  it("rejects the entire batch when any id is not a direct child", async () => {
    mockGetDirectChildThreadsByIds.mockResolvedValue([])
    const response = await POST(request({ channelId: "forum_1", firstInChannelIds: ["foreign_thread"] }))
    expect(response.status).toBe(404)
    expect(mockGetFirstMessageByChannelIds).not.toHaveBeenCalled()
  })

  it("strips pii_redactions filterId/filterName for non-owners and missing authorOwnerUserId while keeping them for the bot owner", async () => {
    const piiEmbed = {
      kind: "pii_redactions",
      spans: [{ start: 6, end: 9, filterId: "custom.secret", filterName: "Project X Secret" }],
    }
    const malformedPiiEmbed = {
      kind: "pii_redactions",
      spans: [{ start: 9, end: 6, filterId: "leaked", filterName: "Leaked" }],
    }
    const otherEmbed = { title: "Keep me", description: "Regular embed" }

    mockGetMessagesByIdsInScope.mockResolvedValueOnce([
      {
        id: "msg_owned",
        channelId: "forum_1",
        content: "Token ***",
        authorOwnerUserId: "user_1",
        embeds: [otherEmbed, piiEmbed],
      },
      {
        id: "msg_other_owner",
        channelId: "forum_1",
        content: "Token ***",
        authorOwnerUserId: "user_other",
        embeds: [otherEmbed, piiEmbed, malformedPiiEmbed],
      },
      {
        id: "msg_missing_owner",
        channelId: "forum_1",
        content: "Token ***",
        authorOwnerUserId: null,
        embeds: [piiEmbed],
      },
    ])
    mockGetFirstMessageByChannelIds.mockResolvedValueOnce([
      { id: "reply_1", channelId: "thread_1", content: "Reply ***", embeds: [piiEmbed] },
    ])

    const response = await POST(request({
      channelId: "forum_1",
      ids: ["msg_owned", "msg_other_owner", "msg_missing_owner"],
      firstInChannelIds: ["thread_1"],
    }))
    expect(response.status).toBe(200)
    const json = await response.json() as {
      messages: Array<Record<string, unknown>>
      firstMessages: Array<Record<string, unknown>>
    }

    expect(json.messages).toHaveLength(3)
    const [owned, otherOwner, missingOwner] = json.messages

    // Bot owner retains exact filterId and filterName, and authorOwnerUserId is not echoed.
    expect(owned).not.toHaveProperty("authorOwnerUserId")
    expect(owned!.embeds).toEqual([otherEmbed, piiEmbed])

    // Non-owner gets stripped spans (start/end only) and malformed pii_redactions dropped fail-closed.
    expect(otherOwner).not.toHaveProperty("authorOwnerUserId")
    expect(otherOwner!.embeds).toEqual([
      otherEmbed,
      { kind: "pii_redactions", spans: [{ start: 6, end: 9 }] },
    ])

    // Missing / null authorOwnerUserId fails closed and strips filter metadata.
    expect(missingOwner).not.toHaveProperty("authorOwnerUserId")
    expect(missingOwner!.embeds).toEqual([
      { kind: "pii_redactions", spans: [{ start: 6, end: 9 }] },
    ])

    // firstMessages only exposes { channelId, content } and never leaks embeds.
    expect(json.firstMessages).toEqual([{ channelId: "thread_1", content: "Reply ***" }])
  })
})

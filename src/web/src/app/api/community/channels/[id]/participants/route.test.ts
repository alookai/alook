import { currentCommunityEventFixture } from "@/test/community-resource-fixtures"
import { createJsonRequest } from "@/test/api-route-harness"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { decodeCommunityBrowserEvent } from "@alook/shared"

const {
  mockResolveChannelAccessContext,
  mockIsChannelActiveParticipant,
  mockListThreadParticipants,
  mockAddThreadParticipant,
  mockResolveChannelContentRecipientUserIds,
  mockResolveScopeMemberUserIds,
  mockBroadcastToUserSafe,
  mockFanOutToUsers,
} = vi.hoisted(() => ({
  mockResolveChannelAccessContext: vi.fn(),
  mockIsChannelActiveParticipant: vi.fn(),
  mockListThreadParticipants: vi.fn(),
  mockAddThreadParticipant: vi.fn(),
  mockResolveChannelContentRecipientUserIds: vi.fn(),
  mockResolveScopeMemberUserIds: vi.fn(),
  mockBroadcastToUserSafe: vi.fn(),
  mockFanOutToUsers: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())
vi.mock("@/lib/community/server/fanout.server", () => ({ broadcastToUserSafe: mockBroadcastToUserSafe, fanOutToUsers: mockFanOutToUsers }))
vi.mock("@alook/shared", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityChannel: { resolveChannelAccessContext: mockResolveChannelAccessContext, isChannelActiveParticipant: mockIsChannelActiveParticipant },
  communityMembersResolver: { resolveChannelContentRecipientUserIds: mockResolveChannelContentRecipientUserIds, resolveScopeMemberUserIds: mockResolveScopeMemberUserIds },
  communityThread: { listThreadParticipants: mockListThreadParticipants, addThreadParticipant: mockAddThreadParticipant },
}))

import { POST } from "./route"

const ctx = { params: { id: "t1" } } as any
const postReq = (body: unknown) => createJsonRequest("/api/community/channels/t1/participants", "POST", body)

// A thread the caller (u1) created, under parent channel c1.
function threadCtx(over: Record<string, unknown> = {}) {
  return {
    channel: { id: "t1", serverId: "s1", type: "thread", parentChannelId: "c1", parentMessageId: "m1", creatorId: "u1" },
    anchor: { id: "c1", serverId: "s1", parentChannelId: null, creatorId: "u1" },
    role: "member", isPrivate: true, isChannelMember: true, isCreator: true,
    ...over,
  }
}

// GET (participant-list read) was retired — the unified `/members` endpoint now
// serves the notify set. Only the POST write remains on this route.

describe("POST /channels/[id]/participants", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveChannelAccessContext.mockResolvedValue(threadCtx())
    // Single-user parent-channel active participant check.
    mockIsChannelActiveParticipant.mockResolvedValue(true)
    mockAddThreadParticipant.mockResolvedValue({ id: "tp1" })
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["u1", "u2", "u3"])
  })

  it("any participant adds a parent-channel member as a participant without materializing the full parent roster", async () => {
    const res = await POST(postReq({ userId: "u2" }), ctx)
    expect(res.status).toBe(201)
    expect(mockIsChannelActiveParticipant).toHaveBeenCalledWith(expect.anything(), "c1", "u2")
    expect(mockResolveScopeMemberUserIds).not.toHaveBeenCalled()
    expect(mockFanOutToUsers).toHaveBeenCalledTimes(1)
    const [recipients, event] = mockFanOutToUsers.mock.calls[0]!
    expect(recipients).toEqual(["u1", "u2", "u3"])
    expect(Object.keys(event).sort()).toEqual(["channelId", "present", "relation", "serverId", "type", "userId"])
    expect(decodeCommunityBrowserEvent(currentCommunityEventFixture(event)).ok).toBe(true)
    expect(mockAddThreadParticipant).toHaveBeenCalledWith(expect.anything(), {
      threadChannelId: "t1", userId: "u2", source: "added",
    })
    expect(event).toMatchObject({
      type: "community:channel.membership.change", relation: "notify", present: true,
      userId: "u2",
    })
  })

  it("a non-creator participant can still add (no creator gate)", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(threadCtx({ isCreator: false }))
    const res = await POST(postReq({ userId: "u2" }), ctx)
    expect(res.status).toBe(201)
    expect(mockAddThreadParticipant).toHaveBeenCalled()
  })

  it("rejects adding someone not in the parent channel audience (400)", async () => {
    mockIsChannelActiveParticipant.mockResolvedValue(false) // u2 cannot participate in parent
    const res = await POST(postReq({ userId: "u2" }), ctx)
    expect(res.status).toBe(400)
    expect(mockAddThreadParticipant).not.toHaveBeenCalled()
  })

  it("400 when the channel is not a thread", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(threadCtx({ channel: { id: "c1", serverId: "s1", type: "text", parentChannelId: null, parentMessageId: null, creatorId: "u1" } }))
    const res = await POST(postReq({ userId: "u2" }), ctx)
    expect(res.status).toBe(400)
  })
})

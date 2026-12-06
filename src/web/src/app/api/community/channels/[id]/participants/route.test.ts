import { currentCommunityEventFixture } from "@/test/community-resource-fixtures"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"
import { decodeCommunityBrowserEvent } from "@alook/shared"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })),
}))

const mockResolveChannelAccessContext = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockListThreadParticipants = vi.fn()
const mockAddThreadParticipant = vi.fn()
const mockResolveChannelContentRecipientUserIds = vi.fn()
const mockResolveScopeMemberUserIds = vi.fn()
const mockBroadcastToUserSafe = vi.fn()
const mockFanOutToUsers = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityChannel: {
        resolveChannelAccessContext: (...a: unknown[]) => mockResolveChannelAccessContext(...a),
        getChannelForMember: (...a: unknown[]) => mockGetChannelForMember(...a),
      },
      communityMembersResolver: {
        resolveChannelContentRecipientUserIds: (...a: unknown[]) => mockResolveChannelContentRecipientUserIds(...a),
        resolveScopeMemberUserIds: (...a: unknown[]) => mockResolveScopeMemberUserIds(...a),
      },
      communityThread: {
        listThreadParticipants: (...a: unknown[]) => mockListThreadParticipants(...a),
        addThreadParticipant: (...a: unknown[]) => mockAddThreadParticipant(...a),
      },
    },
  }
})

vi.mock("@/lib/community/fanout", () => ({
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
  fanOutToUsers: (...a: unknown[]) => mockFanOutToUsers(...a),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: any) => {

    return ({ context: { env: { DB: {} }, userId: "u1", email: "u@t.com" } })
  } },
}))

vi.mock("@/lib/middleware/helpers", () => {
  const { NextResponse } = require("next/server")
  return {
    writeJSON: (data: unknown, status = 200) => NextResponse.json(data, { status }),
    writeError: (message: string, status: number) => NextResponse.json({ error: message }, { status }),
  }
})

import { POST } from "./route"

const ctx = { params: { id: "t1" } } as any
function postReq(body: unknown) {
  return new NextRequest("http://localhost/api/community/channels/t1/participants", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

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
    // Single-user parent-channel access check.
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text" })
    mockAddThreadParticipant.mockResolvedValue({ id: "tp1" })
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["u1", "u2", "u3"])
  })

  it("any participant adds a parent-channel member as a participant without materializing the full parent roster", async () => {
    const res = await POST(postReq({ userId: "u2" }), ctx)
    expect(res.status).toBe(201)
    expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "c1", "u2")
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
    mockGetChannelForMember.mockResolvedValue(null) // u2 cannot access parent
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

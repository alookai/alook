import { describe, it, expect, vi, beforeEach } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const { mockGetMember, mockGetServer, mockCreateInvite, mockFanOut } = vi.hoisted(() => ({
  mockGetMember: vi.fn(),
  mockGetServer: vi.fn(),
  mockCreateInvite: vi.fn(),
  mockFanOut: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())
vi.mock("@/lib/community/server/fanout.server", () => ({ fanOutToServerMembers: mockFanOut }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMember: { getMember: mockGetMember },
  communityServer: { getServer: mockGetServer },
  communityInvite: { createInvite: mockCreateInvite },
}))

import { POST } from "./route"

const postReq = (body: unknown = {}) => createJsonRequest("/api/community/servers/s1/invites", "POST", body)
const ctx = { params: { id: "s1" } } as any

describe("POST /api/community/servers/[id]/invites", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Admin caller by default.
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u1", role: "admin" })
    mockGetServer.mockResolvedValue({
      id: "s1",
      invitePolicy: "everyone",
      privateChannelCreatePolicy: "everyone",
      defaultNotificationLevel: "all",
    })
    mockCreateInvite.mockResolvedValue({
      id: "inv_1",
      token: "tok_1",
      maxUses: null,
      uses: 0,
      expiresAt: null,
      createdAt: "2026-07-02T00:00:00.000Z",
    })
    mockFanOut.mockResolvedValue(undefined)
  })

  it("returns 201 with the invite", async () => {
    const res = await POST(postReq({}), ctx)

    expect(res.status).toBe(201)
    const body = (await res.json()) as { invite: { id: string } }
    expect(body.invite.id).toBe("inv_1")
    expect(mockCreateInvite).toHaveBeenCalledWith(expect.anything(), {
      serverId: "s1",
      createdBy: "u1",
      maxUses: undefined,
      expiresAt: undefined,
      maxActive: 50,
    })

  })

  it("returns 409 when the atomic insert reports the active invite cap", async () => {
    mockCreateInvite.mockResolvedValue(null)

    const res = await POST(postReq({}), ctx)

    expect(res.status).toBe(409)
    expect(mockFanOut).not.toHaveBeenCalled()
  })

  it("still returns 201 when fan-out rejects (route calls helper without await/.catch)", async () => {
    // The fan-out helper's contract is to never reject; but even if it did,
    // the route treats it as fire-and-forget so the response is unaffected.
    mockFanOut.mockRejectedValue(new Error("ws-do down"))

    const res = await POST(postReq({}), ctx)
    expect(res.status).toBe(201)
  })
})

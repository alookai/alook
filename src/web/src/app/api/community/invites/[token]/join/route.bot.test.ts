import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: { DB: {} } })),
}))
vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))

// Under the unified actor, a request with NO `crk_` bearer falls through to the
// human withAuth path. Mock Better-Auth to resolve "no session" so a no-auth
// request yields the human-path 401 ("unauthorized") — the real unified-actor
// contract — instead of a 503 from unmocked session validation.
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
const mockGetInviteByToken = vi.fn()
const mockUseInvite = vi.fn()
const mockFindBannedUserIdInServer = vi.fn()
const mockGetServer = vi.fn()
const mockFanOutToServerMembers = vi.fn()
const mockBroadcastToUserSafe = vi.fn()

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMachine: { findActiveAgentRunnerKeyByBearer: (...a: unknown[]) => mockFindActiveAgentRunnerKeyByBearer(...a), isBotOnline: vi.fn(async () => true) },
  user: { getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a) },
  communityBot: { getBotBinding: (...a: unknown[]) => mockGetBotBinding(...a) },
  communityInvite: { getInviteByToken: (...a: unknown[]) => mockGetInviteByToken(...a), useInvite: (...a: unknown[]) => mockUseInvite(...a) },
  communityBan: { findBannedUserIdInServer: (...a: unknown[]) => mockFindBannedUserIdInServer(...a) },
  communityServer: { getServer: (...a: unknown[]) => mockGetServer(...a) },
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToServerMembers: (...a: unknown[]) => mockFanOutToServerMembers(...a),
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
}))

import { POST } from "./route"
import { isUniqueConstraintError } from "@alook/shared"

// Bot-path coverage for the UNIFIED join route (folded from /agent/joinServer,
// plan §9 phase 4/5). The token is a ROUTE PARAM now (`[token]`), not a body
// field — the invite body carried it on the old flat /agent route; here it
// rides `ctx.params.token`. A `crk_` bearer drives communityActorPolicy's bot
// path (same resolveBotActor query mocks as before). The human path is covered
// by the sibling route.test.ts.
const TOKEN = "tok_abc"
function req(token: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://localhost/api/community/invites/${token}/join`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(new Headers(headers).has("Authorization") ? {} : { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }), ...headers },
  })
}
const params = (token: string) => ({ params: Promise.resolve({ token }) })

describe("POST /api/community/invites/[token]/join — bot path", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({ userId: "owner_1", machineId: "m_1", agentId: "bot_1", botUser: { isBot: true, deletedAt: null }, binding: { machineId: "m_1", isActive: true } })
    mockGetUserInternal.mockResolvedValue({ isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", runtime: "claude", isActive: true })
    mockFindBannedUserIdInServer.mockResolvedValue(null)
  })

  it("401 without Authorization", async () => {
    const res = await POST(req(TOKEN), params(TOKEN))
    expect(res.status).toBe(401)
    expect(mockGetInviteByToken).not.toHaveBeenCalled()
  })

  it("400 'Invalid or expired invite' for an unknown token", async () => {
    mockGetInviteByToken.mockResolvedValue(null)
    const res = await POST(req("tok_unknown", { Authorization: "Bearer crk_abc" }), params("tok_unknown"))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe("Invalid or expired invite")
    expect(mockUseInvite).not.toHaveBeenCalled()
  })

  it("400 'Invalid or expired invite' (NOT a 403) when invite.createdBy is null", async () => {
    mockGetInviteByToken.mockResolvedValue({ id: "inv_1", serverId: "srv_1", createdBy: null })
    const res = await POST(req(TOKEN, { Authorization: "Bearer crk_abc" }), params(TOKEN))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe("Invalid or expired invite")
    expect(mockUseInvite).not.toHaveBeenCalled()
  })

  it("403 with hint when invite.createdBy is a real, different user id than ctx.ownerUserId", async () => {
    mockGetInviteByToken.mockResolvedValue({ id: "inv_1", serverId: "srv_1", createdBy: "stranger_1" })
    const res = await POST(req(TOKEN, { Authorization: "Bearer crk_abc" }), params(TOKEN))
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toContain("not created by your owner")
    expect(body.hint).toBe("Ask your owner to send an invite link they created themselves.")
    expect(mockUseInvite).not.toHaveBeenCalled()
  })

  it("403 without burning the invite when the bot or its owner is banned", async () => {
    mockGetInviteByToken.mockResolvedValue({ id: "inv_1", serverId: "srv_1", createdBy: "owner_1" })
    mockFindBannedUserIdInServer.mockResolvedValue("owner_1")
    const res = await POST(req(TOKEN, { Authorization: "Bearer crk_abc" }), params(TOKEN))
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe("Your owner is banned from this server")
    expect(mockFindBannedUserIdInServer).toHaveBeenCalledWith(expect.anything(), "srv_1", "bot_1", "owner_1")
    expect(mockUseInvite).not.toHaveBeenCalled()
  })

  it("400 'Already a member' on a unique-constraint re-join", async () => {
    mockGetInviteByToken.mockResolvedValue({ id: "inv_1", serverId: "srv_1", createdBy: "owner_1" })
    mockUseInvite.mockRejectedValue(new Error("UNIQUE constraint failed"))
    const res = await POST(req(TOKEN, { Authorization: "Bearer crk_abc" }), params(TOKEN))
    // Guard the test against the mocked isUniqueConstraintError predicate diverging silently.
    expect(isUniqueConstraintError(new Error("UNIQUE constraint failed"))).toBe(true)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe("Already a member")
  })

  it("returns the server superset and includes the bot's browser connections in server fan-out", async () => {
    mockGetInviteByToken.mockResolvedValue({ id: "inv_1", serverId: "srv_1", createdBy: "owner_1" })
    mockUseInvite.mockResolvedValue({
      invite: { id: "inv_1", serverId: "srv_1" },
      member: { id: "mem_1", userId: "bot_1", role: "member", nickname: null, userName: "bot", userImage: null, discriminator: "1234", joinedAt: "2026-01-01" },
    })
    mockGetServer.mockResolvedValue({ id: "srv_1", name: "Design Studio", discriminator: "0042" })

    const res = await POST(req(TOKEN, { Authorization: "Bearer crk_abc" }), params(TOKEN))
    expect(res.status).toBe(200)
    // The route superset includes the discriminator; the daemon projects
    // `server` to the canonical handle while serverId/member stay route-local.
    const body = await res.json()
    expect(body.server).toEqual({ id: "srv_1", name: "Design Studio", discriminator: "0042" })
    expect(body.serverId).toBe("srv_1")

    expect(mockFanOutToServerMembers).toHaveBeenCalledWith(
      "srv_1",
      expect.objectContaining({ serverId: "srv_1" }),
    )
    // The bot's owner isn't necessarily a server member, so the fan-out
    // above can't reach them. The route must ALSO notify the owner
    // directly so their bot-list / server-rail updates without a hard
    // refresh — regression guard for review finding #7.
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith(
      "owner_1",
      expect.objectContaining({ serverId: "srv_1" }),
    )
  })
})

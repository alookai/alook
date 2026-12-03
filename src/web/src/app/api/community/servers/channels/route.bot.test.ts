import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: { DB: {} } })),
}))
vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))
// Unified actor: a request with no `crk_` bearer falls through to the human
// withAuth path. Mock Better-Auth to resolve "no session" so a no-auth request
// yields the human-path 401 — but this route's human arm returns a lean 404
// (no all-servers human DTO), so the no-crk_ case here lands on that.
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
const mockListUserServers = vi.fn()
const mockListChannelsForMember = vi.fn()
const mockListCategoriesByServer = vi.fn()
const mockListGroupDMs = vi.fn()

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityMachine: { findActiveAgentRunnerKeyByBearer: (...a: unknown[]) => mockFindActiveAgentRunnerKeyByBearer(...a) },
      user: { getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a) },
      communityBot: { getBotBinding: (...a: unknown[]) => mockGetBotBinding(...a) },
      communityServer: { listUserServers: (...a: unknown[]) => mockListUserServers(...a) },
      communityChannel: { listChannelsForMember: (...a: unknown[]) => mockListChannelsForMember(...a) },
      communityCategory: { listCategoriesByServer: (...a: unknown[]) => mockListCategoriesByServer(...a) },
      communityGroupDm: { listGroupDMs: (...a: unknown[]) => mockListGroupDMs(...a) },
    },
  }
})

import { GET } from "./route"

function req(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/community/servers/channels", {
    method: "GET",
    headers: { ...(new Headers(headers).has("Authorization") ? {} : { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }), ...headers },
  })
}

// The all-servers channel list: GET servers/channels (collection level). Folds
// the flat `listChannels` verb's no-`--server` mode — fan out across every
// server the bot is in, concatenate groups in listUserServers order.
describe("GET /api/community/servers/channels — bot arm (folds listChannels all-servers)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({ userId: "owner_1", machineId: "m_1", agentId: "bot_1" })
    mockGetUserInternal.mockResolvedValue({ isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", runtime: "claude", isActive: true })
    mockListCategoriesByServer.mockResolvedValue([])
    mockListGroupDMs.mockResolvedValue([])
  })

  it("401 without Authorization (falls to human arm, no session)", async () => {
    const res = await GET(req())
    expect(res.status).toBe(401)
    expect(mockListUserServers).not.toHaveBeenCalled()
  })

  it("concatenates groups across every server the bot is in", async () => {
    mockListUserServers.mockResolvedValue([{ id: "srv_1", name: "studio", discriminator: "0042" }, { id: "srv_2", name: "lounge", discriminator: "0042" }])
    mockListChannelsForMember.mockImplementation((_db: unknown, serverId: string) =>
      Promise.resolve(
        serverId === "srv_1"
          ? [{ id: "ch_1", serverId: "srv_1", name: "general", type: "text", categoryId: null }]
          : [{ id: "ch_2", serverId: "srv_2", name: "random", type: "text", categoryId: null }]
      )
    )
    const res = await GET(req({ Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      groups: [
        {
          category: null,
          channels: [{ ref: "/studio#0042/general", name: "general", type: "text", visibility: "public" }],
        },
        {
          category: null,
          channels: [{ ref: "/lounge#0042/random", name: "random", type: "text", visibility: "public" }],
        },
      ],
    })
    expect(mockListUserServers).toHaveBeenCalledTimes(1)
  })

  it("includes server metadata even with no visible channels and blocks owner exit", async () => {
    mockListUserServers.mockResolvedValue([{ id: "srv_1", name: "studio", discriminator: "0042", role: "owner", icon: null }])
    mockListChannelsForMember.mockResolvedValue([])
    const res = await GET(req({ Authorization: "Bearer crk_abc" }))
    expect(await res.json()).toEqual({ groups: [], servers: [{ id: "srv_1", name: "studio", handle: "studio#0042", icon: null, canLeave: false }] })
  })

  it("bot in zero servers → { groups: [] }", async () => {
    mockListUserServers.mockResolvedValue([])
    const res = await GET(req({ Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ groups: [], servers: [] })
    expect(mockListChannelsForMember).not.toHaveBeenCalled()
  })

  it("includes temporary group chats (group_dm) alongside server channels with id, ref, display fallback, and memberCount", async () => {
    mockListUserServers.mockResolvedValue([{ id: "srv_1", name: "studio", discriminator: "0042", role: "member", icon: null }])
    mockListChannelsForMember.mockResolvedValue([{ id: "ch_1", serverId: "srv_1", name: "general", type: "text", categoryId: null }])
    mockListGroupDMs.mockResolvedValue([
      {
        id: "ab12cd34",
        channel: { id: "ab12cd34", name: "Launch Crew", type: "group_dm" },
        memberCount: 3,
        memberPreviews: [{ name: "Alice" }, { name: "Bob" }, { name: "Bot" }],
      },
      {
        id: "ef56gh78",
        channel: { id: "ef56gh78", name: null, type: "group_dm" },
        memberCount: 2,
        memberPreviews: [{ name: "Alice" }, { name: "Bot" }],
      },
    ])
    const res = await GET(req({ Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      groups: [
        {
          category: null,
          channels: [{ id: "ch_1", ref: "/studio#0042/general", name: "general", type: "text", visibility: "public" }],
        },
        {
          category: null,
          channels: [
            { id: "ab12cd34", ref: "/.group/ab12cd34", name: "Launch Crew", type: "group_dm", visibility: "private", memberCount: 3 },
            { id: "ef56gh78", ref: "/.group/ef56gh78", name: "Alice, Bot", type: "group_dm", visibility: "private", memberCount: 2 },
          ],
        },
      ],
      servers: [{ id: "srv_1", name: "studio", handle: "studio#0042", icon: null, canLeave: true }],
    })
  })

  it("bot in zero servers but in a temporary group chat still returns the group_dm group", async () => {
    mockListUserServers.mockResolvedValue([])
    mockListGroupDMs.mockResolvedValue([
      {
        id: "ab12cd34",
        channel: { id: "ab12cd34", name: "Solo Group", type: "group_dm" },
        memberCount: 2,
        memberPreviews: [{ name: "Alice" }, { name: "Bot" }],
      },
    ])
    const res = await GET(req({ Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      groups: [
        {
          category: null,
          channels: [{ id: "ab12cd34", ref: "/.group/ab12cd34", name: "Solo Group", type: "group_dm", visibility: "private", memberCount: 2 }],
        },
      ],
      servers: [],
    })
  })
})

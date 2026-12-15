import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockGetDb = vi.fn((..._args: unknown[]) => ({ kind: "read-db" }))
const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockListUserServers = vi.fn()
const mockListChannelsForMember = vi.fn()
const mockListCategoriesByServer = vi.fn()
const mockListGroupDMs = vi.fn()

vi.mock("../services/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        listUserServers: (...args: unknown[]) => mockListUserServers(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listChannelsForMember: (...args: unknown[]) => mockListChannelsForMember(...args),
        listServerChannelsForViewerBatch: async (db: unknown, serverIds: readonly string[], userId: string) => {
          const out = new Map<string, unknown[]>()
          for (const srvId of serverIds) out.set(srvId, await mockListChannelsForMember(db, srvId, userId))
          return out
        },
      },
      communityCategory: {
        ...actual.queries.communityCategory,
        listCategoriesByServer: (...args: unknown[]) => mockListCategoriesByServer(...args),
        listCategoriesByServers: async (db: unknown, serverIds: readonly string[]) => {
          const out = new Map<string, unknown[]>()
          for (const srvId of serverIds) out.set(srvId, await mockListCategoriesByServer(db, srvId))
          return out
        },
      },
      communityGroupDm: {
        ...actual.queries.communityGroupDm,
        listGroupDMs: (...args: unknown[]) => mockListGroupDMs(...args),
      },
    },
  }
})

import { app } from "../app"

const SECRET = "servers-channels-test-secret"
const testEnv = { DB: {} as D1Database, BETTER_AUTH_SECRET: SECRET } as ApiEnv

function humanCookie(token = "tok_sc"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

describe("GET /api/community/servers/channels", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "human_1",
      email: "human@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockListCategoriesByServer.mockResolvedValue([])
    mockListGroupDMs.mockResolvedValue([])
  })

  it("returns 401 when unauthenticated and 404 for human callers without bot delegation", async () => {
    const unauth = await app.request(
      "https://alook.ai/api/community/servers/channels",
      { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      testEnv,
    )
    expect(unauth.status).toBe(401)

    const humanRes = await app.request(
      "https://alook.ai/api/community/servers/channels",
      {
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          Cookie: humanCookie(),
        },
      },
      testEnv,
    )
    expect(humanRes.status).toBe(404)
    expect(mockListUserServers).not.toHaveBeenCalled()
  })

  it("aggregates server channels, group DMs, and server metadata for Bearer crk_ bots without requiring contract header", async () => {
    mockListUserServers.mockResolvedValue([
      { id: "srv_1", name: "studio", discriminator: "0042", role: "member", icon: "v1" },
      { id: "srv_2", name: "lounge", discriminator: "0042", role: "owner", icon: null },
    ])
    mockListChannelsForMember.mockImplementation((_db: unknown, serverId: string) =>
      Promise.resolve(
        serverId === "srv_1"
          ? [{ id: "ch_1", serverId: "srv_1", name: "general", type: "text", categoryId: null }]
          : [],
      ),
    )
    mockListGroupDMs.mockResolvedValue([
      {
        id: "ab12cd34",
        channel: { id: "ab12cd34", name: "Launch Crew", type: "group_dm" },
        memberCount: 3,
        memberPreviews: [{ name: "Alice" }, { name: "Bob" }, { name: "Bot" }],
      },
    ])

    const res = await app.request(
      "https://alook.ai/api/community/servers/channels",
      { headers: { Authorization: "Bearer crk_abc" } },
      testEnv,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    await expect(res.json()).resolves.toEqual({
      groups: [
        {
          category: null,
          channels: [{
            id: "ch_1",
            ref: "/studio#0042/general",
            name: "general",
            type: "text",
            visibility: "public",
          }],
        },
        {
          category: null,
          channels: [{
            id: "ab12cd34",
            ref: "/.group/ab12cd34",
            name: "Launch Crew",
            type: "group_dm",
            visibility: "private",
            memberCount: 3,
          }],
        },
      ],
      servers: [
        {
          id: "srv_1",
          name: "studio",
          handle: "studio#0042",
          icon: "/api/community/servers/srv_1/icon?v=v1",
          canLeave: true,
        },
        {
          id: "srv_2",
          name: "lounge",
          handle: "lounge#0042",
          icon: null,
          canLeave: false,
        },
      ],
    })
    expect(mockGetDb).toHaveBeenCalledOnce()
  })

  it("allows inactive bots via runner key and via human X-Alook-Bot-Actor delegation", async () => {
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: false },
    })
    mockListUserServers.mockResolvedValue([])

    const runnerRes = await app.request(
      "https://alook.ai/api/community/servers/channels",
      { headers: { Authorization: "Bearer crk_inactive" } },
      testEnv,
    )
    expect(runnerRes.status).toBe(200)
    await expect(runnerRes.json()).resolves.toEqual({ groups: [], servers: [] })

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_2", machineId: "m_1", isActive: false })
    const delegatedRes = await app.request(
      "https://alook.ai/api/community/servers/channels",
      {
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          Cookie: humanCookie(),
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot_2",
        },
      },
      testEnv,
    )
    expect(delegatedRes.status).toBe(200)
    await expect(delegatedRes.json()).resolves.toEqual({ groups: [], servers: [] })
  })
})

import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mockSharedDbQueries } from "./route-test-helpers"
import type { ApiEnv } from "../types"

const mockGetDb = vi.fn((..._args: unknown[]) => ({ kind: "read-db" }))

vi.mock("../services/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
  },
  communityServer: {
    listUserServers: vi.fn(),
  },
  communityChannel: {
    listChannelsForMember: vi.fn(),
    listServerChannelsForViewerBatch: async (db: unknown, serverIds: readonly string[], userId: string) => {
      const out = new Map<string, unknown[]>()
      for (const srvId of serverIds) out.set(srvId, await q.communityChannel.listChannelsForMember(db, srvId, userId))
      return out
    },
  },
  communityCategory: {
    listCategoriesByServer: vi.fn(),
    listCategoriesByServers: async (db: unknown, serverIds: readonly string[]) => {
      const out = new Map<string, unknown[]>()
      for (const srvId of serverIds) out.set(srvId, await q.communityCategory.listCategoriesByServer(db, srvId))
      return out
    },
  },
  communityGroupDm: {
    listGroupDMs: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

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
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.session.getSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "human_1",
      email: "human@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    q.communityCategory.listCategoriesByServer.mockResolvedValue([])
    q.communityGroupDm.listGroupDMs.mockResolvedValue([])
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
    expect(q.communityServer.listUserServers).not.toHaveBeenCalled()
  })

  it("aggregates server channels, group DMs, and server metadata for Bearer crk_ bots without requiring contract header", async () => {
    q.communityServer.listUserServers.mockResolvedValue([
      { id: "srv_1", name: "studio", discriminator: "0042", role: "member", icon: "v1" },
      { id: "srv_2", name: "lounge", discriminator: "0042", role: "owner", icon: null },
    ])
    q.communityChannel.listChannelsForMember.mockImplementation((_db: unknown, serverId: string) =>
      Promise.resolve(
        serverId === "srv_1"
          ? [{ id: "ch_1", serverId: "srv_1", name: "general", type: "text", categoryId: null }]
          : [],
      ),
    )
    q.communityGroupDm.listGroupDMs.mockResolvedValue([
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
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: false },
    })
    q.communityServer.listUserServers.mockResolvedValue([])

    const runnerRes = await app.request(
      "https://alook.ai/api/community/servers/channels",
      { headers: { Authorization: "Bearer crk_inactive" } },
      testEnv,
    )
    expect(runnerRes.status).toBe(200)
    await expect(runnerRes.json()).resolves.toEqual({ groups: [], servers: [] })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_2", machineId: "m_1", isActive: false })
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

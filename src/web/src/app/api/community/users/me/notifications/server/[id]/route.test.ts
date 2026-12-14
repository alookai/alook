import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const actorState = vi.hoisted(() => ({
  actor: { kind: "human" as "human" | "bot", userId: "user_1" },
}))
const requireServerMember = vi.fn()
const setServerLevel = vi.fn()
const removeServerOverride = vi.fn()
const broadcastToUserSafe = vi.fn()
const resolveServerByNameForMember = vi.fn()
const loadUserNotificationSettingLookup = vi.fn()

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: (...args: unknown[]) => broadcastToUserSafe(...args),
}))
vi.mock("@/lib/community/server/permissions.server", () => ({
  requireServerMember: (...args: unknown[]) => requireServerMember(...args),
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityNotificationSetting: {
    setServerLevel: (...args: unknown[]) => setServerLevel(...args),
    removeServerOverride: (...args: unknown[]) => removeServerOverride(...args),
  },
  communityServer: {
    resolveServerByNameForMember: (...args: unknown[]) => resolveServerByNameForMember(...args),
  },
  communityNotificationEligibility: {
    loadUserNotificationSettingLookup: (...args: unknown[]) => loadUserNotificationSettingLookup(...args),
  },
}))
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({ context: { env: { DB: {} }, actor: actorState.actor } }),
  }),
}))

import { DELETE, PUT } from "./route"

describe("server notification settings for humans and bots", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    actorState.actor = { kind: "human", userId: "user_1" }
    requireServerMember.mockResolvedValue({ ok: true, value: { id: "member_1" } })
    setServerLevel.mockResolvedValue({
      setting: { level: "nothing" },
      readStateRevision: 7,
    })
    removeServerOverride.mockResolvedValue({
      setting: { level: "nothing" },
      readStateRevision: 8,
    })
    broadcastToUserSafe.mockResolvedValue(undefined)
    resolveServerByNameForMember.mockResolvedValue([{ id: "server_1", name: "Studio", discriminator: "0042" }])
    loadUserNotificationSettingLookup.mockResolvedValue({
      byChannelId: new Map(),
      byServerId: new Map([["server_1", "nothing"]]),
      serverDefaultByServerId: new Map([["server_1", "mentions"]]),
    })
  })

  it("writes the human policy and broadcasts its committed revision", async () => {
    const response = await PUT(new NextRequest("http://local", {
      method: "PUT",
      body: JSON.stringify({ level: "nothing" }),
    }), { params: { id: "server_1" } } as any)

    expect(response.status).toBe(200)
    expect(setServerLevel).toHaveBeenCalledWith({}, {
      userId: "user_1",
      serverId: "server_1",
      level: "nothing",
      actorKind: "human",
    })
    expect(broadcastToUserSafe).toHaveBeenCalledWith("user_1", {
      type: "community:inbox.changed",
      revision: 7,
      inboxChanged: true,
      reason: "notification_policy",
    })
  })

  it("allows bots to PUT and DELETE by handle placeholder without human revision broadcast, and rejects raw ids", async () => {
    actorState.actor = { kind: "bot", userId: "bot_1" }

    const rawIdRes = await PUT(
      new NextRequest("http://local/api/community/users/me/notifications/server/server_1", {
        method: "PUT",
        body: JSON.stringify({ level: "nothing" }),
      }),
      { params: { id: "server_1" } } as any,
    )
    expect(rawIdRes.status).toBe(403)

    const putRes = await PUT(
      new NextRequest("http://local/api/community/users/me/notifications/server/resolve?server=Studio%230042", {
        method: "PUT",
        body: JSON.stringify({ level: "nothing" }),
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(putRes.status).toBe(200)
    expect(await putRes.json()).toEqual({
      target: "/Studio#0042",
      scope: "server",
      override: "nothing",
      effective: "nothing",
      serverDefault: "mentions",
    })
    expect(setServerLevel).toHaveBeenCalledWith({}, {
      userId: "bot_1",
      serverId: "server_1",
      level: "nothing",
      actorKind: "bot",
    })
    expect(broadcastToUserSafe).not.toHaveBeenCalled()

    loadUserNotificationSettingLookup.mockResolvedValue({
      byChannelId: new Map(),
      byServerId: new Map(),
      serverDefaultByServerId: new Map([["server_1", "mentions"]]),
    })

    const delRes = await DELETE(
      new NextRequest("http://local/api/community/users/me/notifications/server/resolve?server=Studio%230042", {
        method: "DELETE",
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(delRes.status).toBe(200)
    expect(await delRes.json()).toEqual({
      target: "/Studio#0042",
      scope: "server",
      override: null,
      effective: "mentions",
      serverDefault: "mentions",
    })
    expect(broadcastToUserSafe).not.toHaveBeenCalled()
  })
})

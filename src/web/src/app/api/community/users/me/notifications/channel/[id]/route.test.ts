import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const actorState = vi.hoisted(() => ({
  actor: { kind: "human" as "human" | "bot", userId: "user_1" },
}))
const requireMessageSurfaceAccess = vi.fn()
const setChannelLevel = vi.fn()
const removeChannelOverride = vi.fn()
const broadcastToUserSafe = vi.fn()
const resolveTargetForMember = vi.fn()
const loadUserNotificationSettingLookup = vi.fn()
const resolveEffectiveNotificationLevel = vi.fn()

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: (...args: unknown[]) => broadcastToUserSafe(...args),
}))
vi.mock("@/lib/community/server/permissions.server", () => ({
  requireMessageSurfaceAccess: (...args: unknown[]) => requireMessageSurfaceAccess(...args),
}))
vi.mock("@/lib/community/server/resolve-ref.server", () => ({
  resolveTargetForMember: (...args: unknown[]) => resolveTargetForMember(...args),
  resolveErrorResponse: (res: { error: number; message: string }) =>
    Response.json({ error: res.message }, { status: res.error }),
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityNotificationSetting: {
    setChannelLevel: (...args: unknown[]) => setChannelLevel(...args),
    removeChannelOverride: (...args: unknown[]) => removeChannelOverride(...args),
  },
  communityNotificationEligibility: {
    loadUserNotificationSettingLookup: (...args: unknown[]) => loadUserNotificationSettingLookup(...args),
    resolveEffectiveNotificationLevel: (...args: unknown[]) => resolveEffectiveNotificationLevel(...args),
  },
}))
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({ context: { env: { DB: {} }, actor: actorState.actor } }),
  }),
}))

import { DELETE, PUT } from "./route"

describe("channel notification settings for humans and bots", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    actorState.actor = { kind: "human", userId: "user_1" }
    requireMessageSurfaceAccess.mockResolvedValue({
      ok: true,
      value: { surface: "dm", channel: { id: "dm_1", serverId: null, parentChannelId: null } },
    })
    setChannelLevel.mockResolvedValue({
      setting: { level: "mentions" },
      readStateRevision: 2,
    })
    broadcastToUserSafe.mockResolvedValue(undefined)
    removeChannelOverride.mockResolvedValue({
      setting: null,
      readStateRevision: 3,
    })
    resolveTargetForMember.mockResolvedValue({ kind: "channel", channelId: "ch_1" })
    loadUserNotificationSettingLookup.mockResolvedValue({
      byChannelId: new Map([["ch_1", "mentions"]]),
      byServerId: new Map(),
      serverDefaultByServerId: new Map([["srv_1", "all"]]),
    })
    resolveEffectiveNotificationLevel.mockReturnValue("mentions")
  })

  it("uses the unified message-surface gate so DM block and participant checks apply for humans", async () => {
    const request = new NextRequest("http://local", {
      method: "PUT",
      body: JSON.stringify({ level: "mentions" }),
    })
    const response = await PUT(request, { params: { id: "dm_1" } } as any)
    expect(response.status).toBe(200)
    expect(requireMessageSurfaceAccess).toHaveBeenCalledWith({}, "dm_1", "user_1")
    expect(setChannelLevel).toHaveBeenCalledWith({}, {
      userId: "user_1", channelId: "dm_1", level: "mentions", actorKind: "human",
    })
    expect(broadcastToUserSafe).toHaveBeenCalledWith("user_1", {
      type: "community:inbox.changed",
      revision: 2,
      inboxChanged: true,
      reason: "notification_policy",
    })
  })

  it("removes a human override through the same gate and broadcasts its revision", async () => {
    const response = await DELETE(
      new NextRequest("http://local", { method: "DELETE" }),
      { params: { id: "dm_1" } } as any,
    )

    expect(response.status).toBe(204)
    expect(removeChannelOverride).toHaveBeenCalledWith({}, {
      userId: "user_1",
      channelId: "dm_1",
      actorKind: "human",
    })
    expect(broadcastToUserSafe).toHaveBeenCalledWith("user_1", {
      type: "community:inbox.changed",
      revision: 3,
      inboxChanged: true,
      reason: "notification_policy",
    })
  })

  it("allows bots to PUT and DELETE by ref placeholder without human revision broadcast, and rejects raw ids", async () => {
    actorState.actor = { kind: "bot", userId: "bot_1" }
    requireMessageSurfaceAccess.mockResolvedValue({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", serverId: "srv_1", parentChannelId: null } },
    })

    const rawIdRes = await PUT(
      new NextRequest("http://local/api/community/users/me/notifications/channel/ch_1", {
        method: "PUT",
        body: JSON.stringify({ level: "mentions" }),
      }),
      { params: { id: "ch_1" } } as any,
    )
    expect(rawIdRes.status).toBe(403)

    const putRes = await PUT(
      new NextRequest("http://local/api/community/users/me/notifications/channel/resolve?ref=%2FStudio%230042%2Fgeneral", {
        method: "PUT",
        body: JSON.stringify({ level: "mentions" }),
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(putRes.status).toBe(200)
    expect(await putRes.json()).toEqual({
      target: "/Studio#0042/general",
      scope: "channel",
      override: "mentions",
      effective: "mentions",
      serverDefault: "all",
    })
    expect(setChannelLevel).toHaveBeenCalledWith({}, {
      userId: "bot_1",
      channelId: "ch_1",
      level: "mentions",
      actorKind: "bot",
    })
    expect(broadcastToUserSafe).not.toHaveBeenCalled()

    loadUserNotificationSettingLookup.mockResolvedValue({
      byChannelId: new Map(),
      byServerId: new Map(),
      serverDefaultByServerId: new Map([["srv_1", "all"]]),
    })
    resolveEffectiveNotificationLevel.mockReturnValue("all")

    const delRes = await DELETE(
      new NextRequest("http://local/api/community/users/me/notifications/channel/resolve?ref=%2FStudio%230042%2Fgeneral", {
        method: "DELETE",
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(delRes.status).toBe(200)
    expect(await delRes.json()).toEqual({
      target: "/Studio#0042/general",
      scope: "channel",
      override: null,
      effective: "all",
      serverDefault: "all",
    })
    expect(broadcastToUserSafe).not.toHaveBeenCalled()
  })
})

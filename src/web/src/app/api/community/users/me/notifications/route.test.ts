import { beforeEach, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  getSettings: vi.fn(),
  resolveServerByNameForMember: vi.fn(),
  loadUserNotificationSettingLookup: vi.fn(),
  resolveEffectiveNotificationLevel: vi.fn(),
  resolveTargetForMember: vi.fn(),
  requireMessageSurfaceAccess: vi.fn(),
  db: {},
}))
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({ resolve: mocks.resolve }),
}))
vi.mock("@/lib/db", () => ({ getDb: () => mocks.db }))
vi.mock("@/lib/community/server/resolve-ref.server", () => ({
  resolveTargetForMember: (...args: unknown[]) => mocks.resolveTargetForMember(...args),
  resolveErrorResponse: (res: { error: number; message: string }) =>
    Response.json({ error: res.message }, { status: res.error }),
}))
vi.mock("@/lib/community/server/permissions.server", () => ({
  requireMessageSurfaceAccess: (...args: unknown[]) => mocks.requireMessageSurfaceAccess(...args),
}))
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      communityNotificationSetting: { getSettings: mocks.getSettings },
      communityServer: { resolveServerByNameForMember: mocks.resolveServerByNameForMember },
      communityNotificationEligibility: {
        loadUserNotificationSettingLookup: mocks.loadUserNotificationSettingLookup,
        resolveEffectiveNotificationLevel: mocks.resolveEffectiveNotificationLevel,
      },
    },
  }
})

import { GET } from "./route"

const request = (query = "") => new NextRequest(`http://localhost/api/community/users/me/notifications${query}`)

beforeEach(() => vi.resetAllMocks())

it("returns settings for each authenticated human without reusing the previous identity", async () => {
  const settings = [{ scopeId: "channel-a", muted: true }]
  mocks.getSettings.mockResolvedValue(settings)
  for (const userId of ["user-a", "user-b"]) {
    mocks.resolve.mockResolvedValue({ context: { env: { DB: {} }, actor: { kind: "human", userId } } })
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(settings)
    expect(mocks.getSettings).toHaveBeenLastCalledWith(mocks.db, userId)
  }
  expect(mocks.getSettings).toHaveBeenCalledTimes(2)
})

it("rejects bot GET without a ref query param with 403", async () => {
  mocks.resolve.mockResolvedValue({ context: { env: { DB: {} }, actor: { kind: "bot", userId: "bot-1" } } })
  const response = await GET(request())
  expect(response.status).toBe(403)
  expect(mocks.getSettings).not.toHaveBeenCalled()
})

it("resolves a server ref for a bot and returns override, effective, and serverDefault", async () => {
  mocks.resolve.mockResolvedValue({ context: { env: { DB: {} }, actor: { kind: "bot", userId: "bot-1" } } })
  mocks.resolveServerByNameForMember.mockResolvedValue([{ id: "srv-1", name: "Studio", discriminator: "0042" }])
  mocks.loadUserNotificationSettingLookup.mockResolvedValue({
    byChannelId: new Map(),
    byServerId: new Map(),
    serverDefaultByServerId: new Map([["srv-1", "mentions"]]),
  })

  const response = await GET(request("?ref=%2FStudio%230042"))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    target: "/Studio#0042",
    scope: "server",
    override: null,
    effective: "mentions",
    serverDefault: "mentions",
  })
})

it("resolves a channel ref for a bot and returns inherited effective level", async () => {
  mocks.resolve.mockResolvedValue({ context: { env: { DB: {} }, actor: { kind: "bot", userId: "bot-1" } } })
  mocks.resolveTargetForMember.mockResolvedValue({ kind: "channel", channelId: "ch-1" })
  mocks.requireMessageSurfaceAccess.mockResolvedValue({
    ok: true,
    value: { surface: "channel", channel: { id: "ch-1", serverId: "srv-1", parentChannelId: null } },
  })
  mocks.loadUserNotificationSettingLookup.mockResolvedValue({
    byChannelId: new Map(),
    byServerId: new Map(),
    serverDefaultByServerId: new Map([["srv-1", "mentions"]]),
  })
  mocks.resolveEffectiveNotificationLevel.mockReturnValue("mentions")

  const response = await GET(request("?ref=%2FStudio%230042%2Fgeneral"))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    target: "/Studio#0042/general",
    scope: "channel",
    override: null,
    effective: "mentions",
    serverDefault: "mentions",
  })
})

it("does not read settings when credentials are rejected", async () => {
  mocks.resolve.mockResolvedValue(new Response(null, { status: 401 }))
  expect((await GET(request())).status).toBe(401)
  expect(mocks.getSettings).not.toHaveBeenCalled()
})

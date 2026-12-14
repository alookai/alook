import { beforeEach, describe, expect, it, vi } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const { mockSetBotActive, mockGetUserPublic, mockIsBotOnline, mockPushBotEventToMachine, mockFanOutPresenceUpdate, mockLogWarn } = vi.hoisted(() => ({
  mockSetBotActive: vi.fn(),
  mockGetUserPublic: vi.fn(),
  mockIsBotOnline: vi.fn(),
  mockPushBotEventToMachine: vi.fn(),
  mockFanOutPresenceUpdate: vi.fn(),
  mockLogWarn: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ userId: "owner_1", email: "owner@example.com" }))
vi.mock("@/lib/community/bots/bot-push", () => ({ pushBotEventToMachine: mockPushBotEventToMachine }))
vi.mock("@/lib/community/server/fanout.server", () => ({ fanOutPresenceUpdate: mockFanOutPresenceUpdate }))
vi.mock("@/lib/logger", () => ({ log: { warn: mockLogWarn } }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityBot: { setBotActive: mockSetBotActive },
  communityMachine: { isBotOnline: mockIsBotOnline },
  user: { getUserPublic: mockGetUserPublic },
}))

import { PATCH } from "./route"

const ctx = { params: { id: "bot_1" } } as any
const bot = {
  id: "bot_1",
  ownerUserId: "owner_1",
  machineId: "machine_1",
  name: "Helper",
  discriminator: "0042",
  description: "helps",
  isActive: true,
}

const request = (active: unknown) => createJsonRequest("/api/community/bots/bot_1/active", "PATCH", { active })

describe("PATCH /api/community/bots/[id]/active", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetUserPublic.mockResolvedValue({ name: "Owner", discriminator: "1813" })
    mockIsBotOnline.mockResolvedValue(false)
    mockPushBotEventToMachine.mockResolvedValue({ sent: 1 })
    mockFanOutPresenceUpdate.mockResolvedValue(undefined)
  })

  it("activates an owned bot, pushes it to the daemon, and restores Online when its machine is online", async () => {
    mockSetBotActive.mockResolvedValue({ state: "updated", bot })
    mockIsBotOnline.mockResolvedValue(true)

    const res = await PATCH(request(true), ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ bot: { id: "bot_1", isActive: true }, changed: true })
    expect(mockSetBotActive).toHaveBeenCalledWith(expect.anything(), "bot_1", "owner_1", true)
    expect(mockPushBotEventToMachine).toHaveBeenCalledWith(expect.anything(), "machine_1", {
      type: "bot:added",
      botId: "bot_1",
      name: "Helper",
      discriminator: "0042",
      description: "helps",
      ownerName: "Owner",
      ownerDiscriminator: "1813",
    })
    expect(mockFanOutPresenceUpdate).toHaveBeenCalledWith("bot_1", true, "owner_1")
  })

  it("deactivates and publishes bot:removed plus Offline", async () => {
    mockSetBotActive.mockResolvedValue({ state: "updated", bot: { ...bot, isActive: false } })

    const res = await PATCH(request(false), ctx)

    expect(res.status).toBe(200)
    expect(mockPushBotEventToMachine).toHaveBeenCalledWith(expect.anything(), "machine_1", {
      type: "bot:removed",
      botId: "bot_1",
    })
    expect(mockFanOutPresenceUpdate).toHaveBeenCalledWith("bot_1", false, "owner_1")
    expect(mockIsBotOnline).not.toHaveBeenCalled()
  })

  it("keeps idempotent requests side-effect free", async () => {
    mockSetBotActive.mockResolvedValue({ state: "unchanged", bot })

    const res = await PATCH(request(true), ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ bot: { id: "bot_1", isActive: true }, changed: false })
    expect(mockPushBotEventToMachine).not.toHaveBeenCalled()
    expect(mockFanOutPresenceUpdate).not.toHaveBeenCalled()
  })

  it("returns owner-scoped 404", async () => {
    mockSetBotActive.mockResolvedValue({ state: "not_found" })

    const res = await PATCH(request(true), ctx)

    expect(res.status).toBe(404)
  })

  it("returns plan evidence when the active limit is reached", async () => {
    mockSetBotActive.mockResolvedValue({
      state: "capacity",
      capacity: {
        plan: { id: "free", displayName: "Free" },
        limit: 3,
        ownedCount: 4,
        activeCount: 3,
      },
    })

    const res = await PATCH(request(true), ctx)

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({
      error: "BOT_ACTIVE_LIMIT_REACHED",
      plan: "free",
      planDisplayName: "Free",
      limit: 3,
      ownedCount: 4,
      activeCount: 3,
    })
  })

  it("does not turn a committed activation into a 500 when best-effort presence resolution fails", async () => {
    mockSetBotActive.mockResolvedValue({ state: "updated", bot })
    mockIsBotOnline.mockRejectedValue(new Error("D1 unavailable after commit"))

    const res = await PATCH(request(true), ctx)

    expect(res.status).toBe(200)
    expect(mockLogWarn).toHaveBeenCalledWith(
      "bot_activation_post_commit_delivery_failed",
      expect.objectContaining({ botId: "bot_1" }),
    )
  })

  it("rejects a non-boolean activation payload", async () => {
    const res = await PATCH(request("true"), ctx)

    expect(res.status).toBe(400)
    expect(mockSetBotActive).not.toHaveBeenCalled()
  })
})

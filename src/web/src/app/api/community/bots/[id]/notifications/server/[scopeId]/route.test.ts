import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const getBotOwnedBy = vi.fn()
const setServerLevel = vi.fn()
const removeServerOverride = vi.fn()
const requireServerMember = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: () => ({}), getPrimaryDb: () => ({}) }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityBot: { getBotOwnedBy: (...args: unknown[]) => getBotOwnedBy(...args) },
  communityNotificationSetting: {
    getServerSetting: vi.fn(),
    setServerLevel: (...args: unknown[]) => setServerLevel(...args),
    removeServerOverride: (...args: unknown[]) => removeServerOverride(...args),
  },
}))
vi.mock("@/lib/community/server/permissions.server", () => ({
  requireServerMember: (...args: unknown[]) => requireServerMember(...args),
}))
vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: NextRequest) => ({ context: { env: { DB: {} }, userId: ctx.actor ?? "owner", email: "owner@test" } }) },
}))

import { DELETE, PUT } from "./route"

const ctx = { params: { id: "bot_1", scopeId: "server_1" } } as any
const put = () => new NextRequest("http://local", { method: "PUT", body: JSON.stringify({ level: "nothing" }) })
const del = () => new NextRequest("http://local", { method: "DELETE" })

describe("owner bot server notification settings", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getBotOwnedBy.mockResolvedValue({ id: "bot_1", ownerUserId: "owner" })
    requireServerMember.mockResolvedValue({ ok: true, value: { role: "member" } })
    setServerLevel.mockResolvedValue({ setting: { level: "nothing" }, readStateRevision: null })
    removeServerOverride.mockResolvedValue({ setting: { level: "nothing" }, readStateRevision: null })
  })

  it("checks bot membership and writes the bot user id", async () => {
    const response = await PUT(put(), ctx)
    expect(response.status).toBe(200)
    expect(requireServerMember).toHaveBeenCalledWith({}, "server_1", "bot_1")
    expect(setServerLevel).toHaveBeenCalledWith({}, {
      userId: "bot_1", serverId: "server_1", level: "nothing", actorKind: "bot",
    })
  })

  it("removes a bot server override so it inherits the server default", async () => {
    const response = await DELETE(del(), ctx)
    expect(response.status).toBe(204)
    expect(requireServerMember).toHaveBeenCalledWith({}, "server_1", "bot_1")
    expect(removeServerOverride).toHaveBeenCalledWith({}, {
      userId: "bot_1", serverId: "server_1", actorKind: "bot",
    })
  })

  it("rejects a bot that cannot access the server", async () => {
    requireServerMember.mockResolvedValue({ ok: false, status: 403, error: "not a member" })
    const response = await PUT(put(), ctx)
    expect(response.status).toBe(403)
    expect(setServerLevel).not.toHaveBeenCalled()

    const delRes = await DELETE(del(), ctx)
    expect(delRes.status).toBe(403)
    expect(removeServerOverride).not.toHaveBeenCalled()
  })

  it("rejects DELETE for a bot not owned by the caller", async () => {
    getBotOwnedBy.mockResolvedValue(null)
    const delRes = await DELETE(del(), ctx)
    expect(delRes.status).toBe(404)
    expect(removeServerOverride).not.toHaveBeenCalled()
  })
})

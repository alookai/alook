import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Database } from "@alook/shared/db"
import type { AppEnv } from "../types"

const mockGetDb = vi.fn()
const mockGetPrimaryDb = vi.fn()
const mockRequireServerAdmin = vi.fn()
const mockRequireServerMember = vi.fn()
const mockRequireChannelAccess = vi.fn()
const mockGetBotOwnedBy = vi.fn()

vi.mock("../services/db", () => ({
  getDb: (...a: unknown[]) => mockGetDb(...a),
  getPrimaryDb: (...a: unknown[]) => mockGetPrimaryDb(...a),
}))
vi.mock("../services/permissions", () => ({
  requireServerAdmin: (...a: unknown[]) => mockRequireServerAdmin(...a),
  requireServerMember: (...a: unknown[]) => mockRequireServerMember(...a),
  requireChannelAccess: (...a: unknown[]) => mockRequireChannelAccess(...a),
}))
vi.mock("@alook/shared/db", async (orig) => {
  const actual = await orig<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    queries: { ...actual.queries, communityBot: { ...actual.queries.communityBot, getBotOwnedBy: (...a: unknown[]) => mockGetBotOwnedBy(...a) } },
  }
})

import {
  resolveChannelAccessPrimary,
  resolveChannelAccessRead,
  resolveOwnedBotPrimary,
  resolveServerAdminPrimary,
  resolveServerMemberRead,
} from "./route-helpers"

const READ_DB = { kind: "read" } as unknown as Database
const PRIMARY_DB = { kind: "primary" } as unknown as Database
const ENV = { DB: {} as unknown as D1Database } as AppEnv["Bindings"]
const dbKind = (db: Database) => (db as unknown as { kind: string }).kind

describe("route-helpers composite resolvers", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetDb.mockReturnValue(READ_DB)
    mockGetPrimaryDb.mockReturnValue(PRIMARY_DB)
  })

  it("binds Read vs Primary DB and preserves status, errors, and headers across all 5 resolvers", async () => {
    mockRequireServerAdmin.mockResolvedValueOnce({ ok: false, status: 403, error: "admin required" })
    mockRequireServerMember.mockResolvedValueOnce({ ok: true, value: { id: "m1", role: "member" } })
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "b1" }).mockResolvedValueOnce(null)
    mockRequireChannelAccess
      .mockResolvedValueOnce({ ok: true, value: { channel: { id: "c1" } } })
      .mockResolvedValueOnce({ ok: false, status: 404, error: "channel not found" })

    const app = new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("humanAuth", { userId: "u1", email: "u@e.co", user: { isBot: false } })
        await next()
      })
      .post("/s/:id", async (c) => (await resolveServerAdminPrimary(c, { headers: { "Cache-Control": "no-store" } }))[1] ?? c.json({ ok: true }))
      .post("/s-missing", async (c) => (await resolveServerAdminPrimary(c, { missingError: "server id is required" }))[1] ?? c.json({ ok: true }))
      .get("/s/:id", async (c) => {
        const [ctx, err] = await resolveServerMemberRead(c)
        return err ?? c.json({ id: ctx.serverId, db: dbKind(ctx.db) })
      })
      .patch("/b/:id", async (c) => {
        const [ctx, err] = await resolveOwnedBotPrimary(c, "webhook not found")
        return err ?? c.json({ id: ctx.bot.id, db: dbKind(ctx.db) })
      })
      .get("/c/:id", async (c) => {
        const [ctx, err] = await resolveChannelAccessRead(c)
        return err ?? c.json({ id: ctx.channelId, db: dbKind(ctx.db) })
      })
      .post("/c/:id", async (c) => (await resolveChannelAccessPrimary(c, "actor-9"))[1] ?? c.json({ ok: true }))

    const rAdmin = await app.request("/s/s1", { method: "POST" }, ENV)
    expect([rAdmin.status, rAdmin.headers.get("Cache-Control"), await rAdmin.json()]).toEqual([403, "no-store", { error: "admin required" }])
    expect(mockRequireServerAdmin).toHaveBeenCalledWith(PRIMARY_DB, "s1", "u1")
    expect(await (await app.request("/s-missing", { method: "POST" }, ENV)).json()).toEqual({ error: "server id is required" })
    expect(await (await app.request("/s/s2", {}, ENV)).json()).toEqual({ id: "s2", db: "read" })
    expect(await (await app.request("/b/b1", { method: "PATCH" }, ENV)).json()).toEqual({ id: "b1", db: "primary" })
    expect(await (await app.request("/b/b2", { method: "PATCH" }, ENV)).json()).toEqual({ error: "webhook not found" })
    expect(await (await app.request("/c/c1", {}, ENV)).json()).toEqual({ id: "c1", db: "read" })
    expect((await app.request("/c/c2", { method: "POST" }, ENV)).status).toBe(404)
    expect(mockRequireChannelAccess).toHaveBeenNthCalledWith(2, PRIMARY_DB, "c2", "actor-9")
  })
})

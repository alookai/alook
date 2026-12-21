import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import type { Database } from "@alook/shared/db"
import type { AppEnv } from "../types"

const mockGetDb = vi.fn()
const mockGetPrimaryDb = vi.fn()
const mockRequireServerAdmin = vi.fn()
const mockRequireServerMember = vi.fn()
const mockRequireChannelAccess = vi.fn()
const mockGetBotOwnedBy = vi.fn()

vi.mock("../services/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))

vi.mock("../services/permissions", () => ({
  requireServerAdmin: (...args: unknown[]) => mockRequireServerAdmin(...args),
  requireServerMember: (...args: unknown[]) => mockRequireServerMember(...args),
  requireChannelAccess: (...args: unknown[]) => mockRequireChannelAccess(...args),
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityBot: {
        ...actual.queries.communityBot,
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      },
    },
  }
})

import {
  parseBoundedValidatedJsonBody,
  parseValidatedJsonBody,
  parseValidatedQuery,
  resolveChannelAccessPrimary,
  resolveChannelAccessRead,
  resolveOwnedBotPrimary,
  resolveOwnedBotRead,
  resolveServerAdminPrimary,
  resolveServerAdminRead,
  resolveServerMemberPrimary,
  resolveServerMemberRead,
} from "./route-helpers"

const READ_DB = { kind: "read-db" } as unknown as Database
const PRIMARY_DB = { kind: "primary-db" } as unknown as Database
const FAKE_ENV = { DB: { name: "fake-d1" } as unknown as D1Database } as AppEnv["Bindings"]

function withHumanAuth(app: Hono<AppEnv>, userId = "user-1") {
  app.use("*", async (c, next) => {
    c.set("humanAuth", { userId, email: "u@example.com", user: { isBot: false } })
    await next()
  })
  return app
}

describe("route-helpers composite resolvers and validation", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetDb.mockReturnValue(READ_DB)
    mockGetPrimaryDb.mockReturnValue(PRIMARY_DB)
  })

  it("splits Read (getDb) vs Primary (getPrimaryDb) for server admin and member resolvers and preserves errors/headers", async () => {
    mockRequireServerAdmin.mockResolvedValueOnce({ ok: true, value: { id: "m1", role: "admin" } })
    mockRequireServerAdmin.mockResolvedValueOnce({ ok: false, status: 403, error: "admin required" })
    mockRequireServerMember.mockResolvedValueOnce({ ok: true, value: { id: "m2", role: "member" } })
    mockRequireServerMember.mockResolvedValueOnce({ ok: false, status: 403, error: "not a member" })

    const app = withHumanAuth(new Hono<AppEnv>())
      .get("/servers/:id/admin", async (c) => {
        const [ctx, err] = await resolveServerAdminRead(c)
        if (err) return err
        return c.json({ serverId: ctx.serverId, db: (ctx.db as unknown as { kind: string }).kind, role: ctx.member.role })
      })
      .post("/servers/:id/admin", async (c) => {
        const [ctx, err] = await resolveServerAdminPrimary(c, { headers: { "Cache-Control": "private, no-store" } })
        if (err) return err
        return c.json({ ok: true })
      })
      .get("/servers/:id/member", async (c) => {
        const [ctx, err] = await resolveServerMemberRead(c)
        if (err) return err
        return c.json({ serverId: ctx.serverId, db: (ctx.db as unknown as { kind: string }).kind })
      })
      .patch("/servers/:id/member", async (c) => {
        const [ctx, err] = await resolveServerMemberPrimary(c)
        if (err) return err
        return c.json({ ok: true })
      })
      .post("/servers-missing", async (c) => {
        const [, err] = await resolveServerAdminPrimary(c, { missingError: "server id is required" })
        return err ?? c.json({ ok: true })
      })

    const r1 = await app.request("/servers/srv-1/admin", {}, FAKE_ENV)
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ serverId: "srv-1", db: "read-db", role: "admin" })
    expect(mockGetDb).toHaveBeenCalledTimes(1)
    expect(mockGetPrimaryDb).not.toHaveBeenCalled()

    const r2 = await app.request("/servers/srv-1/admin", { method: "POST" }, FAKE_ENV)
    expect(r2.status).toBe(403)
    expect(r2.headers.get("Cache-Control")).toBe("private, no-store")
    expect(await r2.json()).toEqual({ error: "admin required" })
    expect(mockGetPrimaryDb).toHaveBeenCalledTimes(1)

    const r3 = await app.request("/servers/srv-2/member", {}, FAKE_ENV)
    expect(r3.status).toBe(200)
    expect(await r3.json()).toEqual({ serverId: "srv-2", db: "read-db" })

    const r4 = await app.request("/servers/srv-2/member", { method: "PATCH" }, FAKE_ENV)
    expect(r4.status).toBe(403)
    expect(await r4.json()).toEqual({ error: "not a member" })

    const r5 = await app.request("/servers-missing", { method: "POST" }, FAKE_ENV)
    expect(r5.status).toBe(400)
    expect(await r5.json()).toEqual({ error: "server id is required" })
    expect(mockRequireServerAdmin).toHaveBeenCalledTimes(2)
  })

  it("splits Read vs Primary for owned bot resolvers and preserves custom 404 messages", async () => {
    mockGetBotOwnedBy
      .mockResolvedValueOnce({ id: "bot-1", machineId: "m-1" })
      .mockResolvedValueOnce(null)

    const app = withHumanAuth(new Hono<AppEnv>())
      .get("/bots/:id", async (c) => {
        const [ctx, err] = await resolveOwnedBotRead(c, { retryRoute: "test:bot" })
        if (err) return err
        return c.json({ botId: ctx.bot.id, db: (ctx.db as unknown as { kind: string }).kind })
      })
      .patch("/bots/:id", async (c) => {
        const [, err] = await resolveOwnedBotPrimary(c, { notFoundError: "webhook not found" })
        if (err) return err
        return c.json({ ok: true })
      })

    const r1 = await app.request("/bots/bot-1", {}, FAKE_ENV)
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ botId: "bot-1", db: "read-db" })
    expect(mockGetBotOwnedBy).toHaveBeenNthCalledWith(1, READ_DB, "bot-1", "user-1")

    const r2 = await app.request("/bots/bot-2", { method: "PATCH" }, FAKE_ENV)
    expect(r2.status).toBe(404)
    expect(await r2.json()).toEqual({ error: "webhook not found" })
    expect(mockGetBotOwnedBy).toHaveBeenNthCalledWith(2, PRIMARY_DB, "bot-2", "user-1")
  })

  it("splits Read vs Primary for channel access resolvers and supports explicit userId override", async () => {
    mockRequireChannelAccess
      .mockResolvedValueOnce({ ok: true, value: { channel: { id: "ch-1" }, isPrivate: false } })
      .mockResolvedValueOnce({ ok: false, status: 404, error: "channel not found" })

    const app = withHumanAuth(new Hono<AppEnv>())
      .get("/channels/:id", async (c) => {
        const [ctx, err] = await resolveChannelAccessRead(c)
        if (err) return err
        return c.json({ channelId: ctx.channelId, db: (ctx.db as unknown as { kind: string }).kind })
      })
      .post("/channels/:id", async (c) => {
        const [, err] = await resolveChannelAccessPrimary(c, { userId: "actor-9" })
        if (err) return err
        return c.json({ ok: true })
      })

    const r1 = await app.request("/channels/ch-1", {}, FAKE_ENV)
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ channelId: "ch-1", db: "read-db" })
    expect(mockRequireChannelAccess).toHaveBeenNthCalledWith(1, READ_DB, "ch-1", "user-1")

    const r2 = await app.request("/channels/ch-2", { method: "POST" }, FAKE_ENV)
    expect(r2.status).toBe(404)
    expect(await r2.json()).toEqual({ error: "channel not found" })
    expect(mockRequireChannelAccess).toHaveBeenNthCalledWith(2, PRIMARY_DB, "ch-2", "actor-9")
  })

  it("validates JSON, bounded JSON, and query params with exact status codes, messages, and headers", async () => {
    const schema = z.object({ name: z.string().min(2) })

    const [badJsonVal, badJsonErr] = await parseValidatedJsonBody(
      new Request("https://example.com", { method: "POST", body: "{" }),
      schema,
      "fallback",
      "invalid JSON body",
    )
    expect(badJsonVal).toBeNull()
    expect(badJsonErr?.status).toBe(400)
    expect(await badJsonErr?.json()).toEqual({ error: "invalid JSON body" })

    const [oversizedVal, oversizedErr] = await parseBoundedValidatedJsonBody(
      new Request("https://example.com", { method: "POST", body: JSON.stringify({ name: "a".repeat(200) }) }),
      32,
      schema,
      { error: "invalid payload", oversizedStatus: 413, headers: { "Cache-Control": "no-store" } },
    )
    expect(oversizedVal).toBeNull()
    expect(oversizedErr?.status).toBe(413)
    expect(oversizedErr?.headers.get("Cache-Control")).toBe("no-store")
    expect(await oversizedErr?.json()).toEqual({ error: "invalid payload" })

    const [invalidBodyVal, invalidBodyErr] = await parseBoundedValidatedJsonBody(
      new Request("https://example.com", { method: "POST", body: "{" }),
      128,
      schema,
      { error: "schema bad", invalidBodyError: "body bad" },
    )
    expect(invalidBodyVal).toBeNull()
    expect(invalidBodyErr?.status).toBe(400)
    expect(await invalidBodyErr?.json()).toEqual({ error: "body bad" })

    const [goodVal, goodErr] = await parseBoundedValidatedJsonBody(
      new Request("https://example.com", { method: "POST", body: JSON.stringify({ name: "ok" }) }),
      128,
      schema,
      { error: "schema bad" },
    )
    expect(goodErr).toBeNull()
    expect(goodVal).toEqual({ name: "ok" })

    const [qBad, qBadErr] = parseValidatedQuery("https://example.com?name=a", schema, "Invalid query", {
      "X-Test": "1",
    })
    expect(qBad).toBeNull()
    expect(qBadErr?.status).toBe(400)
    expect(qBadErr?.headers.get("X-Test")).toBe("1")
    expect(await qBadErr?.json()).toEqual({ error: "Invalid query" })

    const [qGood, qGoodErr] = parseValidatedQuery("https://example.com?name=valid", schema, "Invalid query")
    expect(qGoodErr).toBeNull()
    expect(qGood).toEqual({ name: "valid" })
  })
})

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
    expect([rAdmin.status, rAdmin.headers.get("Cache-Control"), await rAdmin.json()]).toEqual([
      403,
      "no-store",
      { error: "admin required", code: "forbidden" },
    ])
    expect(mockRequireServerAdmin).toHaveBeenCalledWith(PRIMARY_DB, "s1", "u1")
    expect(await (await app.request("/s-missing", { method: "POST" }, ENV)).json()).toEqual({
      error: "server id is required",
      code: "missing_server_id",
    })
    expect(await (await app.request("/s/s2", {}, ENV)).json()).toEqual({ id: "s2", db: "read" })
    expect(await (await app.request("/b/b1", { method: "PATCH" }, ENV)).json()).toEqual({ id: "b1", db: "primary" })
    expect(await (await app.request("/b/b2", { method: "PATCH" }, ENV)).json()).toEqual({
      error: "webhook not found",
      code: "bot_not_found",
    })
    expect(await (await app.request("/c/c1", {}, ENV)).json()).toEqual({ id: "c1", db: "read" })
    expect((await app.request("/c/c2", { method: "POST" }, ENV)).status).toBe(404)
    expect(mockRequireChannelAccess).toHaveBeenNthCalledWith(2, PRIMARY_DB, "c2", "actor-9")
  })

  it("emits canonical domain codes across parseValidatedJsonBody and leave/rename target resolvers", async () => {
    const {
      parseValidatedJsonBody,
      resolveChannelLeaveTarget,
      resolveChannelRenameTarget,
      resolveOwnedBotPrimary,
      resolveChannelAccessRead,
    } = await import("./route-helpers")
    const { z } = await import("zod")

    const [, valErr] = await parseValidatedJsonBody(
      new Request("https://alook.ai/test", { method: "POST", body: JSON.stringify({ name: 1 }) }),
      z.object({ name: z.string() }),
      "fallback invalid",
    )
    expect(valErr?.status).toBe(400)
    await expect(valErr?.json()).resolves.toMatchObject({ code: "validation_error" })

    const app = new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("humanAuth", { userId: "u1", email: "u1@example.com", user: { isBot: false } })
        await next()
      })
      .get("/bot-missing", async (c) => (await resolveOwnedBotPrimary(c))[1] ?? c.json({ ok: true }))
      .get("/ch-missing", async (c) => (await resolveChannelAccessRead(c))[1] ?? c.json({ ok: true }))
    expect((await app.request("/bot-missing", {}, ENV)).status).toBe(400)
    expect((await app.request("/ch-missing", {}, ENV)).status).toBe(400)

    const [, leaveMissing] = await resolveChannelLeaveTarget(
      READ_DB as never,
      new URL("https://alook.ai/test"),
      { kind: "bot", userId: "b1" },
      undefined,
      "self",
    )
    expect(leaveMissing?.status).toBe(400)
    await expect(leaveMissing?.json()).resolves.toMatchObject({ code: "missing_params" })

    const [, leaveNotRef] = await resolveChannelLeaveTarget(
      READ_DB as never,
      new URL("https://alook.ai/test"),
      { kind: "bot", userId: "b1" },
      "ch_1",
      "self",
    )
    expect(leaveNotRef?.status).toBe(403)
    await expect(leaveNotRef?.json()).resolves.toMatchObject({ code: "bot_leave_ref_required" })

    const [, leaveNoRef] = await resolveChannelLeaveTarget(
      READ_DB as never,
      new URL("https://alook.ai/test"),
      { kind: "bot", userId: "b1" },
      "resolve",
      "self",
    )
    expect(leaveNoRef?.status).toBe(400)
    await expect(leaveNoRef?.json()).resolves.toMatchObject({ code: "channel_ref_required" })

    const [, leaveDm] = await resolveChannelLeaveTarget(
      READ_DB as never,
      new URL("https://alook.ai/test?ref=/.dm/Alice%230001"),
      { kind: "bot", userId: "b1" },
      "resolve",
      "self",
    )
    expect(leaveDm?.status).toBe(400)
    await expect(leaveDm?.json()).resolves.toMatchObject({ code: "dm_cannot_be_left" })

    const [, renameNoId] = await resolveChannelRenameTarget(
      READ_DB as never,
      new URL("https://alook.ai/test"),
      { kind: "bot", userId: "b1" },
      undefined,
    )
    expect(renameNoId?.status).toBe(400)

    const [, renameBadId] = await resolveChannelRenameTarget(
      READ_DB as never,
      new URL("https://alook.ai/test"),
      { kind: "bot", userId: "b1" },
      "ch_1",
    )
    expect(renameBadId?.status).toBe(403)
    await expect(renameBadId?.json()).resolves.toMatchObject({ code: "bot_rename_ref_required" })

    const [, renameNoRef] = await resolveChannelRenameTarget(
      READ_DB as never,
      new URL("https://alook.ai/test"),
      { kind: "bot", userId: "b1" },
      "resolve",
    )
    expect(renameNoRef?.status).toBe(400)

    const [, renameBadRef] = await resolveChannelRenameTarget(
      READ_DB as never,
      new URL("https://alook.ai/test?ref=not-a-ref"),
      { kind: "bot", userId: "b1" },
      "resolve",
    )
    expect(renameBadRef?.status).toBe(400)
    await expect(renameBadRef?.json()).resolves.toMatchObject({ code: "malformed_channel_ref" })

    const [, renamePinned] = await resolveChannelRenameTarget(
      READ_DB as never,
      new URL("https://alook.ai/test?ref=/Team%231234/general%235"),
      { kind: "bot", userId: "b1" },
      "resolve",
    )
    expect(renamePinned?.status).toBe(400)
    await expect(renamePinned?.json()).resolves.toMatchObject({ code: "channel_ref_pin_forbidden" })

    const [, renameNonThread] = await resolveChannelRenameTarget(
      READ_DB as never,
      new URL("https://alook.ai/test?ref=/Team%231234/general"),
      { kind: "bot", userId: "b1" },
      "resolve",
    )
    expect(renameNonThread?.status).toBe(400)
    await expect(renameNonThread?.json()).resolves.toMatchObject({ code: "side_thread_required" })

    const resolveRefMod = await import("../services/resolve-ref")
    const resolveSpy = vi.spyOn(resolveRefMod, "resolveTargetForMember")
    try {
      resolveSpy.mockResolvedValueOnce({ error: 404, message: "channel not found" })
      const [, leaveErr] = await resolveChannelLeaveTarget(
        READ_DB as never,
        new URL("https://alook.ai/test?ref=/Team%231234/general"),
        { kind: "bot", userId: "b1" },
        "resolve",
        "self",
      )
      expect(leaveErr?.status).toBe(404)
      await expect(leaveErr?.json()).resolves.toMatchObject({ code: "channel_not_found" })

      resolveSpy.mockResolvedValueOnce({ kind: "dm", channelId: "dm_1" } as never)
      const [, leaveDmResolved] = await resolveChannelLeaveTarget(
        READ_DB as never,
        new URL("https://alook.ai/test?ref=/Team%231234/general"),
        { kind: "bot", userId: "b1" },
        "resolve",
        "self",
      )
      expect(leaveDmResolved?.status).toBe(400)
      await expect(leaveDmResolved?.json()).resolves.toMatchObject({ code: "dm_cannot_be_left" })

      resolveSpy.mockResolvedValueOnce({ error: 403, message: "forbidden" })
      const [, renameErr] = await resolveChannelRenameTarget(
        READ_DB as never,
        new URL("https://alook.ai/test?ref=/Team%231234/general/%235"),
        { kind: "bot", userId: "b1" },
        "resolve",
      )
      expect(renameErr?.status).toBe(403)
      await expect(renameErr?.json()).resolves.toMatchObject({ code: "forbidden" })

      resolveSpy.mockResolvedValueOnce({ error: 400, message: "bad ref" })
      const [, renameBadRef] = await resolveChannelRenameTarget(
        READ_DB as never,
        new URL("https://alook.ai/test?ref=/Team%231234/general/%235"),
        { kind: "bot", userId: "b1" },
        "resolve",
      )
      expect(renameBadRef?.status).toBe(400)
      await expect(renameBadRef?.json()).resolves.toMatchObject({ code: "invalid_channel_ref" })

      resolveSpy.mockResolvedValueOnce({ kind: "dm", channelId: "dm_1" } as never)
      const [, renameDm] = await resolveChannelRenameTarget(
        READ_DB as never,
        new URL("https://alook.ai/test?ref=/Team%231234/general/%235"),
        { kind: "bot", userId: "b1" },
        "resolve",
      )
      expect(renameDm?.status).toBe(400)
      await expect(renameDm?.json()).resolves.toMatchObject({ code: "side_thread_required" })
    } finally {
      resolveSpy.mockRestore()
    }

    const { parseNotificationLevelBody } = await import("./route-helpers")
    const [, badLevel] = await parseNotificationLevelBody(
      new Request("https://alook.ai/level", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ level: "bogus" }),
      }),
    )
    expect(badLevel?.status).toBe(400)
    await expect(badLevel?.json()).resolves.toMatchObject({ code: "invalid_notification_level" })

    // validation.ts non-JSON content-type schema error + idempotency.ts streamed oversized body 413
    const { validateJson } = await import("../middleware/validation")
    const valApp = new Hono().post("/v", validateJson(z.object({ n: z.number() })), (c) => c.json({ ok: true }))
    const valFail = await valApp.request("https://alook.ai/v", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ n: "bad" }),
    })
    expect(valFail.status).toBe(400)
    await expect(valFail.json()).resolves.toMatchObject({ code: "validation_error" })

    const { withIdempotency } = await import("../services/idempotency")
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(64)))
        controller.close()
      },
    })
    const oversizedReq = new Request("https://alook.ai/idem", {
      method: "POST",
      headers: { "Idempotency-Key": "k_1" },
      body: stream,
      duplex: "half",
    } as RequestInit)
    const idemRes = await withIdempotency(
      oversizedReq,
      { resolveDb: () => READ_DB as never, userId: "u1", routeScope: "test", maxBodyBytes: 8 },
      async () => Response.json({ ok: true }),
    )
    expect(idemRes.status).toBe(413)
    await expect(idemRes.json()).resolves.toMatchObject({ code: "payload_too_large" })

    // server-domain.ts: all 7 createServerForUser validation error codes
    const { createServerForUser } = await import("../services/server-domain")
    const serverDeps = { db: READ_DB as never, env: {} as never, userId: "u1" }
    const makeSrvReq = (raw: string) =>
      new Request("https://alook.ai/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      })
    const { DM_SERVER } = await import("@alook/shared")
    const cases: Array<[string, string]> = [
      ["{bad-json", "invalid_request_body"],
      [JSON.stringify({}), "server_name_required"],
      [JSON.stringify({ name: "a".repeat(200) }), "server_name_length"],
      [JSON.stringify({ name: "///###---" }), "server_name_required"],
      [JSON.stringify({ name: DM_SERVER }), "server_name_reserved"],
      [JSON.stringify({ name: "team", description: 42 }), "server_description_invalid"],
      [JSON.stringify({ name: "team", description: "d".repeat(2001) }), "server_description_too_long"],
    ]
    for (const [payload, expectedCode] of cases) {
      const res = await createServerForUser(makeSrvReq(payload), serverDeps)
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ code: expectedCode })
    }
  })
})

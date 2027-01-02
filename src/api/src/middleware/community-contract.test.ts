import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_BOT_ACTOR_HEADER, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { Hono } from "hono"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { apiError } from "./api-error"
import {
  communityContractMiddleware,
  isCommunityMediaReadRequest,
  rejectUnknownCommunityContract,
} from "./community-contract"
import { apiErrorHandler, handleRouteInternalError, requestIdMiddleware } from "./error-handler"
import { validateJson, validateQuery } from "./validation"
import type { AppEnv } from "../types"

const CreateItemSchema = z.object({
  name: z.string().min(1),
  count: z.number().int().positive(),
})

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50),
})

function buildTestApp() {
  return new Hono<AppEnv>()
    .basePath("/api")
    .onError(apiErrorHandler)
    .use("*", requestIdMiddleware)
    .use("/community/*", communityContractMiddleware)
    .post("/community/items", validateJson(CreateItemSchema), (c) => {
      const body = c.req.valid("json")
      return c.json({ created: body }, 201)
    })
    .get("/community/items", validateQuery(ListQuerySchema), (c) => {
      const query = c.req.valid("query")
      return c.json({ limit: query.limit }, 200)
    })
    .post("/community/unprocessable", (c) =>
      c.json({ error: "duplicate name", details: ["name: already taken"] }, 422),
    )
    .post("/community/domain-error", (c) =>
      apiError(c, 409, "machine_limit_reached", "Machine limit reached", { max: 5, plan: "free" }),
    )
    .post("/community/legacy-sentinel", (c) =>
      c.json({ error: "BOT_ACTIVE_LIMIT_REACHED" }, 409),
    )
    .post("/community/already-versioned", (c) =>
      c.json(
        {
          contractVersion: BUSINESS_SCHEMA_VERSION,
          error: {
            code: "not_allowed",
            message: "Blocked",
            retryable: false,
            domainCode: "blocked",
            params: { reason: "dm" },
          },
        },
        403,
      ),
    )
    .get("/community/status/:code", (c) => {
      const code = Number(c.req.param("code")) as 401 | 403 | 404 | 409 | 429 | 503
      const message = c.req.query("message") ?? "status error"
      return c.json({ error: message }, code)
    })
    .get("/community/boom", () => {
      throw new Error("query failed with Bearer crk_secret_runner_token_9999 and secret=sk_live_abc123")
    })
    .get("/community/d1-transient", () => {
      throw makeD1Error("internal_error", {
        query: 'select "session"."id" from "session" where "session"."token" = ? limit ?',
        params: ['secret-session-token-xyz\n{"note":"private"}', 1],
        causeMessage: "D1_ERROR: internal error; reference = e_api_503",
      })
    })
    .get("/community/d1-overloaded", () => {
      throw makeD1Error("d1_overloaded", {
        query: 'select "community_message"."id" from "community_message" where "id" = ?',
        params: ["secret-overload-param"],
      })
    })
    .get("/community/d1-route-overloaded", (c) => {
      const routeLog = { error: vi.fn() }
      return handleRouteInternalError(
        c,
        routeLog,
        "route_boom",
        { route: "d1-route-overloaded" },
        makeD1Error("d1_overloaded"),
      )
    })
    .get("/community/d1-route-non-transient", (c) => {
      const routeLog = { error: vi.fn() }
      return handleRouteInternalError(
        c,
        routeLog,
        "route_boom",
        { route: "d1-route-non-transient" },
        makeD1Error("sqlite_constraint"),
      )
    })
    .get("/community/d1-constraint", () => {
      throw makeD1Error("sqlite_constraint", {
        query: 'insert into "session" ("token") values (?)',
        params: ["secret-session-token-abc\nmultiline", 1],
        causeMessage: "SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed",
      })
    })
    .post("/public/items", validateJson(CreateItemSchema), (c) =>
      c.json({ created: c.req.valid("json") }, 201),
    )
    .get("/community/pages/:id/assets/:name", () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      }),
    )
    .post("/community/pages/:id/assets", (c) => c.json({ ok: true }, 201))
}

const CONTRACT_HEADERS = {
  [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
  "Content-Type": "application/json",
}

describe("community contract and Zod v4 validation middleware", () => {
  it("rejects missing or outdated community contract headers using dynamic BUSINESS_SCHEMA_VERSION", async () => {
    const testApp = buildTestApp()

    const missing = await testApp.request("/api/community/items?limit=10")
    expect(missing.status).toBe(400)
    expect(missing.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(missing.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(missing.headers.get("Vary")).toContain(COMMUNITY_CONTRACT_HEADER)
    expect(missing.headers.get("Vary")).toContain("Cookie")
    expect(missing.headers.get("Vary")).toContain("Authorization")
    expect(missing.headers.get("Vary")).toContain(COMMUNITY_BOT_ACTOR_HEADER)
    await expect(missing.json()).resolves.toEqual({
      error: "unsupported community contract",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    })

    const outdated = await testApp.request("/api/community/items?limit=10", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1) },
    })
    expect(outdated.status).toBe(400)
    expect(outdated.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(outdated.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(outdated.headers.get("Vary")).toContain(COMMUNITY_CONTRACT_HEADER)
    expect(outdated.headers.get("Vary")).toContain(COMMUNITY_BOT_ACTOR_HEADER)
    await expect(outdated.json()).resolves.toEqual({
      error: "unsupported community contract",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    })
  })

  it("wraps 400 malformed JSON and Zod v4 validation errors into the versioned community envelope", async () => {
    const testApp = buildTestApp()

    const malformed = await testApp.request("/api/community/items", {
      method: "POST",
      headers: CONTRACT_HEADERS,
      body: "{bad json",
    })
    expect(malformed.status).toBe(400)
    expect(malformed.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(malformed.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(malformed.headers.get("Vary")).toContain(COMMUNITY_CONTRACT_HEADER)
    expect(malformed.headers.get("Vary")).toContain(COMMUNITY_BOT_ACTOR_HEADER)
    await expect(malformed.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "invalid_input",
        domainCode: "invalid_request_body",
        message: "invalid request body",
        retryable: false,
      },
    })

    const invalid = await testApp.request("/api/community/items", {
      method: "POST",
      headers: CONTRACT_HEADERS,
      body: JSON.stringify({ name: "", count: -1 }),
    })
    expect(invalid.status).toBe(400)
    const invalidBody = await invalid.json() as {
      contractVersion: number
      error: { code: string; message: string; retryable: boolean; details?: string[] }
    }
    expect(invalidBody.contractVersion).toBe(BUSINESS_SCHEMA_VERSION)
    expect(invalidBody.error.code).toBe("invalid_input")
    expect(invalidBody.error.message).toBe("validation error")
    expect(invalidBody.error.retryable).toBe(false)
    expect(invalidBody.error.details?.some((d) => d.startsWith("name:"))).toBe(true)
    expect(invalidBody.error.details?.some((d) => d.startsWith("count:"))).toBe(true)
  })

  it("preserves plain 400 parseBody error shapes outside /api/community/* including missing Content-Type", async () => {
    const testApp = buildTestApp()

    const malformed = await testApp.request("/api/public/items", {
      method: "POST",
      body: "not-json",
    })
    expect(malformed.status).toBe(400)
    await expect(malformed.json()).resolves.toEqual({
      error: "invalid request body",
      code: "invalid_request_body",
    })

    const validWithoutHeader = await testApp.request("/api/public/items", {
      method: "POST",
      body: JSON.stringify({ name: "alpha", count: 2 }),
    })
    expect(validWithoutHeader.status).toBe(201)
    await expect(validWithoutHeader.json()).resolves.toEqual({
      created: { name: "alpha", count: 2 },
    })
  })

  it("wraps 422 domain errors and maps HTTP error codes with dynamic BUSINESS_SCHEMA_VERSION", async () => {
    const testApp = buildTestApp()

    const unprocessable = await testApp.request("/api/community/unprocessable", {
      method: "POST",
      headers: CONTRACT_HEADERS,
    })
    expect(unprocessable.status).toBe(422)
    await expect(unprocessable.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "invalid_input",
        message: "duplicate name",
        retryable: false,
        details: ["name: already taken"],
      },
    })

    const cases: Array<[number, string, string, boolean]> = [
      [401, "auth required", "unauthenticated", false],
      [403, "blocked", "blocked", false],
      [403, "forbidden", "not_allowed", false],
      [404, "missing", "not_found", false],
      [409, "conflict", "idempotency_conflict", false],
      [429, "slow down", "rate_limited", true],
      [503, "down", "temporarily_unavailable", true],
    ]

    for (const [status, message, expectedCode, expectedRetryable] of cases) {
      const res = await testApp.request(
        `/api/community/status/${status}?message=${encodeURIComponent(message)}`,
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      )
      expect(res.status).toBe(status)
      await expect(res.json()).resolves.toEqual({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        error: {
          code: expectedCode,
          message,
          retryable: expectedRetryable,
        },
      })
    }
  })

  it("validates query params with Zod v4 and returns versioned headers on success", async () => {
    const testApp = buildTestApp()

    const ok = await testApp.request("/api/community/items?limit=25", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    await expect(ok.json()).resolves.toEqual({ limit: 25 })

    const badQuery = await testApp.request("/api/community/items?limit=999", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    })
    expect(badQuery.status).toBe(400)
    const body = await badQuery.json() as {
      contractVersion: number
      error: { code: string; message: string; details?: string[] }
    }
    expect(body.contractVersion).toBe(BUSINESS_SCHEMA_VERSION)
    expect(body.error.code).toBe("invalid_input")
    expect(body.error.message).toBe("validation error")
    expect(body.error.details?.some((d) => d.startsWith("limit:"))).toBe(true)
  })

  it("wraps thrown 500 errors in the dynamic community envelope without leaking or logging raw secrets", async () => {
    const testApp = buildTestApp()
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    try {
      const res = await testApp.request("/api/community/boom", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      })

      expect(res.status).toBe(500)
      expect(res.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
      expect(res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
      expect(res.headers.get("Vary")).toContain(COMMUNITY_CONTRACT_HEADER)
      expect(res.headers.get("Vary")).toContain("Cookie")
      expect(res.headers.get("Vary")).toContain("Authorization")
      expect(res.headers.get("Vary")).toContain(COMMUNITY_BOT_ACTOR_HEADER)

      const rawBody = await res.text()
      expect(rawBody).not.toContain("crk_secret_runner_token_9999")
      expect(rawBody).not.toContain("sk_live_abc123")
      expect(JSON.parse(rawBody)).toEqual({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        error: {
          code: "temporarily_unavailable",
          message: "internal server error",
          retryable: true,
        },
      })

      expect(errorSpy).toHaveBeenCalledOnce()
      const loggedText = JSON.stringify(errorSpy.mock.calls[0]?.[0])
      expect(loggedText).not.toContain("crk_secret_runner_token_9999")
      expect(loggedText).not.toContain("sk_live_abc123")
      expect(loggedText).toContain("[REDACTED]")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("maps retryable Drizzle D1 errors to 503 with Retry-After and strips multiline params while preserving root cause", async () => {
    const testApp = buildTestApp()
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    try {
      const transientRes = await testApp.request("/api/community/d1-transient", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      })
      expect(transientRes.status).toBe(503)
      expect(transientRes.headers.get("Retry-After")).toBe("1")
      expect(transientRes.headers.get("X-Request-ID")).toBeTruthy()
      await expect(transientRes.json()).resolves.toEqual({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        error: {
          code: "temporarily_unavailable",
          message: "service temporarily unavailable",
          retryable: true,
        },
      })
      expect(warnSpy).toHaveBeenCalledOnce()
      expect(errorSpy).not.toHaveBeenCalled()
      const warnLog = warnSpy.mock.calls[0]?.[0] as Record<string, unknown>
      expect(warnLog.msg).toBe("transient api error")
      expect(warnLog.cause).toBe("D1_ERROR: internal error; reference = e_api_503")
      const warnText = JSON.stringify(warnLog)
      expect(warnText).not.toContain("params:")
      expect(warnText).not.toContain("secret-session-token-xyz")
      expect(warnText).not.toContain("private")

      const constraintRes = await testApp.request("/api/community/d1-constraint", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      })
      expect(constraintRes.status).toBe(500)
      expect(constraintRes.headers.get("Retry-After")).toBeNull()
      expect(errorSpy).toHaveBeenCalledOnce()
      const errLog = errorSpy.mock.calls[0]?.[0] as Record<string, unknown>
      expect(errLog.msg).toBe("unhandled api error")
      expect(errLog.cause).toBe("SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed")
      const errText = JSON.stringify(errLog)
      expect(errText).not.toContain("params:")
      expect(errText).not.toContain("secret-session-token-abc")

      warnSpy.mockClear()
      errorSpy.mockClear()
      const overloadRes = await testApp.request("/api/community/d1-overloaded", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      })
      expect(overloadRes.status).toBe(503)
      expect(overloadRes.headers.get("Retry-After")).toBe("2")
      expect(overloadRes.headers.get("X-Request-ID")).toBeTruthy()
      await expect(overloadRes.json()).resolves.toEqual({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        error: {
          code: "temporarily_unavailable",
          message: "service temporarily unavailable",
          retryable: true,
        },
      })
      expect(warnSpy).toHaveBeenCalledOnce()
      expect(errorSpy).not.toHaveBeenCalled()
      const overloadLog = warnSpy.mock.calls[0]?.[0] as Record<string, unknown>
      expect(overloadLog.msg).toBe("transient api error")
      expect(overloadLog.overload).toBe(true)
      expect(JSON.stringify(overloadLog)).not.toContain("secret-overload-param")

      warnSpy.mockClear()
      const routeOverloadRes = await testApp.request("/api/community/d1-route-overloaded", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      })
      expect(routeOverloadRes.status).toBe(503)
      expect(routeOverloadRes.headers.get("Retry-After")).toBe("2")
      expect(warnSpy).toHaveBeenCalledOnce()
      expect(errorSpy).not.toHaveBeenCalled()

      const routeNonTransientRes = await testApp.request("/api/community/d1-route-non-transient", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      })
      expect(routeNonTransientRes.status).toBe(500)
      expect(routeNonTransientRes.headers.get("Retry-After")).toBeNull()
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("matches invite media GET/HEAD reads and rejects mutations, info, and traversal", () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of [
        "/api/community/invites/tok123/icon",
        "/api/community/invites/tok123/icon?v=server-icon%2Fs1%2Fk1",
        "/api/community/invites/tok123/avatars/u_1",
        "/api/community/invites/tok123/avatars/b_1?v=2",
      ]) {
        const req = new Request(`https://alook.ai${path}`, { method })
        expect(isCommunityMediaReadRequest(req), `${method} ${path}`).toBe(true)
        expect(rejectUnknownCommunityContract(req), `${method} ${path}`).toBeNull()
      }
    }

    const rejected: Array<[string, string]> = [
      ["POST", "/api/community/invites/tok123/icon"],
      ["POST", "/api/community/invites/tok123/avatars/u_1"],
      ["DELETE", "/api/community/invites/tok123/icon"],
      ["GET", "/api/community/invites/tok123/info"],
      ["GET", "/api/community/invites/tok123/join"],
      ["GET", "/api/community/invites/tok123/avatars/"],
      ["GET", "/api/community/invites/tok123/avatars/u_1/extra"],
      ["GET", "/api/community/invites//icon"],
      ["GET", "/api/community/invites/tok123/../info"],
      ["GET", "/api/community/invites/tok123/avatars/.."],
    ]
    for (const [method, path] of rejected) {
      const req = new Request(`https://alook.ai${path}`, { method })
      expect(isCommunityMediaReadRequest(req), `${method} ${path}`).toBe(false)
      expect(rejectUnknownCommunityContract(req)?.status, `${method} ${path}`).toBe(400)
    }
  })

  it("exempts GET/HEAD page asset and cover reads without header while enforcing wrong-version and POST contract checks", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of [
        "/api/community/pages/page_1/assets/0123456789abcdef.png",
        "/api/community/pages/page_1/assets/0123456789abcdef.png?sourceMessageId=msg_1",
        "/api/community/pages/page_1/assets/scripts/run.py",
        "/api/community/pages/page_1/assets/a/b/c/d.txt?sourceMessageId=msg_1",
        "/api/community/pages/page_1/cover",
        "/api/community/pages/page_1/cover?sourceMessageId=msg_1",
      ]) {
        const req = new Request(`https://alook.ai${path}`, { method })
        expect(isCommunityMediaReadRequest(req), `${method} ${path}`).toBe(true)
        expect(rejectUnknownCommunityContract(req), `${method} ${path}`).toBeNull()

        const wrongContractReq = new Request(`https://alook.ai${path}`, {
          method,
          headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1) },
        })
        expect(rejectUnknownCommunityContract(wrongContractReq)?.status, `wrong header ${method} ${path}`).toBe(400)
      }
    }

    const rejected: Array<[string, string]> = [
      ["POST", "/api/community/pages/page_1/assets"],
      ["POST", "/api/community/pages/page_1/assets/0123456789abcdef.png"],
      ["PUT", "/api/community/pages/page_1/assets/0123456789abcdef.png"],
      ["DELETE", "/api/community/pages/page_1/assets/0123456789abcdef.png"],
      ["PUT", "/api/community/pages/page_1/cover"],
      ["GET", "/api/community/pages/page_1/doc"],
      ["GET", "/api/community/pages/page_1/assets"],
      ["GET", "/api/community/pages/page_1/assets/"],
      ["GET", "/api/community/pages/page_1/assets/.env"],
      ["GET", "/api/community/pages/page_1/assets/scripts/.env"],
      ["GET", "/api/community/pages/page_1/assets/a/b/c/d/e.txt"],
      ["GET", "/api/community/pages/page_1/assets/scripts/"],
      ["GET", "/api/community/pages/page_1/assets/foo..bar"],
      ["GET", "/api/community/pages/page_1/assets/a/..%2Fb"],
      ["GET", "/api/community/pages/page_1/assets/a%2Fb"],
      ["GET", "/api/community/pages//assets/0123456789abcdef.png"],
      ["GET", "/api/community/pages/page_1/assets/.."],
      ["GET", "/api/community/pages/page_1/../doc"],
    ]
    for (const [method, path] of rejected) {
      const req = new Request(`https://alook.ai${path}`, { method })
      expect(isCommunityMediaReadRequest(req), `${method} ${path}`).toBe(false)
      expect(rejectUnknownCommunityContract(req)?.status, `${method} ${path}`).toBe(400)
    }

    const testApp = buildTestApp()

    const getRes = await testApp.request(
      "/api/community/pages/page_1/assets/0123456789abcdef.png?sourceMessageId=msg_1",
    )
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get("Content-Type")).toBe("image/png")
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

    const headRes = await testApp.request(
      "/api/community/pages/page_1/assets/0123456789abcdef.png?sourceMessageId=msg_1",
      { method: "HEAD" },
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("Content-Type")).toBe("image/png")

    const wrongVersionRes = await testApp.request(
      "/api/community/pages/page_1/assets/0123456789abcdef.png",
      { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1) } },
    )
    expect(wrongVersionRes.status).toBe(400)

    const postWithoutHeader = await testApp.request("/api/community/pages/page_1/assets", {
      method: "POST",
    })
    expect(postWithoutHeader.status).toBe(400)
  })

  it("covers every binary/media-serving GET route mounted under /api/community/* in isCommunityMediaReadRequest", () => {
    const discovered = discoverMountedCommunityMediaGetRoutes(resolve(import.meta.dirname, ".."))
    const expectedCoreRoutes = [
      "/api/community/bots/:id/avatar",
      "/api/community/channels/:id/attachments/:attachmentId",
      "/api/community/channels/:id/attachments/:attachmentId/thumbnail",
      "/api/community/invites/:token/avatars/:userId",
      "/api/community/invites/:token/icon",
      "/api/community/memes/builtin/:slug",
      "/api/community/pages/:id/assets/*",
      "/api/community/pages/:id/cover",
      "/api/community/servers/:id/icon",
      "/api/community/share-image/avatar/:userId",
      "/api/community/users/:userId/avatar",
    ]
    expect(discovered).toEqual(expect.arrayContaining(expectedCoreRoutes))

    const unexempted: string[] = []
    for (const routePath of discovered) {
      const samplePath = routePath
        .replace(/:[^/]+/g, "sample_1")
        .replace(/\/\*$/, "/scripts/run.py")
      for (const method of ["GET", "HEAD"]) {
        const req = new Request(`https://alook.ai${samplePath}`, { method })
        if (!isCommunityMediaReadRequest(req) || rejectUnknownCommunityContract(req) !== null) {
          unexempted.push(`${method} ${routePath}`)
        }
      }
    }
    expect(unexempted).toEqual([])
  })

  it("preserves domainCode, params, legacy UPPER sentinels, and alreadyVersioned envelopes", async () => {
    const testApp = buildTestApp()

    const domainRes = await testApp.request("/api/community/domain-error", {
      method: "POST",
      headers: CONTRACT_HEADERS,
    })
    expect(domainRes.status).toBe(409)
    await expect(domainRes.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "idempotency_conflict",
        message: "Machine limit reached",
        retryable: false,
        domainCode: "machine_limit_reached",
        params: { max: 5, plan: "free" },
      },
    })

    const legacyRes = await testApp.request("/api/community/legacy-sentinel", {
      method: "POST",
      headers: CONTRACT_HEADERS,
    })
    expect(legacyRes.status).toBe(409)
    await expect(legacyRes.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "idempotency_conflict",
        message: "BOT_ACTIVE_LIMIT_REACHED",
        retryable: false,
        domainCode: "BOT_ACTIVE_LIMIT_REACHED",
      },
    })

    const versionedRes = await testApp.request("/api/community/already-versioned", {
      method: "POST",
      headers: CONTRACT_HEADERS,
    })
    expect(versionedRes.status).toBe(403)
    await expect(versionedRes.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "not_allowed",
        message: "Blocked",
        retryable: false,
        domainCode: "blocked",
        params: { reason: "dm" },
      },
    })
  })
})

const MEDIA_READ_HELPERS = new Set([
  "getConditionalMediaResponse",
  "readPageAssetFromR2",
  "servePageAssetResponse",
  "fetchExternalAvatarImage",
])

function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur = node
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) {
    cur = cur.expression
  }
  return cur
}

function readStaticString(node: ts.Node | undefined): string | null {
  if (!node || !ts.isExpression(node)) return null
  const expr = unwrapExpr(node)
  return ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) ? expr.text : null
}

function joinRoutePath(prefix: string, sub: string): string {
  const cleanPrefix = prefix === "/" ? "" : prefix.replace(/\/+$/, "")
  const cleanSub = sub === "/" ? "" : sub.startsWith("/") ? sub : `/${sub}`
  return `${cleanPrefix}${cleanSub}` || "/"
}

function resolveTsFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null
  const base = resolve(dirname(fromFile), specifier)
  for (const candidate of [`${base}.ts`, base, resolve(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function walkNode(root: ts.Node, visit: (node: ts.Node) => void): void {
  visit(root)
  ts.forEachChild(root, (child) => walkNode(child, visit))
}

function isBinaryNewResponse(expr: ts.NewExpression): boolean {
  if (!ts.isIdentifier(expr.expression) || expr.expression.text !== "Response") return false
  const bodyArg = expr.arguments?.[0]
  if (!bodyArg) return false
  const body = unwrapExpr(bodyArg)
  if (body.kind === ts.SyntaxKind.NullKeyword) return false
  if (ts.isIdentifier(body) && body.text === "undefined") return false
  if (
    ts.isCallExpression(body)
    && ts.isPropertyAccessExpression(body.expression)
    && ts.isIdentifier(body.expression.expression)
    && body.expression.expression.text === "JSON"
    && body.expression.name.text === "stringify"
  ) {
    return false
  }
  const initArg = expr.arguments?.[1]
  if (initArg && ts.isIdentifier(unwrapExpr(initArg))) return false
  return true
}

function handlerServesBinaryMedia(
  root: ts.Node,
  localFns: ReadonlyMap<string, ts.Node>,
  visited = new Set<string>(),
): boolean {
  let found = false
  walkNode(root, (node) => {
    if (found) return
    if (ts.isNewExpression(node) && isBinaryNewResponse(node)) {
      found = true
      return
    }
    if (!ts.isCallExpression(node)) return
    const callee = node.expression
    if (ts.isIdentifier(callee)) {
      if (MEDIA_READ_HELPERS.has(callee.text)) {
        found = true
        return
      }
      const localTarget = localFns.get(callee.text)
      if (localTarget && !visited.has(callee.text)) {
        visited.add(callee.text)
        if (handlerServesBinaryMedia(localTarget, localFns, visited)) found = true
      }
      return
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const propName = callee.name.text
      if (MEDIA_READ_HELPERS.has(propName)) {
        found = true
        return
      }
      if (
        propName === "get"
        && ts.isPropertyAccessExpression(callee.expression)
        && callee.expression.name.text === "COMMUNITY_MEDIA"
      ) {
        found = true
      }
    }
  })
  return found
}

function discoverMountedCommunityMediaGetRoutes(apiSrcDir: string): string[] {
  const fileCache = new Map<string, ts.SourceFile>()
  const parseFile = (filePath: string): ts.SourceFile => {
    const cached = fileCache.get(filePath)
    if (cached) return cached
    const sf = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    fileCache.set(filePath, sf)
    return sf
  }

  const visited = new Set<string>()
  const mediaRoutes = new Set<string>()

  const inspectRouter = (filePath: string, symbol: string, prefix: string): void => {
    const visitKey = `${filePath}#${symbol}@${prefix}`
    if (visited.has(visitKey)) return
    visited.add(visitKey)

    const sf = parseFile(filePath)
    const localConsts = new Map<string, ts.Expression>()
    const localFns = new Map<string, ts.Node>()
    const namedImports = new Map<string, { specifier: string; imported: string }>()

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const bindings = stmt.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            namedImports.set(el.name.text, {
              specifier: stmt.moduleSpecifier.text,
              imported: el.propertyName?.text ?? el.name.text,
            })
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        localFns.set(stmt.name.text, stmt)
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            localConsts.set(decl.name.text, decl.initializer)
            if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
              localFns.set(decl.name.text, decl.initializer)
            }
          }
        }
      }
    }

    const inspectExpr = (root: ts.Node) => {
      walkNode(root, (node) => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
        const methodName = node.expression.name.text
        if (methodName === "route" && node.arguments.length >= 2) {
          const sub = readStaticString(node.arguments[0])
          const child = unwrapExpr(node.arguments[1]!)
          if (sub === null || !ts.isIdentifier(child)) return
          const nextPrefix = joinRoutePath(prefix, sub)
          if (localConsts.has(child.text)) {
            inspectRouter(filePath, child.text, nextPrefix)
            return
          }
          const imp = namedImports.get(child.text)
          const targetFile = imp ? resolveTsFile(filePath, imp.specifier) : null
          if (imp && targetFile) inspectRouter(targetFile, imp.imported, nextPrefix)
          return
        }
        const isGetCall = methodName === "get" && node.arguments.length >= 2
        const isOnGetCall =
          methodName === "on"
          && node.arguments.length >= 3
          && (() => {
            const first = unwrapExpr(node.arguments[0]!)
            const single = readStaticString(first)
            if (single) return single.toUpperCase() === "GET"
            return (
              ts.isArrayLiteralExpression(first)
              && first.elements.some((el) => readStaticString(el)?.toUpperCase() === "GET")
            )
          })()
        if (!isGetCall && !isOnGetCall) return

        const localPath = readStaticString(node.arguments[isGetCall ? 0 : 1])
        if (!localPath?.startsWith("/")) return
        const fullPath = joinRoutePath(prefix, localPath)
        if (!fullPath.startsWith("/api/community/")) return

        const handlerArgs = node.arguments.slice(isGetCall ? 1 : 2)
        if (handlerArgs.some((arg) => handlerServesBinaryMedia(arg, localFns))) {
          mediaRoutes.add(fullPath)
        }
      })
    }

    const init = localConsts.get(symbol)
    if (init) inspectExpr(init)
    for (const stmt of sf.statements) {
      if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue
      let cur: ts.Expression = stmt.expression
      while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        cur = cur.expression.expression
      }
      if (ts.isIdentifier(cur) && cur.text === symbol) inspectExpr(stmt.expression)
    }
  }

  inspectRouter(resolve(apiSrcDir, "app.ts"), "app", "")
  return [...mediaRoutes].sort()
}

import { BUSINESS_SCHEMA_VERSION, COMMUNITY_BOT_ACTOR_HEADER, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { Hono } from "hono"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  communityContractMiddleware,
  isCommunityMediaReadRequest,
  rejectUnknownCommunityContract,
} from "./community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./error-handler"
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
    .get("/community/status/:code", (c) => {
      const code = Number(c.req.param("code")) as 401 | 403 | 404 | 409 | 429 | 503
      const message = c.req.query("message") ?? "status error"
      return c.json({ error: message }, code)
    })
    .get("/community/boom", () => {
      throw new Error("query failed with Bearer crk_secret_runner_token_9999 and secret=sk_live_abc123")
    })
    .post("/public/items", validateJson(CreateItemSchema), (c) =>
      c.json({ created: c.req.valid("json") }, 201),
    )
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
    await expect(malformed.json()).resolves.toEqual({ error: "invalid request body" })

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
})

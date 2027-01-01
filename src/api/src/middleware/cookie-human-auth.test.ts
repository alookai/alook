import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../routes/route-test-helpers"
import { requireCookieHumanAuth } from "./auth"
import { communityResponseMiddleware } from "./community-contract"
import { isCookieHumanSameOrigin } from "../services/session-auth"
import type { AppEnv } from "../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockDeleteSessionById = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: {
      getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      deleteSessionById: (...args: unknown[]) => mockDeleteSessionById(...args),
    },
  }),
)

const SECRET = "cookie-human-auth-test-secret"
const makeCookie = (token = "tok_cookie_1", secure = true) =>
  makeSignedSessionCookie(SECRET, token, secure)

function makeTestApp() {
  return new Hono<AppEnv>()
    .basePath("/api")
    .use("/community/*", communityResponseMiddleware)
    .post("/community/test-cookie", requireCookieHumanAuth(), (c) => {
      const auth = c.get("humanAuth")!
      return c.json({ ok: true, userId: auth.userId }, 200)
    })
    .get("/community/test-cookie", requireCookieHumanAuth(), (c) => c.json({ ok: true }, 200))
    .put("/community/test-cookie-put", requireCookieHumanAuth({ methods: ["PUT"] }), (c) => {
      const auth = c.get("humanAuth")!
      return c.json({ ok: true, userId: auth.userId }, 200)
    })
    .post("/community/test-cookie-put", requireCookieHumanAuth({ methods: ["PUT"] }), (c) =>
      c.json({ ok: true }, 200),
    )
}

describe("cookie-human-auth middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "u-1",
      email: "u1@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
  })

  it("validates exact origin and loopback Host equivalence", () => {
    expect(
      isCookieHumanSameOrigin(
        new Request("https://alook.ai/api/community/bots/b1/pii", {
          method: "POST",
          headers: { Origin: "https://alook.ai" },
        }),
      ),
    ).toBe(true)
    expect(
      isCookieHumanSameOrigin(
        new Request("http://127.0.0.1:3000/api/community/bots/b1/pii", {
          method: "POST",
          headers: { Origin: "http://localhost:3000", Host: "localhost:3000" },
        }),
      ),
    ).toBe(true)
    expect(
      isCookieHumanSameOrigin(
        new Request("https://alook.ai/api/community/bots/b1/pii", {
          method: "POST",
          headers: { Origin: "https://evil.example" },
        }),
      ),
    ).toBe(false)
    expect(
      isCookieHumanSameOrigin(
        new Request("https://alook.ai/api/community/bots/b1/pii", {
          method: "POST",
        }),
      ),
    ).toBe(false)
  })

  it("rejects X-Alook-Bot-Id (403), cross-origin/non-POST (403), and Authorization header (401)", async () => {
    const testApp = makeTestApp()
    const env = { DB: {} as D1Database, BETTER_AUTH_SECRET: SECRET } as AppEnv["Bindings"]

    const botHeader = await testApp.request(
      "https://alook.ai/api/community/test-cookie",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot-1",
        },
      },
      env,
    )
    expect(botHeader.status).toBe(403)

    const crossOrigin = await testApp.request(
      "https://alook.ai/api/community/test-cookie",
      {
        method: "POST",
        headers: { Origin: "https://evil.example", Cookie: makeCookie() },
      },
      env,
    )
    expect(crossOrigin.status).toBe(403)
    await expect(crossOrigin.json()).resolves.toEqual({ error: "FORBIDDEN", code: "forbidden" })

    const getMethod = await testApp.request(
      "https://alook.ai/api/community/test-cookie",
      {
        method: "GET",
        headers: { Origin: "https://alook.ai", Cookie: makeCookie() },
      },
      env,
    )
    expect(getMethod.status).toBe(403)

    const withAuth = await testApp.request(
      "https://alook.ai/api/community/test-cookie",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Authorization: "Bearer crk_anything",
          Cookie: makeCookie(),
        },
      },
      env,
    )
    expect(withAuth.status).toBe(401)
    await expect(withAuth.json()).resolves.toEqual({ error: "UNAUTHORIZED", code: "unauthorized" })
  })

  it("clears all four auth cookies when session belongs to a bot or deleted user", async () => {
    mockGetSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess-bot",
      userId: "bot-1",
      email: "bot@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: true,
      deletedAt: null,
    })

    const testApp = makeTestApp()
    const res = await testApp.request(
      "https://alook.ai/api/community/test-cookie",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      { DB: {} as D1Database, BETTER_AUTH_SECRET: SECRET } as AppEnv["Bindings"],
    )
    expect(res.status).toBe(401)
    const setCookies = res.headers.getSetCookie()
    expect(setCookies).toHaveLength(4)
    expect(setCookies.some((c) => c.startsWith("better-auth.session_token=;"))).toBe(true)
    expect(setCookies.some((c) => c.startsWith("__Secure-better-auth.session_token=;"))).toBe(true)
  })

  it("fails closed with 503 when secret is unset and succeeds on valid same-origin cookie", async () => {
    const testApp = makeTestApp()

    const noSecret = await testApp.request(
      "https://alook.ai/api/community/test-cookie",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      { DB: {} as D1Database } as AppEnv["Bindings"],
    )
    expect(noSecret.status).toBe(503)
    expect(noSecret.headers.get("Retry-After")).toBe("1")

    const okRes = await testApp.request(
      "https://alook.ai/api/community/test-cookie",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      { DB: {} as D1Database, BETTER_AUTH_SECRET: SECRET } as AppEnv["Bindings"],
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ ok: true, userId: "u-1" })
  })

  it("supports custom allowed HTTP methods without breaking default POST enforcement", async () => {
    const testApp = makeTestApp()
    const env = { DB: {} as D1Database, BETTER_AUTH_SECRET: SECRET } as AppEnv["Bindings"]
    const headers = {
      Origin: "https://alook.ai",
      Cookie: makeCookie(),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const putOk = await testApp.request(
      "https://alook.ai/api/community/test-cookie-put",
      { method: "PUT", headers },
      env,
    )
    expect(putOk.status).toBe(200)
    await expect(putOk.json()).resolves.toEqual({ ok: true, userId: "u-1" })

    const postDenied = await testApp.request(
      "https://alook.ai/api/community/test-cookie-put",
      { method: "POST", headers },
      env,
    )
    expect(postDenied.status).toBe(403)
    await expect(postDenied.json()).resolves.toMatchObject({
      error: { message: "FORBIDDEN" },
    })
  })
})

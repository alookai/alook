import { createHmac } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Database } from "@alook/shared/db"

const mockGetSessionWithUserByToken = vi.fn()
const mockDeleteSessionById = vi.fn()

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
        deleteSessionById: (...args: unknown[]) => mockDeleteSessionById(...args),
      },
    },
  }
})

import {
  API_SESSION_ACCOUNT_HEADER,
  buildClearAuthCookies,
  buildClearSessionDataCookies,
  isCookieHumanSameOrigin,
  parseCookieHeader,
  resolveHumanSession,
  verifyCompactSessionDataCookie,
  verifySignedCookieToken,
} from "./session-auth"

const SECRET = "test-better-auth-secret-value-0123456789"
const fakeDb = { kind: "primary-db" } as unknown as Database

function signToken(token: string, secret = SECRET): string {
  const sig = createHmac("sha256", secret).update(token).digest("base64")
  return encodeURIComponent(`${token}.${sig}`)
}

function signCompactSessionData(
  payload: Record<string, unknown>,
  expiresAt: number,
  secret = SECRET,
): string {
  const signature = createHmac("sha256", secret)
    .update(JSON.stringify({ ...payload, expiresAt }))
    .digest("base64url")
  return Buffer.from(
    JSON.stringify({ session: payload, expiresAt, signature }),
    "utf8",
  ).toString("base64url")
}

describe("session-auth WebCrypto Better Auth verification", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("verifies signed session tokens matching better-call HMAC-SHA256 format", async () => {
    const encoded = signToken("tok_valid_123")
    const decoded = decodeURIComponent(encoded)
    expect(await verifySignedCookieToken(decoded, SECRET)).toBe("tok_valid_123")
    expect(await verifySignedCookieToken(decoded, "wrong-secret")).toBeNull()
    expect(await verifySignedCookieToken("tok_valid_123.short", SECRET)).toBeNull()
    expect(await verifySignedCookieToken("no-dot-at-all", SECRET)).toBeNull()
  })

  it("resolves valid HTTPS and HTTP session cookies via authoritative D1 lookup", async () => {
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "user_1",
      email: "alice@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })

    const httpsReq = new Request("https://alook.ai/api/community/users/me/read-state", {
      headers: { Cookie: `__Secure-better-auth.session_token=${signToken("tok_https")}` },
    })
    const httpsRes = await resolveHumanSession(httpsReq, {
      primaryDb: fakeDb,
      secret: SECRET,
      disableCookieCache: true,
    })
    expect(httpsRes).toEqual({
      kind: "ok",
      user: { id: "user_1", email: "alice@example.test", isBot: false },
    })
    expect(mockGetSessionWithUserByToken).toHaveBeenCalledWith(fakeDb, "tok_https")

    mockGetSessionWithUserByToken.mockClear()
    const httpReq = new Request("http://localhost:3000/api/community/users/me/read-state", {
      headers: { Cookie: `better-auth.session_token=${signToken("tok_http")}` },
    })
    const httpRes = await resolveHumanSession(httpReq, {
      primaryDb: fakeDb,
      secret: SECRET,
      disableCookieCache: true,
    })
    expect(httpRes).toEqual({
      kind: "ok",
      user: { id: "user_1", email: "alice@example.test", isBot: false },
    })
    expect(mockGetSessionWithUserByToken).toHaveBeenCalledWith(fakeDb, "tok_http")
  })

  it("requires verified session_token before trusting compact session_data and binds cached token to session_token", async () => {
    const now = Date.parse("2026-06-01T00:00:00.000Z")
    const sessionDataUserA = signCompactSessionData(
      {
        session: { token: "tok_user_a", expiresAt: "2026-07-01T00:00:00.000Z" },
        user: { id: "user_a", email: "a@example.test", isBot: false, deletedAt: null },
        updatedAt: now,
        version: "1",
      },
      now + 60_000,
    )

    expect(await verifyCompactSessionDataCookie(sessionDataUserA, SECRET, now)).toEqual({
      status: "ok",
      sessionToken: "tok_user_a",
      user: { id: "user_a", email: "a@example.test", isBot: false },
    })
    expect(await verifyCompactSessionDataCookie(sessionDataUserA, "wrong-secret", now)).toBeNull()
    expect(await verifyCompactSessionDataCookie(sessionDataUserA, SECRET, now + 120_000)).toBeNull()

    const mid = Math.floor(sessionDataUserA.length / 2)
    const chunkedDataCookies = [
      `__Secure-better-auth.session_data.0=${sessionDataUserA.slice(0, mid)}`,
      `__Secure-better-auth.session_data.1=${sessionDataUserA.slice(mid)}`,
    ].join("; ")

    // Valid session_data (single or chunked) without session_token is rejected
    for (const cookieHeader of [
      `__Secure-better-auth.session_data=${sessionDataUserA}`,
      chunkedDataCookies,
    ]) {
      const noTokenReq = new Request("https://alook.ai/api/community/channels/c1/attachments/a1", {
        headers: { Cookie: cookieHeader },
      })
      expect(
        await resolveHumanSession(noTokenReq, {
          primaryDb: fakeDb,
          secret: SECRET,
          disableCookieCache: false,
          nowMs: now,
        }),
      ).toEqual({ kind: "none" })
      expect(
        await resolveHumanSession(noTokenReq, {
          primaryDb: fakeDb,
          secret: undefined,
          disableCookieCache: false,
          nowMs: now,
        }),
      ).toEqual({ kind: "none" })
    }
    expect(mockGetSessionWithUserByToken).not.toHaveBeenCalled()

    // Valid session_data for User A paired with valid session_token for User B falls back to D1 for User B
    mockGetSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_b",
      userId: "user_b",
      email: "b@example.test",
      expiresAt: "2026-07-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    const mismatchedTokenReq = new Request(
      "https://alook.ai/api/community/channels/c1/attachments/a1",
      {
        headers: {
          Cookie: [
            `__Secure-better-auth.session_token=${signToken("tok_user_b")}`,
            `__Secure-better-auth.session_data=${sessionDataUserA}`,
          ].join("; "),
        },
      },
    )
    expect(
      await resolveHumanSession(mismatchedTokenReq, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: false,
        nowMs: now,
      }),
    ).toEqual({
      kind: "ok",
      user: { id: "user_b", email: "b@example.test", isBot: false },
    })
    expect(mockGetSessionWithUserByToken).toHaveBeenCalledExactlyOnceWith(fakeDb, "tok_user_b")

    // Valid session_data whose payload.session.token matches verifiedToken hits cookie-cache fast path (0 D1)
    mockGetSessionWithUserByToken.mockClear()
    const matchingChunkedReq = new Request(
      "https://alook.ai/api/community/channels/c1/attachments/a1",
      {
        headers: {
          Cookie: [
            `__Secure-better-auth.session_token=${signToken("tok_user_a")}`,
            chunkedDataCookies,
          ].join("; "),
        },
      },
    )
    expect(
      await resolveHumanSession(matchingChunkedReq, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: false,
        nowMs: now,
      }),
    ).toEqual({
      kind: "ok",
      user: { id: "user_a", email: "a@example.test", isBot: false },
    })
    expect(mockGetSessionWithUserByToken).not.toHaveBeenCalled()

    // When disableCookieCache is true, session_data is ignored and D1 is queried for verifiedToken
    mockGetSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_a",
      userId: "user_a",
      email: "a-db@example.test",
      expiresAt: "2026-07-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    const disabledReq = new Request("https://alook.ai/api/community/users/me/read-state", {
      headers: {
        Cookie: [
          `__Secure-better-auth.session_token=${signToken("tok_user_a")}`,
          `__Secure-better-auth.session_data=${sessionDataUserA}`,
        ].join("; "),
      },
    })
    expect(
      await resolveHumanSession(disabledReq, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: true,
        nowMs: now,
      }),
    ).toEqual({
      kind: "ok",
      user: { id: "user_a", email: "a-db@example.test", isBot: false },
    })
    expect(mockGetSessionWithUserByToken).toHaveBeenCalledExactlyOnceWith(fakeDb, "tok_user_a")
  })

  it("ignores plain session_token and plain session_data cookies on https requests while allowing __Secure- cookies", async () => {
    const now = Date.parse("2026-06-01T00:00:00.000Z")
    const sessionData = signCompactSessionData(
      {
        session: { token: "tok_plain", expiresAt: "2026-07-01T00:00:00.000Z" },
        user: { id: "user_plain", email: "plain@example.test", isBot: false, deletedAt: null },
        updatedAt: now,
        version: "1",
      },
      now + 60_000,
    )

    const httpsPlainOnly = new Request("https://alook.ai/api/community/channels/c1/attachments/a1", {
      headers: {
        Cookie: [
          `better-auth.session_token=${signToken("tok_plain")}`,
          `better-auth.session_data=${sessionData}`,
        ].join("; "),
      },
    })
    expect(
      await resolveHumanSession(httpsPlainOnly, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: false,
        nowMs: now,
      }),
    ).toEqual({ kind: "none" })
    expect(mockGetSessionWithUserByToken).not.toHaveBeenCalled()

    // Secure token + plain session_data on https must ignore plain session_data and fall back to D1
    mockGetSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_sec",
      userId: "user_db",
      email: "db@example.test",
      expiresAt: "2026-07-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    const httpsSecureTokenPlainData = new Request(
      "https://alook.ai/api/community/channels/c1/attachments/a1",
      {
        headers: {
          Cookie: [
            `__Secure-better-auth.session_token=${signToken("tok_plain")}`,
            `better-auth.session_data=${sessionData}`,
          ].join("; "),
        },
      },
    )
    expect(
      await resolveHumanSession(httpsSecureTokenPlainData, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: false,
        nowMs: now,
      }),
    ).toEqual({
      kind: "ok",
      user: { id: "user_db", email: "db@example.test", isBot: false },
    })
    expect(mockGetSessionWithUserByToken).toHaveBeenCalledExactlyOnceWith(fakeDb, "tok_plain")
  })

  it("revokes bot or soft-deleted sessions via primary DB and returns invalid", async () => {
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_bot",
      userId: "bot_1",
      email: "bot@bots.local",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: true,
      deletedAt: null,
    })

    const req = new Request("https://alook.ai/api/community/users/me/read-state", {
      headers: { Cookie: `__Secure-better-auth.session_token=${signToken("tok_bot")}` },
    })
    const res = await resolveHumanSession(req, {
      primaryDb: fakeDb,
      secret: SECRET,
      disableCookieCache: true,
    })
    expect(res).toEqual({ kind: "invalid" })
    expect(mockDeleteSessionById).toHaveBeenCalledWith(fakeDb, "sess_bot")
    expect(buildClearAuthCookies(true)).toHaveLength(4)
    expect(buildClearAuthCookies(false)).toHaveLength(2)
  })

  it("detects expired sessions, account mismatch, missing secret, and D1 retries", async () => {
    const req = new Request("https://alook.ai/api/community/users/me/read-state", {
      headers: {
        Cookie: `__Secure-better-auth.session_token=${signToken("tok_1")}`,
        [API_SESSION_ACCOUNT_HEADER]: "other_user",
      },
    })

    const missingSecret = await resolveHumanSession(req, {
      primaryDb: fakeDb,
      secret: undefined,
      disableCookieCache: true,
    })
    expect(missingSecret).toEqual({ kind: "error" })

    const noCookie = await resolveHumanSession(
      new Request("https://alook.ai/api/community/users/me/read-state"),
      { primaryDb: fakeDb, secret: undefined, disableCookieCache: true },
    )
    expect(noCookie).toEqual({ kind: "none" })

    mockGetSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_exp",
      userId: "user_1",
      email: "a@test",
      expiresAt: "2000-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    expect(
      await resolveHumanSession(req, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: true,
      }),
    ).toEqual({ kind: "none" })

    mockGetSessionWithUserByToken
      .mockRejectedValueOnce(new Error("D1_ERROR: SQLITE_BUSY_SNAPSHOT: database is locked"))
      .mockResolvedValueOnce({
        sessionId: "sess_1",
        userId: "user_1",
        email: "a@test",
        expiresAt: "2099-01-01T00:00:00.000Z",
        isBot: false,
        deletedAt: null,
      })
    expect(
      await resolveHumanSession(req, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: true,
      }),
    ).toEqual({
      kind: "account-mismatch",
      expectedAccount: "other_user",
      actualAccount: "user_1",
    })
    expect(mockGetSessionWithUserByToken).toHaveBeenCalledTimes(3)

    mockGetSessionWithUserByToken.mockRejectedValue(new Error("d1 down"))
    expect(
      await resolveHumanSession(req, {
        primaryDb: fakeDb,
        secret: SECRET,
        disableCookieCache: true,
      }),
    ).toEqual({ kind: "error" })
  })

  it("parses cookie headers safely including malformed percent encodings", () => {
    const parsed = parseCookieHeader("a=1%202; bad=%E0%A4%A; a=duplicate; empty=")
    expect(parsed.get("a")).toBe("1 2")
    expect(parsed.get("bad")).toBe("%E0%A4%A")
    expect(parsed.get("empty")).toBe("")
  })

  it("enforces same-origin cookie checks and clears chunked session_data cookies", () => {
    expect(
      isCookieHumanSameOrigin(
        new Request("https://alook.ai/api/test", { headers: { Origin: "https://alook.ai" } }),
      ),
    ).toBe(true)
    expect(
      isCookieHumanSameOrigin(
        new Request("https://alook.ai/api/test", { headers: { Origin: "https://evil.test" } }),
      ),
    ).toBe(false)
    expect(
      isCookieHumanSameOrigin(
        new Request("http://127.0.0.1:3000/api/test", {
          headers: { Origin: "http://localhost:3000", Host: "localhost:3000" },
        }),
      ),
    ).toBe(true)

    const cleared = buildClearSessionDataCookies(
      new Request("https://alook.ai/api/community/users/me/profile", {
        headers: {
          Cookie:
            "better-auth.session_data.0=a; __Secure-better-auth.session_data.0=b; __Secure-better-auth.session_data.1=c",
        },
      }),
    )
    expect(cleared).toContain("better-auth.session_data=; Max-Age=0; Path=/")
    expect(cleared).toContain("__Secure-better-auth.session_data=; Max-Age=0; Path=/; Secure")
    expect(cleared).toContain("better-auth.session_data.0=; Max-Age=0; Path=/")
    expect(cleared).toContain("__Secure-better-auth.session_data.0=; Max-Age=0; Path=/; Secure")
    expect(cleared).toContain("__Secure-better-auth.session_data.1=; Max-Age=0; Path=/; Secure")
  })
})

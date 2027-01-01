import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeApiEnv,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockCheckRateLimit = vi.fn()

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args) },
    communityBot: { getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args) },
    communityBotWebhook: { getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args) },
  }),
)
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

import { app } from "../../app"
import {
  isCommunityMediaReadRequest,
  rejectUnknownCommunityContract,
} from "../../middleware/community-contract"

const SECRET = "email-oauth-middleware-test-secret-32"

describe("Gmail OAuth real-app middleware integration (R7 P0-1, zero auth/contract mocks)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "user_owner_1",
      email: "owner@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_1", machineId: "cm_1" })
    mockGetBotWebhookById.mockResolvedValue({
      id: "wh_gm_1",
      category: "email",
      provider: "gmail",
      enabled: true,
    })
  })

  const makeEnv = () =>
    makeApiEnv(SECRET, {
      overrides: {
        BETTER_AUTH_URL: "https://alook.ai",
        ENCRYPTION_KEY: "email-oauth-enc-key-32-chars-ok!",
        GOOGLE_GMAIL_CLIENT_ID: "gmail-client-id-real",
        GOOGLE_GMAIL_CLIENT_SECRET: "gmail-client-secret-real",
      },
    })

  it("allows Cookie-only browser nav on /start & /callback and rejects wrong contract", async () => {
    const startUrl =
      "https://alook.ai/api/community/email/oauth/start"
      + "?botId=bot_1&webhookId=wh_gm_1&intent=connect&returnTo=%2Fc%2Fme%2Fbots"
    const cbUrl = "https://alook.ai/api/community/email/oauth/callback?error=access_denied"

    // 1. Direct contract guard checks: allowed for GET /start & /callback without header, NOT treated as media read
    expect(rejectUnknownCommunityContract(new Request(startUrl), false)).toBeNull()
    expect(rejectUnknownCommunityContract(new Request(cbUrl), false)).toBeNull()
    expect(isCommunityMediaReadRequest(new Request(startUrl))).toBe(false)
    expect(isCommunityMediaReadRequest(new Request(cbUrl))).toBe(false)

    // Non-GET and sibling /api/community/* paths without contract header are still rejected 400
    expect(rejectUnknownCommunityContract(new Request(startUrl, { method: "POST" }), false)?.status).toBe(400)
    expect(
      rejectUnknownCommunityContract(
        new Request("https://alook.ai/api/community/bots/bot_1/webhooks"),
        false,
      )?.status,
    ).toBe(400)

    const env = makeEnv()
    const sessionCookie = await makeSignedSessionCookie(SECRET, "tok_browser_nav_1", true)

    // 2. Full app stack: Cookie-only GET /start (NO X-Alook-Community-Contract) -> 302 + Set-Cookie PRESERVED
    const startRes = await app.request(startUrl, { headers: { Cookie: sessionCookie } }, env)
    expect(startRes.status).toBe(302)
    const redirectLocation = new URL(startRes.headers.get("location")!)
    expect(redirectLocation.origin).toBe("https://accounts.google.com")
    const state = redirectLocation.searchParams.get("state")!
    expect(state).toBeTruthy()
    const setCookie = startRes.headers.get("set-cookie") ?? ""
    expect(setCookie).toMatch(/^alook_gmail_oauth_bind=[0-9a-f]{32};/)
    expect(setCookie).toContain("HttpOnly")
    expect(setCookie).toContain("SameSite=Lax")
    expect(startRes.headers.get("cache-control")).toContain("no-store")
    expect(startRes.headers.get("referrer-policy")).toBe("no-referrer")

    // 3. Full app stack: Cookie-only GET /callback authenticates & clears bind cookie
    const bindCookie = setCookie.split(";")[0]!
    const cbRes = await app.request(
      `https://alook.ai/api/community/email/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: `${sessionCookie}; ${bindCookie}` } },
      env,
    )
    expect(cbRes.status).toBe(302)
    expect(cbRes.headers.get("location")).toBe("/c/me/bots#gmail_oauth_error=cancelled")
    expect(cbRes.headers.get("set-cookie")).toContain("alook_gmail_oauth_bind=;")
    expect(cbRes.headers.get("set-cookie")).toContain("Max-Age=0")

    // 4. Explicitly mismatched X-Alook-Community-Contract header on /start & /callback is still rejected 400
    const badHeader = {
      Cookie: sessionCookie,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1),
    }
    const badStart = await app.request(startUrl, { headers: badHeader }, env)
    expect(badStart.status).toBe(400)
    const badCb = await app.request(cbUrl, { headers: badHeader }, env)
    expect(badCb.status).toBe(400)

    // 5. Sibling /api/community/* path without X-Alook-Community-Contract is still rejected 400
    const siblingRes = await app.request(
      "https://alook.ai/api/community/bots/bot_1/webhooks",
      { headers: { Cookie: sessionCookie } },
      env,
    )
    expect(siblingRes.status).toBe(400)
  })
})

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../route-test-helpers"

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  getMachineByIdForUser: vi.fn(),
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: m.getSessionWithUserByToken },
    communityMachine: { getMachineByIdForUser: m.getMachineByIdForUser },
  }),
)

import { app } from "../../app"

const SECRET = "live-preview-api-test-secret"
const PAGE_KEY = "page-host-service-key-32-bytes-ok"
const MACHINE_ID = "cm_owner_1"
const PREVIEW_ID = "lp_0123456789abcdef01234567"

function makeEnv(
  pageHostFetch: (req: Request) => Promise<Response>,
  wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
) {
  return makeApiEnv(SECRET, {
    ...(wsFetch ? { wsFetch } : {}),
    overrides: {
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_PAGE_SERVICE_KEY: PAGE_KEY,
      ALOOK_PAGE_HOST: { fetch: pageHostFetch } as unknown as Fetcher,
    },
  })
}

describe("Live Preview API owner open route", () => {
  const cookie = makeSignedSessionCookie(SECRET, "tok_owner")

  beforeEach(() => {
    vi.clearAllMocks()
    m.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "owner_1", email: "owner@example.com" }))
  })

  it("drops ?next= on owner GET /open, serves same-origin HTML confirmation on cross-site/same-site HTML navigations, and returns 403 for non-HTML cross-site requests", async () => {
    m.getMachineByIdForUser.mockResolvedValue({ id: MACHINE_ID, userId: "owner_1", status: "online" })
    const mintedPayloads: unknown[] = []
    const env = makeEnv(async (req) => {
      expect(req.headers.get("authorization")).toBe(`Bearer ${PAGE_KEY}`)
      mintedPayloads.push(await req.json())
      return Response.json({
        authUrl: `https://${PREVIEW_ID.replace("_", "-")}.alook.page/_lp/auth?ticket=tok123`,
        contentOrigin: `https://${PREVIEW_ID.replace("_", "-")}.alook.page`,
        previewId: PREVIEW_ID,
        expiresAt: "2026-12-21T22:00:00.000Z",
      })
    })

    for (const badSite of ["cross-site", "same-site"]) {
      const blockedJson = await app.request(
        `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open?next=/admin`,
        { method: "GET", headers: { Cookie: cookie, "Sec-Fetch-Site": badSite, Accept: "application/json" } },
        env,
      )
      expect(blockedJson.status).toBe(403)

      const blockedNoAccept = await app.request(
        `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open`,
        { method: "GET", headers: { Cookie: cookie, "Sec-Fetch-Site": badSite } },
        env,
      )
      expect(blockedNoAccept.status).toBe(403)

      const confirmHtml = await app.request(
        `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open?next=/admin`,
        { method: "GET", headers: { Cookie: cookie, "Sec-Fetch-Site": badSite, Accept: "text/html,application/xhtml+xml" } },
        env,
      )
      expect(confirmHtml.status).toBe(200)
      expect(confirmHtml.headers.get("cache-control")).toBe("no-store")
      expect(confirmHtml.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'")
      const html = await confirmHtml.text()
      expect(html).toContain(`<a href="/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open">Open Live Preview</a>`)
      expect(html).not.toContain("next=")
    }
    expect(mintedPayloads).toHaveLength(0)
    expect(m.getMachineByIdForUser).not.toHaveBeenCalled()

    const allowedHeaders: Record<string, string>[] = [
      { Cookie: cookie },
      { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
      { Cookie: cookie, "Sec-Fetch-Site": "none" },
    ]
    for (const headers of allowedHeaders) {
      const res = await app.request(
        `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open?next=/admin`,
        { method: "GET", headers },
        env,
      )
      expect(res.status).toBe(302)
      expect(res.headers.get("location")).toBe(`https://${PREVIEW_ID.replace("_", "-")}.alook.page/_lp/auth?ticket=tok123`)
      expect(res.headers.get("cache-control")).toBe("private, no-store")
    }
    expect(mintedPayloads).toHaveLength(3)
    for (const payload of mintedPayloads) {
      expect(payload).toEqual({
        previewId: PREVIEW_ID,
        machineId: MACHINE_ID,
        ownerUserId: "owner_1",
      })
    }
  })

  it("redirects unauthenticated HTML GET /open to /sign-in, enforces case-insensitive cmk_ block, rate limits opens, and does not expose removed POST /ticket", async () => {
    m.getMachineByIdForUser.mockResolvedValue(null)
    const pageHostFetch = vi.fn(async () => Response.json({ shouldNotCall: true }))
    const env = makeEnv(pageHostFetch)

    const nonOwner = await app.request(
      `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open`,
      { method: "GET", headers: { Cookie: cookie } },
      env,
    )
    expect(nonOwner.status).toBe(404)
    expect(pageHostFetch).not.toHaveBeenCalled()

    for (const authHeader of ["Bearer cmk_secret", "bearer cmk_secret", "BEARER CMK_secret"]) {
      const wtBlocked = await app.request(
        `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open`,
        { method: "GET", headers: { Authorization: authHeader, Accept: "text/html" } },
        env,
      )
      expect(wtBlocked.status).toBe(403)
    }

    const unauthHtml = await app.request(
      `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open?next=/evil`,
      { method: "GET", headers: { Accept: "text/html,application/xhtml+xml", "Sec-Fetch-Site": "none" } },
      env,
    )
    expect(unauthHtml.status).toBe(302)
    expect(unauthHtml.headers.get("location")).toBe(
      `/sign-in?redirect=${encodeURIComponent(`/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open`)}`,
    )
    expect(unauthHtml.headers.get("cache-control")).toBe("private, no-store")

    const unauthJson = await app.request(
      `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open`,
      { method: "GET", headers: { Accept: "application/json" } },
      env,
    )
    expect(unauthJson.status).toBe(401)

    const rateLimitedEnv = makeEnv(pageHostFetch, async () =>
      Response.json({ allowed: false, retryAfterSec: 42 }),
    )
    const limited = await app.request(
      `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/open`,
      { method: "GET", headers: { Cookie: cookie } },
      rateLimitedEnv,
    )
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).toBe("42")
    expect(pageHostFetch).not.toHaveBeenCalled()

    const removedTicket = await app.request(
      `https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${PREVIEW_ID}/ticket`,
      {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://alook.ai", "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env,
    )
    expect([400, 404]).toContain(removedTicket.status)
  })
})

import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { verifyAnalyticsConsentProof } from "@/lib/analytics-consent-server"

const mocks = vi.hoisted(() => ({
  env: { BETTER_AUTH_SECRET: "route-consent-signing-secret", DB: {} },
  userId: undefined as string | undefined,
  recordAnalyticsConsent: vi.fn(),
}))

vi.mock("@/lib/middleware/auth", () => ({
  optionalAuthPolicy: { resolve: async (request: NextRequest) => ({ context: { env: mocks.env, userId: mocks.userId } }) },
}))
vi.mock("@/lib/db", () => ({ getPrimaryDb: () => mocks.env.DB }))
vi.mock("@ameyateams/shared", async original => ({ ...await original<typeof import("@ameyateams/shared")>(), queries: { billing: { recordAnalyticsConsent: mocks.recordAnalyticsConsent } } }))

import { POST } from "./route"

function request(
  body: unknown,
  origin = "https://alook.ai",
  url = "https://alook.ai/api/privacy/analytics-consent",
) {
  return new NextRequest(url, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function readConsentCookies(response: Response) {
  const cookies = response.headers.getSetCookie()
  expect(cookies.map(cookie => cookie.split("=", 1)[0]).sort()).toEqual([
    "alook_analytics_consent",
    "alook_analytics_consent_proof",
  ])
  return {
    readable: cookies.find(cookie => cookie.startsWith("alook_analytics_consent="))!,
    proof: cookies.find(cookie => cookie.startsWith("alook_analytics_consent_proof="))!,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.env.BETTER_AUTH_SECRET = "route-consent-signing-secret"
  mocks.userId = undefined
  mocks.recordAnalyticsConsent.mockResolvedValue({ decision: "granted", revision: 1, sourceVersion: 1 })
})

describe("POST /api/privacy/analytics-consent", () => {
  it.each(["granted", "denied"] as const)("sets the readable and signed %s cookies", async (decision) => {
    const response = await POST(request({ decision }))
    const { readable, proof: signed } = readConsentCookies(response)

    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("no-store, max-age=0")
    expect(await response.json()).toEqual({ decision })
    expect(readable).toContain(`alook_analytics_consent=v1.${decision}`)
    expect(readable).toContain("Path=/")
    expect(readable).toContain("Max-Age=15552000")
    expect(readable).toContain("SameSite=lax")
    expect(readable).toContain("Secure")
    expect(readable).not.toContain("HttpOnly")
    expect(signed).toContain("HttpOnly")
    expect(signed).toContain("Secure")

    const proof = signed.match(/^[^=]+=([^;]+)/u)?.[1]
    await expect(verifyAnalyticsConsentProof(
      proof,
      mocks.env.BETTER_AUTH_SECRET,
    )).resolves.toEqual({ decision, sourceVersion: expect.any(Number) })
  })

  it("allows local HTTP while omitting Secure", async () => {
    const response = await POST(request(
      { decision: "denied" },
      "http://localhost:3000",
      "http://localhost:3000/api/privacy/analytics-consent",
    ))
    expect(response.status).toBe(200)
    const { readable, proof } = readConsentCookies(response)
    expect(readable).not.toContain("Secure")
    expect(proof).not.toContain("Secure")
  })

  it("persists an authenticated decision before issuing its proof", async () => {
    mocks.userId = "owner"
    const response = await POST(request({ decision: "denied" }))
    expect(response.status).toBe(200)
    const proof = readConsentCookies(response).proof.match(/^[^=]+=([^;]+)/u)?.[1]
    const verified = await verifyAnalyticsConsentProof(proof, mocks.env.BETTER_AUTH_SECRET)
    expect(mocks.recordAnalyticsConsent).toHaveBeenCalledWith(
      mocks.env.DB,
      "owner",
      "denied",
      verified?.sourceVersion,
    )
  })

  it("does not accept a revocation when an apparent signed-in session cannot be resolved", async () => {
    const input = new NextRequest("https://alook.ai/api/privacy/analytics-consent", {
      method: "POST",
      headers: {
        Origin: "https://alook.ai",
        "Content-Type": "application/json",
        cookie: "better-auth.session_token=unresolved",
      },
      body: JSON.stringify({ decision: "denied" }),
    })
    const response = await POST(input)
    expect(response.status).toBe(503)
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it("uses the browser origin behind a local reverse proxy", async () => {
    const response = await POST(new NextRequest(
      "https://localhost:3001/api/privacy/analytics-consent",
      {
        method: "POST",
        headers: {
          Origin: "http://127.0.0.1:3000",
          Host: "127.0.0.1:3000",
          "X-Forwarded-Host": "127.0.0.1:3000",
          "X-Forwarded-Proto": "https",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "granted" }),
      },
    ))

    expect(response.status).toBe(200)
    const { readable, proof } = readConsentCookies(response)
    expect(readable).not.toContain("Secure")
    expect(proof).not.toContain("Secure")
  })

  it.each([
    ["cross-origin", request({ decision: "granted" }, "https://evil.example"), 403],
    ["non-HTTP origin", request({ decision: "granted" }, "ftp://alook.ai"), 403],
    ["malformed origin", request({ decision: "granted" }, "not-a-url"), 403],
    ["missing origin", new NextRequest("https://alook.ai/api/privacy/analytics-consent", {
      method: "POST",
      body: JSON.stringify({ decision: "granted" }),
    }), 403],
    ["unknown decision", request({ decision: "maybe" }), 400],
    ["extra fields", request({ decision: "granted", userId: "other" }), 400],
    ["null body", request(null), 400],
  ] as const)("rejects %s", async (_name, input, status) => {
    const response = await POST(input)
    expect(response.status).toBe(status)
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it("rejects malformed JSON", async () => {
    const response = await POST(new NextRequest(
      "https://alook.ai/api/privacy/analytics-consent",
      {
        method: "POST",
        headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
        body: "{",
      },
    ))

    expect(response.status).toBe(400)
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it("fails closed without a signing secret", async () => {
    mocks.env.BETTER_AUTH_SECRET = ""
    const response = await POST(request({ decision: "granted" }))
    expect(response.status).toBe(503)
    expect(response.headers.getSetCookie()).toEqual([])
  })
})

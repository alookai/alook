import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@ameyateams/shared"
import { afterAll, describe, expect, it } from "vitest"
import { randomUUID } from "crypto"
import { signUp, signIn, sessionRequest, sqlRun } from "@ameyateams/test-utils"

const APP_URL = process.env.APP_URL ?? "http://localhost:3000"

const testEmail = `e2e_auth_${randomUUID().slice(0, 8)}@test.local`
const testPassword = "TestPassword123!"
const testName = "E2E Auth User"

describe("auth", () => {
  it("POST /api/auth/sign-up/email creates a user", async () => {
    const res = await signUp(testEmail, testPassword, testName)
    expect([200, 201]).toContain(res.status)
  })

  it("POST /api/auth/sign-in/email returns a session cookie", async () => {
    const cookie = await signIn(testEmail, testPassword)
    expect(cookie).toBeTruthy()
    expect(cookie).toContain("=")
  })

  it("GET /api/community/users/me/profile with session cookie returns user profile", async () => {
    const cookie = await signIn(testEmail, testPassword)
    const res = await sessionRequest("/api/community/users/me/profile", cookie)
    expect(res.status).toBe(200)
    const data = await res.json() as Record<string, unknown>
    expect(data.name).toBe(testName)
  })

  it("GET /api/community/users/me/profile without auth returns 401", async () => {
    const res = await fetch(`${APP_URL}/api/community/users/me/profile`, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) } })
    expect(res.status).toBe(401)
  })

  it("blocks public one-time-token generation and verification", async () => {
    const cookie = await signIn(testEmail, testPassword)
    const generate = await fetch(`${APP_URL}/api/auth/one-time-token/generate`, {
      headers: {
        Cookie: cookie,
        Origin: new URL(APP_URL).origin,
      },
    })
    expect(generate.status).toBe(404)

    const verify = await fetch(`${APP_URL}/api/auth/one-time-token/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: new URL(APP_URL).origin,
      },
      body: JSON.stringify({ token: "not-a-public-token" }),
    })
    expect(verify.status).toBe(404)
  })

  // Cleanup: remove test user created by sign-up
  afterAll(() => {
    try {
      sqlRun(`DELETE FROM "session" WHERE userId IN (SELECT id FROM "user" WHERE email = ?)`, testEmail)
      sqlRun(`DELETE FROM "account" WHERE userId IN (SELECT id FROM "user" WHERE email = ?)`, testEmail)
      sqlRun(`DELETE FROM "user" WHERE email = ?`, testEmail)
    } catch { /* ignore cleanup errors */ }
  })
})

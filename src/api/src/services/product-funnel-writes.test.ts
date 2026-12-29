import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { formatFirstTouchSetCookie } from "@alook/shared/attribution-validation"
import { queries } from "@alook/shared/db"
import type Stripe from "stripe"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import type { ApiEnv } from "../types"
import * as betterAuthService from "./better-auth"
import { createCheckout } from "./billing/service"
import { createCommunityMessage } from "./message-create"
import { pkceChallenge, sha256Hex } from "./native-oauth"

const realDbHolder = vi.hoisted(() => ({ current: null as unknown }))

vi.mock("./db", () => ({
  getDb: () => realDbHolder.current,
  getPrimaryDb: () => realDbHolder.current,
}))

import { app } from "../app"

const TEST_SECRET = "cross-layer-funnel-secret"

function signedSessionCookie(token: string): string {
  const sig = createHmac("sha256", TEST_SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    BETTER_AUTH_URL: "https://alook.ai",
    BETTER_AUTH_SECRET: TEST_SECRET,
    NODE_ENV: "test",
    DB: {} as D1Database,
  } as ApiEnv
}

afterEach(() => {
  realDbHolder.current = null
})

describe("product funnel cross-layer, rollout-skew, and hot-path guarantees", () => {
  it("enforces COMMUNITY_CONTRACT_HEADER through real Hono middleware and writes attribution + first_human_message to SQLite", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true })
    realDbHolder.current = db
    try {
      const now = new Date().toISOString()
      const expiresAt = new Date(Date.now() + 3600_000).toISOString()
      sqlite.prepare("INSERT INTO user (id, name, email, isBot, createdAt) VALUES ('u_real', 'Real', 'real@test.local', 0, ?)").run(now)
      sqlite.prepare("INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES ('s_real', 'tok_real', 'u_real', ?, ?, ?)").run(expiresAt, now, now)
      await queries.productAnalytics.recordSignupBaseline(db, {
        userId: "u_real",
        signupMethod: "unknown",
        appVersion: "0.1.104",
        now,
      })

      const env = makeEnv()
      const cookie = signedSessionCookie("tok_real")
      const payload = JSON.stringify({
        entrySource: "web_landing",
        clientType: "web",
        signupMethod: "google",
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "chatgpt.com",
        utmSource: "chatgpt",
      })

      const missingHeader = await app.request(
        "https://alook.ai/api/community/analytics/attribution",
        {
          method: "POST",
          headers: { Origin: "https://alook.ai", Cookie: cookie, "Content-Type": "application/json" },
          body: payload,
        },
        env,
      )
      expect(missingHeader.status).toBe(400)

      const withHeader = await app.request(
        "https://alook.ai/api/community/analytics/attribution",
        {
          method: "POST",
          headers: {
            Origin: "https://alook.ai",
            Cookie: cookie,
            "Content-Type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
          body: payload,
        },
        env,
      )
      expect(withHeader.status).toBe(200)
      await expect(withHeader.json()).resolves.toEqual({ updated: true })

      const fhmRes = await app.request(
        "https://alook.ai/api/community/analytics/first-human-message",
        {
          method: "POST",
          headers: {
            Origin: "https://alook.ai",
            Cookie: cookie,
            "Content-Type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
          body: JSON.stringify({ conversationType: "channel" }),
        },
        env,
      )
      expect(fhmRes.status).toBe(200)
      await expect(fhmRes.json()).resolves.toEqual({ recorded: true })

      const fhmRepeat = await app.request(
        "https://alook.ai/api/community/analytics/first-human-message",
        {
          method: "POST",
          headers: {
            Origin: "https://alook.ai",
            Cookie: cookie,
            "Content-Type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
          body: JSON.stringify({ conversationType: "dm" }),
        },
        env,
      )
      expect(fhmRepeat.status).toBe(200)
      await expect(fhmRepeat.json()).resolves.toEqual({ recorded: false })

      expect(
        sqlite.prepare("SELECT entry_source, signup_method, first_landing_page, first_human_message_surface FROM user_attribution WHERE user_id = 'u_real'").get(),
      ).toEqual({
        entry_source: "web_landing",
        signup_method: "google",
        first_landing_page: "/blog/openclaw",
        first_human_message_surface: "channel",
      })
    } finally {
      sqlite.close()
    }
  })

  it("executes zero user_attribution SQL on chat message sends and stays 100% fail-open under rollout skew (missing table)", async () => {
    const sqlLog: string[] = []
    const { sqlite, db } = createMigratedDb({
      foreignKeys: true,
      logQuery: (sqlText) => sqlLog.push(sqlText),
    })
    realDbHolder.current = db
    try {
      const now = new Date().toISOString()
      const expiresAt = new Date(Date.now() + 3600_000).toISOString()
      sqlite.prepare("INSERT INTO user (id, name, email, isBot, createdAt) VALUES ('u_human', 'Human', 'h@test.local', 0, ?), ('u_peer', 'Peer', 'p@test.local', 0, ?)").run(now, now)
      sqlite.prepare("INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES ('s_skew', 'tok_skew', 'u_human', ?, ?, ?)").run(expiresAt, now, now)
      sqlite.prepare("INSERT INTO community_channel (id, type, name, creator_id, created_at) VALUES ('ch_dm', 'dm', 'dm', 'u_human', ?)").run(now)
      sqlite.prepare("INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES ('m_skew', 'u_human', 'Mac', 'offline', ?, ?)").run(now, now)
      sqlite.prepare("INSERT INTO community_machine_credential (id, machine_id, user_id, credential_hash, do_name, created_at) VALUES ('cred_skew', 'm_skew', 'u_human', 'hash_skew', 'do_skew', ?)").run(now)
      sqlite.prepare("INSERT OR REPLACE INTO billing_price (price_id, plan_id, enabled) VALUES ('price_studio_1', 'studio', 1)").run()

      const msgDeps = { db, env: {} as never, broadcast: vi.fn(async () => {}) } as never
      sqlLog.length = 0
      const m1 = await createCommunityMessage(msgDeps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "dm", channelId: "ch_dm", otherUserId: "u_peer" },
        body: { content: "hello" },
        source: "web",
        deferBroadcast: true,
      })
      const m2 = await createCommunityMessage(msgDeps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "dm", channelId: "ch_dm", otherUserId: "u_peer" },
        body: { content: "second" },
        source: "web",
        deferBroadcast: true,
      })
      expect(m1.ok).toBe(true)
      expect(m2.ok).toBe(true)
      expect(sqlLog.filter((s) => s.includes("user_attribution"))).toEqual([])

      // Simulate Workers deployed before D1 migration 0164 applies:
      // 1) Chat & daemon ready run directly against a DB without user_attribution.
      sqlite.exec("DROP TABLE user_attribution")

      const m3 = await createCommunityMessage(msgDeps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "dm", channelId: "ch_dm", otherUserId: "u_peer" },
        body: { content: "still works without 0164" },
        source: "web",
        deferBroadcast: true,
      })
      expect(m3.ok).toBe(true)

      const epochRes = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
        type: "ready",
        epoch: { userId: "u_human", machineId: "m_skew", credentialHash: "hash_skew" },
        metadata: {},
      })
      expect(epochRes.type).toBe("transitioned")

      // 2) Best-effort attribution & checkout writes stay fail-open when D1 reports missing table.
      const missingTableErr = new Error("D1_ERROR: no such table: user_attribution")
      const spyCheckout = vi.spyOn(queries.productAnalytics, "recordFirstCheckout").mockRejectedValueOnce(missingTableErr)
      const spyEnrich = vi.spyOn(queries.productAnalytics, "enrichUserAttribution").mockRejectedValueOnce(missingTableErr)
      const spyFirstMsg = vi.spyOn(queries.productAnalytics, "recordFirstHumanMessage").mockRejectedValueOnce(missingTableErr)
      try {
        const stripe = {
          prices: {
            retrieve: vi.fn(async () => ({
              id: "price_studio_1",
              livemode: false,
              active: true,
              type: "recurring",
              unit_amount: 1900,
              currency: "usd",
              recurring: { interval: "month", interval_count: 1 },
              product: { id: "prod_studio", deleted: false, active: true },
            })),
          },
          customers: { create: vi.fn(async () => ({ id: "cus_skew_1", livemode: false })) },
          checkout: {
            sessions: {
              list: vi.fn(() => ({ async *[Symbol.asyncIterator]() {} })),
              create: vi.fn(async () => ({
                id: "cs_skew_1",
                livemode: false,
                status: "open",
                url: "https://checkout.stripe.com/c/pay/cs_skew_1",
                customer: "cus_skew_1",
              })),
            },
          },
        } as unknown as Stripe
        const checkout = await createCheckout(
          db,
          stripe,
          { STRIPE_SECRET_KEY: "sk_test", STRIPE_RETURN_ORIGIN: "https://alook.ai", BETTER_AUTH_URL: "https://alook.ai" } as never,
          "u_human",
          "h@test.local",
          "price_studio_1",
        )
        expect(checkout.url).toBe("https://checkout.stripe.com/c/pay/cs_skew_1")

        const env = makeEnv()
        const headers = {
          Origin: "https://alook.ai",
          Cookie: signedSessionCookie("tok_skew"),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        }
        const attrSkew = await app.request(
          "https://alook.ai/api/community/analytics/attribution",
          { method: "POST", headers, body: JSON.stringify({ entrySource: "web_direct", clientType: "web" }) },
          env,
        )
        expect(attrSkew.status).toBe(200)
        await expect(attrSkew.json()).resolves.toEqual({ updated: false })

        const fhmSkew = await app.request(
          "https://alook.ai/api/community/analytics/first-human-message",
          { method: "POST", headers, body: JSON.stringify({ conversationType: "dm" }) },
          env,
        )
        expect(fhmSkew.status).toBe(200)
        await expect(fhmSkew.json()).resolves.toEqual({ recorded: false })
      } finally {
        spyCheckout.mockRestore()
        spyEnrich.mockRestore()
        spyFirstMsg.mockRestore()
      }
    } finally {
      sqlite.close()
    }
  })

  it("stamps first_checkout_* write-once on user_attribution when createCheckout opens a session", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true })
    try {
      const now = "2026-04-20T10:00:00.000Z"
      sqlite.prepare("INSERT INTO user (id, name, email, isBot, createdAt) VALUES ('u_buyer', 'Buyer', 'buyer@test.local', 0, ?)").run(now)
      sqlite.prepare("INSERT OR REPLACE INTO billing_price (price_id, plan_id, enabled) VALUES ('price_studio_1', 'studio', 1)").run()
      await queries.productAnalytics.recordSignupBaseline(db, {
        userId: "u_buyer",
        signupMethod: "google",
        appVersion: "0.1.104",
        now,
      })

      const stripe = {
        prices: {
          retrieve: vi.fn(async () => ({
            id: "price_studio_1",
            livemode: false,
            active: true,
            type: "recurring",
            unit_amount: 1900,
            currency: "usd",
            recurring: { interval: "month", interval_count: 1 },
            product: { id: "prod_studio", deleted: false, active: true },
          })),
        },
        customers: { create: vi.fn(async () => ({ id: "cus_buyer_1", livemode: false })) },
        checkout: {
          sessions: {
            list: vi.fn(() => ({ async *[Symbol.asyncIterator]() {} })),
            create: vi.fn(async () => ({
              id: "cs_test_1",
              livemode: false,
              status: "open",
              url: "https://checkout.stripe.com/c/pay/cs_test_1",
              customer: "cus_buyer_1",
            })),
          },
        },
      } as unknown as Stripe

      const res = await createCheckout(
        db,
        stripe,
        { STRIPE_SECRET_KEY: "sk_test", STRIPE_RETURN_ORIGIN: "https://alook.ai", BETTER_AUTH_URL: "https://alook.ai" } as never,
        "u_buyer",
        "buyer@test.local",
        "price_studio_1",
      )
      expect(res.url).toBe("https://checkout.stripe.com/c/pay/cs_test_1")

      expect(
        sqlite.prepare("SELECT first_checkout_plan_id, first_checkout_app_version FROM user_attribution WHERE user_id = 'u_buyer'").get(),
      ).toMatchObject({
        first_checkout_plan_id: "studio",
        first_checkout_app_version: expect.any(String),
      })
    } finally {
      sqlite.close()
    }
  })

  it("hydrates pendingFirstHumanMessage on GET /users/me/profile only for recent unactivated attributed humans and stays fail-open under rollout skew", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true })
    realDbHolder.current = db
    try {
      const now = new Date().toISOString()
      const oldCreatedAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString()
      const expiresAt = new Date(Date.now() + 3600_000).toISOString()
      sqlite.prepare("INSERT INTO user (id, name, email, discriminator, isBot, createdAt) VALUES ('u_pending', 'Pending', 'p@test.local', '0001', 0, ?), ('u_activated', 'Activated', 'a@test.local', '0002', 0, ?), ('u_legacy', 'Legacy', 'l@test.local', '0003', 0, ?), ('u_old', 'Old', 'o@test.local', '0004', 0, ?)").run(now, now, now, oldCreatedAt)
      sqlite.prepare("INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES ('s1', 'tok_pending', 'u_pending', ?, ?, ?), ('s2', 'tok_activated', 'u_activated', ?, ?, ?), ('s3', 'tok_legacy', 'u_legacy', ?, ?, ?), ('s4', 'tok_old', 'u_old', ?, ?, ?)").run(expiresAt, now, now, expiresAt, now, now, expiresAt, now, now, expiresAt, now, now)

      await queries.productAnalytics.recordSignupBaseline(db, { userId: "u_pending", signupMethod: "google", appVersion: "0.1.109", entrySource: "web_landing", now })
      await queries.productAnalytics.recordSignupBaseline(db, { userId: "u_activated", signupMethod: "google", appVersion: "0.1.109", entrySource: "web_landing", now })
      await queries.productAnalytics.recordFirstHumanMessage(db, { userId: "u_activated", conversationType: "dm", appVersion: "0.1.109", now })
      await queries.productAnalytics.recordSignupBaseline(db, { userId: "u_old", signupMethod: "email", appVersion: "0.1.100", entrySource: "web_direct", now: oldCreatedAt })

      const env = makeEnv()
      const headers = (token: string) => ({
        Origin: "https://alook.ai",
        Cookie: signedSessionCookie(token),
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      })

      const pendingRes = await app.request("https://alook.ai/api/community/users/me/profile", { headers: headers("tok_pending") }, env)
      expect(pendingRes.status).toBe(200)
      await expect(pendingRes.json()).resolves.toMatchObject({ id: "u_pending", pendingFirstHumanMessage: "web_landing" })

      const activatedRes = await app.request("https://alook.ai/api/community/users/me/profile", { headers: headers("tok_activated") }, env)
      expect(activatedRes.status).toBe(200)
      expect(await activatedRes.json()).not.toHaveProperty("pendingFirstHumanMessage")

      const legacyRes = await app.request("https://alook.ai/api/community/users/me/profile", { headers: headers("tok_legacy") }, env)
      expect(legacyRes.status).toBe(200)
      expect(await legacyRes.json()).not.toHaveProperty("pendingFirstHumanMessage")

      const oldRes = await app.request("https://alook.ai/api/community/users/me/profile", { headers: headers("tok_old") }, env)
      expect(oldRes.status).toBe(200)
      expect(await oldRes.json()).not.toHaveProperty("pendingFirstHumanMessage")

      // Rollout skew: missing user_attribution table must never break /users/me/profile
      const skewSpy = vi
        .spyOn(queries.communityBatchReads, "batchReadSelfProfile")
        .mockRejectedValueOnce(new Error("D1_ERROR: no such table: user_attribution"))
      try {
        const skewRes = await app.request("https://alook.ai/api/community/users/me/profile", { headers: headers("tok_pending") }, env)
        expect(skewRes.status).toBe(200)
        expect(await skewRes.json()).not.toHaveProperty("pendingFirstHumanMessage")
      } finally {
        skewSpy.mockRestore()
      }
    } finally {
      sqlite.close()
    }
  })

  it(
    "enriches desktop OAuth signup from alook_ft in /auth/native/callback and preserves it across /native/exchange",
    async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true })
    realDbHolder.current = db
    const now = new Date().toISOString()
    const expiresAt = new Date(Date.now() + 3600_000).toISOString()
    const attemptId = `native_${"d".repeat(24)}`
    const state = "s".repeat(43)
    const verifier = "v".repeat(43)
    const ott = "t".repeat(32)
    let signupCallbackUrl = ""

    const authSpy = vi.spyOn(betterAuthService, "getAuth").mockReturnValue({
      api: {
        signInSocial: vi.fn(async (input: { body: { newUserCallbackURL: string } }) => {
          signupCallbackUrl = input.body.newUserCallbackURL
          return { response: { url: "https://accounts.google.com/o/oauth2/v2/auth" }, headers: new Headers() }
        }),
        generateOneTimeToken: vi.fn(async () => ({
          response: { token: ott },
          headers: new Headers(),
        })),
        verifyOneTimeToken: vi.fn(async () => ({
          response: { user: { id: "u_desk_ft", createdAt: now } },
          headers: new Headers(),
        })),
      },
    } as never)

    try {
      sqlite.prepare(
        "INSERT INTO user (id, name, email, isBot, createdAt) VALUES ('u_desk_ft', 'Desk', 'desk@test.local', 0, ?)",
      ).run(now)
      sqlite.prepare(
        "INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) "
          + "VALUES ('s_desk', 'tok_desk', 'u_desk_ft', ?, ?, ?)",
      ).run(expiresAt, now, now)
      await queries.productAnalytics.recordSignupBaseline(db, {
        userId: "u_desk_ft",
        signupMethod: "google",
        appVersion: "0.1.118",
        now,
      })
      await queries.nativeOauth.registerAttempt(db, {
        id: attemptId,
        instanceKeyHash: await sha256Hex("desktop-instance"),
        stateHash: await sha256Hex(state),
        pkceChallenge: await pkceChallenge(verifier),
        provider: "google",
        platform: "macos",
        redirectPath: "/c/me",
      })

      const env = makeEnv()
      const startRes = await app.request(
        `https://alook.ai/auth/native/start?attempt=${attemptId}`,
        {},
        env,
      )
      expect(startRes.status).toBe(302)
      const bindPair = startRes.headers.getSetCookie()
        .find((c) => c.startsWith("alook_native_oauth_bind="))!
        .split(";", 1)[0]!
      const ftPair = formatFirstTouchSetCookie({
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "chatgpt.com",
        utmSource: "chatgpt",
        utmMedium: "referral",
        utmCampaign: "desktop-oauth",
        utmContent: null,
        utmTerm: null,
        firstTouchAt: now,
      }, true)!.split(";", 1)[0]!

      const cbRes = await app.request(
        signupCallbackUrl,
        { headers: { Cookie: `${bindPair}; ${signedSessionCookie("tok_desk")}; ${ftPair}` } },
        env,
      )
      expect(cbRes.status).toBe(302)
      expect(cbRes.headers.getSetCookie()).toContain(
        "__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure",
      )

      const afterCallback = sqlite.prepare(
        "SELECT entry_source, client_type, signup_method, first_landing_page, "
          + "first_referrer_host, utm_source, utm_campaign, first_touch_at, attributed_at "
          + "FROM user_attribution WHERE user_id = 'u_desk_ft'",
      ).get() as Record<string, unknown>
      expect(afterCallback).toMatchObject({
        entry_source: "desktop",
        client_type: "desktop",
        signup_method: "google",
        first_landing_page: "/blog/openclaw",
        first_referrer_host: "chatgpt.com",
        utm_source: "chatgpt",
        utm_campaign: "desktop-oauth",
        first_touch_at: now,
      })
      expect(afterCallback.attributed_at).toEqual(expect.any(String))

      const exchangeRes = await app.request(
        "https://alook.ai/api/auth/native/exchange",
        {
          method: "POST",
          headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
          body: JSON.stringify({ attemptId, state, verifier, code: ott }),
        },
        env,
      )
      expect(exchangeRes.status).toBe(200)

      const afterExchange = sqlite.prepare(
        "SELECT entry_source, client_type, signup_method, first_landing_page, "
          + "first_referrer_host, utm_source, utm_campaign, first_touch_at, attributed_at "
          + "FROM user_attribution WHERE user_id = 'u_desk_ft'",
      ).get()
      expect(afterExchange).toEqual(afterCallback)
    } finally {
      authSpy.mockRestore()
      sqlite.close()
    }
  })
})

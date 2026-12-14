import { createHmac } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Hono } from "hono"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { app } from "./app"
import { requireCookieHumanAuth, requireHumanAuth } from "./middleware/auth"
import { resolveBotActor } from "./services/bot-auth"
import {
  API_SESSION_ACCOUNT_HEADER,
  API_SESSION_ACCOUNT_MISMATCH_HEADER,
  verifyCompactSessionDataCookie,
} from "./services/session-auth"
import type { ApiEnv, AppEnv } from "./types"

const TEST_SECRET = "wave1-budget-gate-secret-364"
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../web/migrations")

interface BudgetCounters {
  d1Waves: number
  d1Queries: number
  sqlLog: string[]
  withSessionModes: string[]
  wsDoRpcs: Array<{ path: string; method: string; body: unknown }>
}

function createBudgetedD1(sqlite: DatabaseSync) {
  const counters: BudgetCounters = {
    d1Waves: 0,
    d1Queries: 0,
    sqlLog: [],
    withSessionModes: [],
    wsDoRpcs: [],
  }
  let inFlight = 0
  let waveOpen = false

  const enterWave = async <T>(fn: () => T): Promise<T> => {
    if (!waveOpen) {
      counters.d1Waves += 1
      waveOpen = true
    }
    inFlight += 1
    await Promise.resolve()
    try {
      return fn()
    } finally {
      inFlight -= 1
      if (inFlight === 0) waveOpen = false
    }
  }

  const normalizeBindings = (args: unknown[]): SQLInputValue[] =>
    args.map((v) => (typeof v === "boolean" ? Number(v) : (v as SQLInputValue)))

  const d1 = {
    withSession(mode?: string) {
      counters.withSessionModes.push(mode ?? "default")
      return d1
    },
    prepare(sqlText: string) {
      let params: SQLInputValue[] = []
      const stmt = {
        bind(...args: unknown[]) {
          params = normalizeBindings(args)
          return stmt
        },
        all() {
          return enterWave(() => {
            counters.d1Queries += 1
            counters.sqlLog.push(sqlText)
            const results = sqlite.prepare(sqlText).all(...params)
            return { success: true, results, meta: { changes: 0, last_row_id: 0 } }
          })
        },
        first() {
          return enterWave(() => {
            counters.d1Queries += 1
            counters.sqlLog.push(sqlText)
            return sqlite.prepare(sqlText).get(...params) ?? null
          })
        },
        run() {
          return enterWave(() => {
            counters.d1Queries += 1
            counters.sqlLog.push(sqlText)
            const r = sqlite.prepare(sqlText).run(...params)
            return { success: true, results: [], meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }
          })
        },
        raw() {
          return enterWave(() => {
            counters.d1Queries += 1
            counters.sqlLog.push(sqlText)
            const s = sqlite.prepare(sqlText)
            s.setReturnArrays(true)
            return s.all(...params)
          })
        },
      }
      return stmt
    },
    async batch(stmts: Array<{ all: () => Promise<unknown> }>) {
      return enterWave(() => Promise.all(stmts.map((s) => s.all())))
    },
    async exec(sqlText: string) {
      return enterWave(() => {
        counters.d1Queries += 1
        counters.sqlLog.push(sqlText)
        sqlite.exec(sqlText)
        return { count: 1, duration: 0 }
      })
    },
  } as unknown as D1Database

  const reset = () => {
    counters.d1Waves = 0
    counters.d1Queries = 0
    counters.sqlLog.length = 0
    counters.withSessionModes.length = 0
    counters.wsDoRpcs.length = 0
    inFlight = 0
    waveOpen = false
  }

  return { d1, counters, reset }
}

describe("Issue #364 Wave 1 hard D1-wave / D1-query / DO-RPC budget gates (alook-api)", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv
  let runnerKeyBearer: string
  const nowIso = new Date().toISOString()
  const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString()

  const signCookie = (token: string) =>
    `__Secure-better-auth.session_token=${encodeURIComponent(token + "." + createHmac("sha256", TEST_SECRET).update(token).digest("base64"))}`

  const makeSignedSessionDataCookie = (token: string, userId: string, email: string) => {
    const expiresAt = Date.now() + 300_000
    const sessionPayload = {
      session: { token, expiresAt: futureIso },
      user: { id: userId, email, isBot: false },
      version: "1",
    }
    const signingInput = JSON.stringify({ ...sessionPayload, expiresAt })
    const signature = createHmac("sha256", TEST_SECRET).update(signingInput).digest("base64url")
    const encoded = Buffer.from(
      JSON.stringify({ session: sessionPayload, expiresAt, signature }),
    ).toString("base64url")
    return {
      encoded,
      header: `__Secure-better-auth.session_data=${encodeURIComponent(encoded)}`,
    }
  }

  beforeAll(async () => {
    sqlite = new DatabaseSync(":memory:")
    sqlite.exec("PRAGMA foreign_keys = ON;")
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
      sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"))
    }

    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
    )
    const insertSession = sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    )
    const insertMember = sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES (?, 'srv-budget', ?, ?, ?)`,
    )
    const insertMachine = sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'darwin', 'arm64', ?, ?, ?, ?)`,
    )
    const insertBinding = sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES (?, ?, 'claude', 1, ?)`,
    )

    sqlite.exec("BEGIN")
    for (let i = 0; i < 50; i++) {
      insertUser.run(`human-${i}`, `Human ${i}`, `human-${i}@budget.test`, nowIso, nowIso, String(i).padStart(4, "0"), 0, null)
    }
    insertSession.run("sess-0", "tok-human-0", "human-0", futureIso, nowIso, nowIso)
    insertSession.run("sess-1", "tok-human-1", "human-1", futureIso, nowIso, nowIso)
    insertUser.run("outsider", "Outsider", "outsider@budget.test", nowIso, nowIso, "9999", 0, null)
    insertSession.run("sess-outsider", "tok-outsider", "outsider", futureIso, nowIso, nowIso)
    const pastIso = new Date(Date.now() - 60_000).toISOString()
    insertSession.run("sess-expired", "tok-expired", "human-0", pastIso, nowIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv-budget', 'Budget Server', '0001', '', 'human-0', ?)`,
    ).run(nowIso)
    for (let i = 0; i < 50; i++) {
      insertMember.run(`mem-h-${i}`, `human-${i}`, i === 0 ? "owner" : "member", nowIso)
    }
    for (let b = 0; b < 5; b++) {
      const ownerId = `human-${b}`
      const status = b < 3 ? "online" : "offline"
      insertUser.run(`bot-${b}`, `Bot ${b}`, `bot-${b}@bot.alook.ai`, nowIso, nowIso, String(9000 + b), 1, ownerId)
      insertMachine.run(`mach-${b}`, ownerId, `Mach ${b}`, `host-${b}`, status, nowIso, nowIso, nowIso)
      insertBinding.run(`bot-${b}`, `mach-${b}`, nowIso)
      insertMember.run(`mem-b-${b}`, `bot-${b}`, "member", nowIso)
    }
    sqlite.exec("COMMIT")

    budgeted = createBudgetedD1(sqlite)
    env = {
      DB: budgeted.d1,
      NODE_ENV: "production",
      BETTER_AUTH_URL: "https://budget.test",
      BETTER_AUTH_SECRET: TEST_SECRET,
      WS_DO_WORKER: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
          const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : null
          budgeted.counters.wsDoRpcs.push({
            path: new URL(url).pathname,
            method: init?.method ?? "GET",
            body: parsedBody,
          })
          return Response.json({ onlineUserIds: ["human-0", "human-5", "human-10", "bot-4", "foreign-user"] })
        },
      },
    } as unknown as ApiEnv

    const minted = await queries.communityMachine.mintAgentRunnerKey(createDb(budgeted.d1), {
      userId: "human-0",
      machineId: "mach-0",
      agentId: "bot-0",
    })
    runnerKeyBearer = minted.runnerKey
  })

  afterAll(() => {
    sqlite.close()
  })

  beforeEach(() => {
    budgeted.reset()
  })

  it("requireHumanAuth enforces <= 1 primary D1 wave, <= 1 D1 query, 0 DO RPCs with immediate revocation", async () => {
    const probeApp = new Hono<AppEnv>().get("/api/community/servers", requireHumanAuth(), (c) => {
      const auth = c.get("humanAuth")!
      return c.json({ userId: auth.userId, email: auth.email })
    })
    const call = (headers: Record<string, string>) =>
      probeApp.fetch(new Request("https://budget.test/api/community/servers", { headers }), env)

    const res = await call({
      Cookie: signCookie("tok-human-0"),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ userId: "human-0", email: "human-0@budget.test" })
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.withSessionModes).toEqual(["first-primary"])
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // Revocation takes effect immediately on the very next call within 1 wave / 1 query.
    sqlite.prepare("DELETE FROM session WHERE token = 'tok-human-1'").run()
    try {
      budgeted.reset()
      const revoked = await call({
        Cookie: signCookie("tok-human-1"),
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      })
      expect(revoked.status).toBe(401)
      expect(budgeted.counters.d1Waves).toBe(1)
      expect(budgeted.counters.d1Queries).toBe(1)
    } finally {
      sqlite.prepare(
        `INSERT OR REPLACE INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES ('sess-1', 'tok-human-1', 'human-1', ?, ?, ?, NULL, NULL)`,
      ).run(futureIso, nowIso, nowIso)
    }

    // Expired session returns 401 in exact 1 primary D1 wave / 1 query, 0 DO RPCs.
    budgeted.reset()
    const expired = await call({
      Cookie: signCookie("tok-expired"),
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    })
    expect(expired.status).toBe(401)
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // Account mismatch header returns 409 + mismatch header in exact 1 D1 wave / 1 query, 0 DO RPCs.
    budgeted.reset()
    const mismatch = await call({
      Cookie: signCookie("tok-human-0"),
      [API_SESSION_ACCOUNT_HEADER]: "human-1",
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    })
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get(API_SESSION_ACCOUNT_MISMATCH_HEADER)).toBe("1")
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
  })

  it("requireCookieHumanAuth enforces exact 1 primary D1 wave/query, bypasses valid cookie cache off /api/community/*, and clears cookies on deleted sessions", async () => {
    const sessionDataCookie = makeSignedSessionDataCookie("tok-human-0", "human-0", "human-0@budget.test")
    expect(await verifyCompactSessionDataCookie(sessionDataCookie.encoded, TEST_SECRET)).toMatchObject({
      status: "ok",
      sessionToken: "tok-human-0",
      user: { id: "human-0", email: "human-0@budget.test", isBot: false },
    })
    const cachedCookieHeader = `${signCookie("tok-human-0")}; ${sessionDataCookie.header}`

    const probeApp = new Hono<AppEnv>()
      .post("/api/community/billing/portal", requireCookieHumanAuth(), (c) => {
        const auth = c.get("humanAuth")!
        return c.json({ userId: auth.userId, email: auth.email })
      })
      .post("/api/privacy/analytics-consent", requireCookieHumanAuth(), (c) => {
        const auth = c.get("humanAuth")!
        return c.json({ userId: auth.userId, email: auth.email })
      })

    const call = (path: string, headers: Record<string, string>) =>
      probeApp.fetch(new Request(`https://budget.test${path}`, { method: "POST", headers }), env)

    // 1. /api/community/* route hits live primary D1 in exact 1 wave / 1 query.
    budgeted.reset()
    const communityRes = await call("/api/community/billing/portal", {
      Origin: "https://budget.test",
      Cookie: cachedCookieHeader,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    })
    expect(communityRes.status).toBe(200)
    expect(await communityRes.json()).toEqual({ userId: "human-0", email: "human-0@budget.test" })
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.withSessionModes).toEqual(["first-primary"])
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // 2. Non-/api/community/* route ALSO hits live primary D1 in exact 1 wave / 1 query (never cookie cache).
    budgeted.reset()
    const privacyOk = await call("/api/privacy/analytics-consent", {
      Origin: "https://budget.test",
      Cookie: cachedCookieHeader,
    })
    expect(privacyOk.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.withSessionModes).toEqual(["first-primary"])
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // 3. Soft-deleted user on non-/api/community/* route with valid cookie cache is immediately rejected and cookies cleared.
    sqlite.prepare("UPDATE user SET deletedAt = ? WHERE id = 'human-0'").run(nowIso)
    try {
      budgeted.reset()
      const deletedRes = await call("/api/privacy/analytics-consent", {
        Origin: "https://budget.test",
        Cookie: cachedCookieHeader,
      })
      expect(deletedRes.status).toBe(401)
      expect(deletedRes.headers.getSetCookie()).toHaveLength(4)
      expect(budgeted.counters.sqlLog[0]).toMatch(/join "user"/i)
      expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
    } finally {
      sqlite.prepare("UPDATE user SET deletedAt = NULL WHERE id = 'human-0'").run()
      sqlite.prepare(
        `INSERT OR REPLACE INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES ('sess-0', 'tok-human-0', 'human-0', ?, ?, ?, NULL, NULL)`,
      ).run(futureIso, nowIso, nowIso)
    }

    // 4. Revoked/hard-deleted session carrying a stale signed cookie rejects 401 in 1 wave/query (kind: "none", no Set-Cookie).
    budgeted.reset()
    const revokedCookieRes = await call("/api/privacy/analytics-consent", {
      Origin: "https://budget.test",
      Cookie: signCookie("tok-revoked-missing"),
    })
    expect(revokedCookieRes.status).toBe(401)
    expect(revokedCookieRes.headers.getSetCookie()).toHaveLength(0)
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)

    budgeted.reset()
    const cookielessRes = await call("/api/privacy/analytics-consent", {
      Origin: "https://budget.test",
    })
    expect(cookielessRes.status).toBe(401)
    expect(cookielessRes.headers.getSetCookie()).toHaveLength(0)

    // 4b. CSRF failure (cross-origin) rejects with 403 before touching D1 (0 waves / 0 queries / 0 DO RPCs).
    budgeted.reset()
    const csrfBadOrigin = await call("/api/community/billing/portal", {
      Origin: "https://evil.example",
      Cookie: cachedCookieHeader,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    })
    expect(csrfBadOrigin.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(0)
    expect(budgeted.counters.d1Queries).toBe(0)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // 5. Real SQLite bot user (`isBot = 1`) is rejected and cookies cleared.
    sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES ('sess-bot-0', 'tok-bot-0', 'bot-0', ?, ?, ?, NULL, NULL)`,
    ).run(futureIso, nowIso, nowIso)
    try {
      budgeted.reset()
      const botRes = await call("/api/community/billing/portal", {
        Origin: "https://budget.test",
        Cookie: signCookie("tok-bot-0"),
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      })
      expect(botRes.status).toBe(401)
      expect(botRes.headers.getSetCookie()).toHaveLength(4)
      expect(budgeted.counters.d1Waves).toBe(2)
      expect(budgeted.counters.d1Queries).toBe(2)
      expect(budgeted.counters.sqlLog[0]).toMatch(/join "user"/i)
      expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
    } finally {
      sqlite.prepare("DELETE FROM session WHERE id = 'sess-bot-0'").run()
    }
  })

  it("bot crk_ auth (resolveBotActor) enforces exact 1 D1 wave, 1 D1 query, 0 DO RPCs", async () => {
    const db = createDb(budgeted.d1)
    const res = await resolveBotActor(db, `Bearer ${runnerKeyBearer}`)
    expect(res).toMatchObject({
      kind: "bot",
      actor: {
        botUserId: "bot-0",
        ownerUserId: "human-0",
        machineId: "mach-0",
        isActive: true,
      },
    })
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    sqlite.prepare("UPDATE community_bot_binding SET is_active = 0 WHERE user_id = 'bot-0'").run()
    try {
      budgeted.reset()
      const inactive = await resolveBotActor(db, `Bearer ${runnerKeyBearer}`)
      expect(inactive.kind).toBe("error")
      if (inactive.kind === "error") expect(inactive.response.status).toBe(401)
      expect(budgeted.counters.d1Waves).toBe(1)
      expect(budgeted.counters.d1Queries).toBe(1)
      expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
    } finally {
      sqlite.prepare("UPDATE community_bot_binding SET is_active = 1 WHERE user_id = 'bot-0'").run()
    }

    sqlite.prepare("UPDATE user SET deletedAt = ? WHERE id = 'bot-0'").run(nowIso)
    try {
      budgeted.reset()
      const deletedBot = await resolveBotActor(db, `Bearer ${runnerKeyBearer}`)
      expect(deletedBot.kind).toBe("error")
      if (deletedBot.kind === "error") expect(deletedBot.response.status).toBe(401)
      expect(budgeted.counters.d1Waves).toBe(1)
      expect(budgeted.counters.d1Queries).toBe(1)
    } finally {
      sqlite.prepare("UPDATE user SET deletedAt = NULL WHERE id = 'bot-0'").run()
    }

    sqlite.prepare("UPDATE user SET deletedAt = ? WHERE id = 'human-0'").run(nowIso)
    try {
      budgeted.reset()
      const deletedOwner = await resolveBotActor(db, `Bearer ${runnerKeyBearer}`)
      expect(deletedOwner.kind).toBe("error")
      if (deletedOwner.kind === "error") expect(deletedOwner.response.status).toBe(401)
      expect(budgeted.counters.d1Waves).toBe(1)
      expect(budgeted.counters.d1Queries).toBe(1)
    } finally {
      sqlite.prepare("UPDATE user SET deletedAt = NULL WHERE id = 'human-0'").run()
    }

    sqlite.prepare("UPDATE community_agent_runner_key SET revoked_at = ? WHERE agent_id = 'bot-0'").run(nowIso)
    try {
      budgeted.reset()
      const revokedKey = await resolveBotActor(db, `Bearer ${runnerKeyBearer}`)
      expect(revokedKey.kind).toBe("error")
      if (revokedKey.kind === "error") expect(revokedKey.response.status).toBe(401)
      expect(budgeted.counters.d1Waves).toBe(1)
      expect(budgeted.counters.d1Queries).toBe(1)
    } finally {
      sqlite.prepare("UPDATE community_agent_runner_key SET revoked_at = NULL WHERE agent_id = 'bot-0'").run()
    }
  })

  it("GET /api/community/servers/:id/presence enforces exact 2 D1 waves, 2 D1 queries, and 1 ws-do /presence/server RPC across 55 members", async () => {
    const res = await app.fetch(
      new Request("https://budget.test/api/community/servers/srv-budget/presence", {
        method: "GET",
        headers: {
          Cookie: signCookie("tok-human-0"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
      env,
    )
    expect(res.status).toBe(200)
    const body = await res.json() as { online: string[]; offline: string[]; truncated: boolean }
    expect(body.online.sort()).toEqual(["bot-0", "bot-1", "bot-2", "human-0", "human-10", "human-5"])
    expect(body.offline).toHaveLength(47 + 2)
    expect(body.truncated).toBe(false)

    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(1)
    expect(budgeted.counters.wsDoRpcs[0]).toEqual({
      path: "/presence/server",
      method: "POST",
      body: { serverId: "srv-budget" },
    })

    budgeted.reset()
    const nonMemberRes = await app.fetch(
      new Request("https://budget.test/api/community/servers/srv-budget/presence", {
        method: "GET",
        headers: {
          Cookie: signCookie("tok-outsider"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
      env,
    )
    expect(nonMemberRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
  })
})

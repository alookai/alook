import { createHmac } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "@/lib/session-account"

const mocks = vi.hoisted(() => ({
  env: null as Env | null,
  auth: null as ReturnType<typeof import("@/lib/auth").createAuth> | null,
  waitUntil: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({
    env: mocks.env!,
    ctx: { waitUntil: mocks.waitUntil },
  })),
}))

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>()
  return {
    ...actual,
    getAuth: (env: Env) => mocks.auth ?? actual.getAuth(env),
  }
})

import { createAuth } from "@/lib/auth"
import { withAuth } from "@/lib/middleware/auth-policy"
import { cookieHumanAuthPolicy, humanAuthPolicy } from "@/lib/middleware/auth"
import { resolveBotActor } from "@/lib/middleware/community-agent-runner-auth"
import { GET as getServerPresence } from "@/app/api/community/servers/[id]/presence/route"
import { browserCookieHeaders } from "@/test/browser-cookie-jar"

const TEST_SECRET = "wave1-budget-gate-secret-364"
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../migrations")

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
    // Yield a microtask so concurrent Promise.all queries share one wave,
    // while sequential `await q1; await q2;` opens a second wave.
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
      return enterWave(() => {
        // Count each statement in the batch as 1 query within 1 shared wave.
        return Promise.all(stmts.map((s) => s.all()))
      })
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

  const enterAuthOp = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    if (!waveOpen) {
      counters.d1Waves += 1
      waveOpen = true
    }
    inFlight += 1
    await Promise.resolve()
    try {
      counters.d1Queries += 1
      counters.sqlLog.push(label)
      return await fn()
    } finally {
      inFlight -= 1
      if (inFlight === 0) waveOpen = false
    }
  }

  return { d1, counters, reset, enterAuthOp }
}

async function createBudgetedAuth(
  sqlite: DatabaseSync,
  env: Env,
  budgeted: ReturnType<typeof createBudgetedD1>,
) {
  const auth = createAuth({ ...env, DB: sqlite } as unknown as Env)
  const ctx = await auth.$context
  const adapter = ctx.adapter as unknown as Record<string, ((arg: Record<string, unknown>) => Promise<unknown>) | undefined>
  for (const op of ["findOne", "findMany", "create", "update", "delete", "deleteMany"] as const) {
    const orig = adapter[op]?.bind(adapter)
    if (!orig) continue
    adapter[op] = (arg: Record<string, unknown>) => {
      const model = typeof arg?.model === "string" ? arg.model : "unknown"
      const join = arg?.join && typeof arg.join === "object" ? Object.keys(arg.join as Record<string, unknown>) : []
      const label = op === "delete" || op === "deleteMany"
        ? `DELETE FROM "${model}"`
        : join.length > 0
          ? `SELECT "${model}" LEFT JOIN ${join.map((j) => `"${j}"`).join(", ")}`
          : `SELECT "${model}"`
      return budgeted.enterAuthOp(label, () => orig(arg))
    }
  }
  return { auth, ctx }
}

describe("Issue #364 Wave 1 hard D1-wave / D1-query / DO-RPC budget gates", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: Env
  let sessionCookieName: string
  let runnerKeyBearer: string
  const nowIso = new Date().toISOString()
  const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString()

  const signCookie = (token: string) =>
    `${sessionCookieName}=${encodeURIComponent(token + "." + createHmac("sha256", TEST_SECRET).update(token).digest("base64"))}`

  beforeAll(async () => {
    sqlite = new DatabaseSync(":memory:")
    sqlite.exec("PRAGMA foreign_keys = ON;")
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
      sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"))
    }

    // Seed 50 humans, 5 bots (3 online, 2 offline), 1 server with all 55 members.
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
    } as unknown as Env
    mocks.env = env

    const { auth, ctx } = await createBudgetedAuth(sqlite, env, budgeted)
    mocks.auth = auth
    sessionCookieName = ctx.authCookies.sessionToken.name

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

  it("humanAuthPolicy enforces <= 1 D1 wave, <= 1 D1 query, 0 DO RPCs with immediate revocation", async () => {
    const handler = withAuth(humanAuthPolicy, async (_req, ctx) =>
      NextResponse.json({ userId: ctx.userId, email: ctx.email }),
    )
    const req = new NextRequest("https://budget.test/api/community/servers", {
      headers: {
        Cookie: signCookie("tok-human-0"),
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    })

    const res = await handler(req)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ userId: "human-0", email: "human-0@budget.test" })
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.withSessionModes).toEqual([])
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // Revocation takes effect immediately on the very next call within 1 wave / 1 query.
    sqlite.prepare("DELETE FROM session WHERE token = 'tok-human-1'").run()
    try {
      budgeted.reset()
      const revoked = await handler(new NextRequest("https://budget.test/api/community/servers", {
        headers: {
          Cookie: signCookie("tok-human-1"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }))
      expect(revoked.status).toBe(401)
      expect(budgeted.counters.d1Waves).toBe(1)
      expect(budgeted.counters.d1Queries).toBe(1)
    } finally {
      sqlite.prepare(
        `INSERT OR REPLACE INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES ('sess-1', 'tok-human-1', 'human-1', ?, ?, ?, NULL, NULL)`,
      ).run(futureIso, nowIso, nowIso)
    }

    // Expired session returns 401 via 1 session LEFT JOIN user read (+ Better Auth's
    // one-time expired-session DELETE cleanup); subsequent replay takes exact 1 wave / 1 query.
    try {
      budgeted.reset()
      const expired = await handler(new NextRequest("https://budget.test/api/community/servers", {
        headers: {
          Cookie: signCookie("tok-expired"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }))
      expect(expired.status).toBe(401)
      expect(budgeted.counters.sqlLog[0]).toMatch(/left join "user"/i)
      expect(budgeted.counters.sqlLog.some((s) => /^delete /i.test(s))).toBe(true)
      expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

      budgeted.reset()
      const expiredReplay = await handler(new NextRequest("https://budget.test/api/community/servers", {
        headers: {
          Cookie: signCookie("tok-expired"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }))
      expect(expiredReplay.status).toBe(401)
      expect(budgeted.counters.d1Waves).toBe(1)
      expect(budgeted.counters.d1Queries).toBe(1)
      expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
    } finally {
      sqlite.prepare(
        `INSERT OR REPLACE INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES ('sess-expired', 'tok-expired', 'human-0', ?, ?, ?, NULL, NULL)`,
      ).run(new Date(Date.now() - 60_000).toISOString(), nowIso, nowIso)
    }

    // X-Alook-Session-Account mismatch returns 409 + mismatch header in exact 1 D1 wave / 1 query, 0 DO RPCs.
    budgeted.reset()
    const mismatch = await handler(new NextRequest("https://budget.test/api/community/servers", {
      headers: {
        Cookie: signCookie("tok-human-0"),
        [SESSION_ACCOUNT_HEADER]: "human-1",
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    }))
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get(SESSION_ACCOUNT_MISMATCH_HEADER)).toBe("1")
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
  })

  it("cookieHumanAuthPolicy enforces exact 1 primary D1 wave/query, bypasses cookie cache off /api/community/*, and clears cookies on revoked/bot/deleted sessions", async () => {
    // First obtain a valid signed session_data cookie cache via Better Auth.
    const seeded = await mocks.auth!.api.getSession({
      headers: new Headers({ Cookie: signCookie("tok-human-0") }),
      returnHeaders: true,
    })
    const cachedCookieHeader = browserCookieHeaders(
      new Headers({ Cookie: signCookie("tok-human-0") }),
      seeded.headers,
    ).get("Cookie")!

    const handler = withAuth(cookieHumanAuthPolicy, async (_req, ctx) =>
      NextResponse.json({ userId: ctx.userId, email: ctx.email }),
    )

    // 1. /api/community/* route hits live primary D1 directly (no replica withSession) in exactly 1 wave / 1 query.
    budgeted.reset()
    const communityRes = await handler(new NextRequest("https://budget.test/api/community/billing/portal", {
      method: "POST",
      headers: {
        Origin: "https://budget.test",
        Cookie: cachedCookieHeader,
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    }))
    expect(communityRes.status).toBe(200)
    expect(await communityRes.json()).toEqual({ userId: "human-0", email: "human-0@budget.test" })
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.withSessionModes).toEqual([])
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // 2. Non-/api/community/* route ALSO hits live primary D1 in exactly 1 wave / 1 query (never cookie cache).
    budgeted.reset()
    const privacyOk = await handler(new NextRequest("https://budget.test/api/privacy/analytics-consent", {
      method: "POST",
      headers: {
        Origin: "https://budget.test",
        Cookie: cachedCookieHeader,
      },
    }))
    expect(privacyOk.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)
    expect(budgeted.counters.withSessionModes).toEqual([])
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // 3. Soft-deleted user on non-/api/community/* route with valid cookie cache is immediately rejected and cookies cleared.
    sqlite.prepare("UPDATE user SET deletedAt = ? WHERE id = 'human-0'").run(nowIso)
    try {
      budgeted.reset()
      const deletedRes = await handler(new NextRequest("https://budget.test/api/privacy/analytics-consent", {
        method: "POST",
        headers: {
          Origin: "https://budget.test",
          Cookie: cachedCookieHeader,
        },
      }))
      expect(deletedRes.status).toBe(401)
      expect(deletedRes.headers.getSetCookie()).toHaveLength(4)
      expect(budgeted.counters.sqlLog[0]).toMatch(/left join "user"/i)
      expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
    } finally {
      sqlite.prepare("UPDATE user SET deletedAt = NULL WHERE id = 'human-0'").run()
      // Restore session row deleted by best-effort signOut above.
      sqlite.prepare(
        `INSERT OR REPLACE INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES ('sess-0', 'tok-human-0', 'human-0', ?, ?, ?, NULL, NULL)`,
      ).run(futureIso, nowIso, nowIso)
    }

    // 4. Revoked/hard-deleted session carrying a stale signed cookie clears auth cookies (while cookieless 401 emits 0).
    budgeted.reset()
    const revokedCookieRes = await handler(new NextRequest("https://budget.test/api/privacy/analytics-consent", {
      method: "POST",
      headers: {
        Origin: "https://budget.test",
        Cookie: signCookie("tok-revoked-missing"),
      },
    }))
    expect(revokedCookieRes.status).toBe(401)
    expect(revokedCookieRes.headers.getSetCookie()).toHaveLength(4)
    expect(budgeted.counters.d1Waves).toBe(1)
    expect(budgeted.counters.d1Queries).toBe(1)

    budgeted.reset()
    const cookielessRes = await handler(new NextRequest("https://budget.test/api/privacy/analytics-consent", {
      method: "POST",
      headers: { Origin: "https://budget.test" },
    }))
    expect(cookielessRes.status).toBe(401)
    expect(cookielessRes.headers.getSetCookie()).toHaveLength(0)

    // 4b. CSRF failure (cross-origin or non-POST) rejects with 403 before touching D1 (0 waves / 0 queries / 0 DO RPCs).
    budgeted.reset()
    const csrfBadOrigin = await handler(new NextRequest("https://budget.test/api/community/billing/portal", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        Cookie: cachedCookieHeader,
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    }))
    expect(csrfBadOrigin.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(0)
    expect(budgeted.counters.d1Queries).toBe(0)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)

    // 5. Real SQLite bot user (`isBot = 1` integer coerced to boolean true via JOIN) is rejected and cookies cleared.
    sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES ('sess-bot-0', 'tok-bot-0', 'bot-0', ?, ?, ?, NULL, NULL)`,
    ).run(futureIso, nowIso, nowIso)
    try {
      budgeted.reset()
      const botRes = await handler(new NextRequest("https://budget.test/api/community/billing/portal", {
        method: "POST",
        headers: {
          Origin: "https://budget.test",
          Cookie: signCookie("tok-bot-0"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }))
      expect(botRes.status).toBe(401)
      expect(botRes.headers.getSetCookie()).toHaveLength(4)
      expect(budgeted.counters.sqlLog[0]).toMatch(/left join "user"/i)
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

    // Revoking binding immediately rejects with 401 in exact 1 wave / 1 query.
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

    // Soft-deleted bot immediately rejects with 401 in exact 1 wave / 1 query.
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

    // Soft-deleted bot owner immediately rejects with 401 in exact 1 wave / 1 query.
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

    // Revoked runner key (revoked_at set) immediately rejects with 401 in exact 1 wave / 1 query.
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

  it("GET /api/community/servers/[id]/presence enforces exact 2 D1 waves, 2 D1 queries, and 1 ws-do /presence/server RPC across 55 members", async () => {
    const req = new NextRequest("https://budget.test/api/community/servers/srv-budget/presence", {
      method: "GET",
      headers: {
        Cookie: signCookie("tok-human-0"),
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    })

    const res = await getServerPresence(req, { params: Promise.resolve({ id: "srv-budget" }) })
    expect(res.status).toBe(200)
    const body = await res.json() as { online: string[]; offline: string[]; truncated: boolean }
    // 3 online humans (human-0, human-5, human-10) + 3 online bots (bot-0, bot-1, bot-2);
    // stale bot-4 and foreign-user from room:server must be excluded.
    expect(body.online.sort()).toEqual(["bot-0", "bot-1", "bot-2", "human-0", "human-10", "human-5"])
    expect(body.offline).toHaveLength(47 + 2)
    expect(body.truncated).toBe(false)

    // Hard regression budgets:
    // Wave 1: humanAuthPolicy (1 query: session LEFT JOIN user)
    // Wave 2: getServerPresenceRoster (1 query: scoped member + bot/machine LEFT JOINs)
    // DO RPC: 1 single POST /presence/server (O(1), never O(N) user DO fan-out)
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(1)
    expect(budgeted.counters.wsDoRpcs[0]).toEqual({
      path: "/presence/server",
      method: "POST",
      body: { serverId: "srv-budget" },
    })

    // Non-member probe returns 403 in exact 2 D1 waves (1 auth + 1 caller-first roster seek) and 0 DO RPCs.
    budgeted.reset()
    const nonMemberRes = await getServerPresence(
      new NextRequest("https://budget.test/api/community/servers/srv-budget/presence", {
        method: "GET",
        headers: {
          Cookie: signCookie("tok-outsider"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
      { params: Promise.resolve({ id: "srv-budget" }) },
    )
    expect(nonMemberRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)
    expect(budgeted.counters.wsDoRpcs).toHaveLength(0)
  })
})

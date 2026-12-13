import rawContractInput0 from "../../migrations/0001_schema.sql?raw"
import rawContractInput1 from "../../migrations/0035_device_code_table.sql?raw"
import { DatabaseSync } from "node:sqlite"
import { createHmac } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { createAuth } from "./auth"
import { browserCookieHeaders } from "@/test/browser-cookie-jar"

const secret = "fixture-only-navigation-session-secret-163"
afterEach(() => vi.restoreAllMocks())

describe("independent-request signed session refresh", () => {

  it("uses real BetterAuth and SQLite to avoid a second lookup after an expired cache refresh", async () => {
    const sqlite = new DatabaseSync(":memory:")
    try {
      sqlite.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT, emailVerified INTEGER, image TEXT, createdAt INTEGER, updatedAt INTEGER, discriminator TEXT, isBot INTEGER, deletedAt TEXT);
        CREATE TABLE session (id TEXT PRIMARY KEY, token TEXT, userId TEXT, expiresAt INTEGER, createdAt INTEGER, updatedAt INTEGER, ipAddress TEXT, userAgent TEXT);`)
      sqlite.exec(rawContractInput0)
      sqlite.exec(rawContractInput1)
      const now = Date.now()
      sqlite.prepare("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("viewer-a", "Viewer", "fixture@example.test", 1, null, new Date(now).toISOString(), new Date(now).toISOString(), "0001", 0, null)
      sqlite.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("session-a", "fixture-token", "viewer-a", new Date(now + 30 * 86400000).toISOString(), new Date(now).toISOString(), new Date(now).toISOString(), null, null)
      const auth = createAuth({ DB: sqlite, NODE_ENV: "production", BETTER_AUTH_URL: "https://fixture.test", BETTER_AUTH_SECRET: secret } as unknown as Env)
      const context = await auth.$context
      const find = vi.spyOn(context.internalAdapter, "findSession")
      const signed = encodeURIComponent("fixture-token." + createHmac("sha256", secret).update("fixture-token").digest("base64"))
      const first = new NextRequest("https://fixture.test/c", { headers: { Cookie: `${context.authCookies.sessionToken.name}=${signed}` } })
      const initial = await auth.api.getSession({ headers: first.headers, returnHeaders: true })
      expect(initial.response?.user.id).toBe("viewer-a")
      expect(find).toHaveBeenCalledTimes(1)
      const cached = browserCookieHeaders(first.headers, initial.headers).get("Cookie")!
      find.mockClear()
      await auth.api.getSession({ headers: new Headers({ Cookie: cached }) })
      expect(find).not.toHaveBeenCalled()
      vi.spyOn(Date, "now").mockReturnValue(now + 301000)
      const stale = new NextRequest(first, { headers: { Cookie: cached } })
      const refresh = await auth.api.getSession({ headers: stale.headers, returnHeaders: true })
      expect(refresh.response?.user.id).toBe("viewer-a")
      expect(find).toHaveBeenCalledTimes(1)
      await auth.api.getSession({ headers: stale.headers })
      expect(find).toHaveBeenCalledTimes(2)
      const forwarded = browserCookieHeaders(stale.headers, refresh.headers)
      const session = await auth.api.getSession({ headers: new Headers({ Cookie: forwarded.get("Cookie")! }) })
      expect(session?.user.id).toBe("viewer-a")
      expect(find).toHaveBeenCalledTimes(2)
      const absent = await auth.api.getSession({ headers: new Headers() })
      expect(absent).toBeNull()
      const onlyCache = new NextRequest(stale, { headers: { Cookie: forwarded.get("Cookie")! } })
      onlyCache.cookies.delete(context.authCookies.sessionToken.name)
      expect(await auth.api.getSession({ headers: onlyCache.headers })).toBeNull()
      sqlite.prepare("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("viewer-b", "Other", "other@example.test", 1, null, new Date(now).toISOString(), new Date(now).toISOString(), "0002", 0, null)
      sqlite.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("session-b", "other-token", "viewer-b", new Date(now + 30 * 86400000).toISOString(), new Date(now).toISOString(), new Date(now).toISOString(), null, null)
      const otherSigned = encodeURIComponent("other-token." + createHmac("sha256", secret).update("other-token").digest("base64"))
      const otherRequest = new NextRequest(first, { headers: { Cookie: `${context.authCookies.sessionToken.name}=${otherSigned}` } })
      const [a, b] = await Promise.all([
        auth.api.getSession({ headers: new Headers({ Cookie: forwarded.get("Cookie")! }) }),
        auth.api.getSession({ headers: otherRequest.headers, returnHeaders: true }),
      ])
      expect(a?.user.id).toBe("viewer-a")
      expect(b.response?.user.id).toBe("viewer-b")
      const otherForwarded = browserCookieHeaders(otherRequest.headers, b.headers)
      expect((await auth.api.getSession({ headers: new Headers({ Cookie: otherForwarded.get("Cookie")! }) }))?.user.id).toBe("viewer-b")
    } finally { sqlite.close() }
  })

  it("resolves live disableCookieCache sessions in 1 SQL JOIN on D1 while preserving immediate revocation, flags, and account joins", async () => {
    const sqlite = new DatabaseSync(":memory:")
    try {
      sqlite.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT UNIQUE, emailVerified INTEGER, image TEXT, createdAt TEXT, updatedAt TEXT, discriminator TEXT, isBot INTEGER, deletedAt TEXT);
        CREATE TABLE session (id TEXT PRIMARY KEY, token TEXT UNIQUE, userId TEXT, expiresAt TEXT, createdAt TEXT, updatedAt TEXT, ipAddress TEXT, userAgent TEXT);
        CREATE TABLE account (id TEXT PRIMARY KEY, userId TEXT, accountId TEXT, providerId TEXT, accessToken TEXT, refreshToken TEXT, accessTokenExpiresAt TEXT, refreshTokenExpiresAt TEXT, scope TEXT, idToken TEXT, password TEXT, createdAt TEXT, updatedAt TEXT);
        CREATE INDEX idx_account_user_id ON account(userId);`)
      const now = Date.now()
      const nowIso = new Date(now).toISOString()
      const futureIso = new Date(now + 30 * 86400000).toISOString()
      const pastIso = new Date(now - 60_000).toISOString()
      sqlite.prepare("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("viewer-a", "Viewer", "fixture@example.test", 1, null, nowIso, nowIso, "0001", 0, null)
      sqlite.prepare("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("deleted-u", "Deleted", "del@example.test", 1, null, nowIso, nowIso, "0002", 0, nowIso)
      sqlite.prepare("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("bot-u", "Bot", "bot@example.test", 1, null, nowIso, nowIso, "0003", 1, null)
      sqlite.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("session-a", "live-tok", "viewer-a", futureIso, nowIso, nowIso, null, null)
      sqlite.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("session-exp", "exp-tok", "viewer-a", pastIso, nowIso, nowIso, null, null)
      sqlite.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("session-del", "del-tok", "deleted-u", futureIso, nowIso, nowIso, null, null)
      sqlite.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("session-bot", "bot-tok", "bot-u", futureIso, nowIso, nowIso, null, null)
      sqlite.prepare("INSERT INTO account (id, userId, accountId, providerId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").run("acc-1", "viewer-a", "gh-1", "github", nowIso, nowIso)
      sqlite.prepare("INSERT INTO account (id, userId, accountId, providerId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").run("acc-2", "viewer-a", "gg-1", "google", nowIso, nowIso)

      const executedSql: string[] = []
      const d1 = {
        prepare(sqlText: string) {
          let params: unknown[] = []
          const stmt = {
            bind(...args: unknown[]) { params = args; return stmt },
            async all() {
              executedSql.push(sqlText)
              return { success: true, results: sqlite.prepare(sqlText).all(...(params as never[])), meta: { changes: 0, last_row_id: 0 } }
            },
            async first() {
              executedSql.push(sqlText)
              return sqlite.prepare(sqlText).get(...(params as never[])) ?? null
            },
            async run() {
              executedSql.push(sqlText)
              const r = sqlite.prepare(sqlText).run(...(params as never[]))
              return { success: true, results: [], meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }
            },
            async raw() {
              executedSql.push(sqlText)
              const s = sqlite.prepare(sqlText)
              s.setReturnArrays(true)
              return s.all(...(params as never[]))
            },
          }
          return stmt
        },
        async batch(stmts: Array<{ all: () => Promise<unknown> }>) {
          return Promise.all(stmts.map((s) => s.all()))
        },
        async exec(sqlText: string) {
          sqlite.exec(sqlText)
          return { count: 1, duration: 0 }
        },
      }

      const auth = createAuth({ DB: d1, NODE_ENV: "production", BETTER_AUTH_URL: "https://fixture.test", BETTER_AUTH_SECRET: secret } as unknown as Env)
      const context = await auth.$context
      const signCookie = (tok: string) =>
        `${context.authCookies.sessionToken.name}=${encodeURIComponent(tok + "." + createHmac("sha256", secret).update(tok).digest("base64"))}`

      executedSql.length = 0
      const live = await auth.api.getSession({
        headers: new Headers({ Cookie: signCookie("live-tok") }),
        query: { disableCookieCache: true },
        returnHeaders: true,
      })
      expect(executedSql).toHaveLength(1)
      expect(executedSql[0]).toMatch(/left join "user"/i)
      expect(live.response?.user).toMatchObject({
        id: "viewer-a",
        email: "fixture@example.test",
        discriminator: "0001",
        isBot: false,
        deletedAt: null,
      })

      // Soft-deleted and bot user fields propagate verbatim through the JOIN.
      const deletedRes = await auth.api.getSession({
        headers: new Headers({ Cookie: signCookie("del-tok") }),
        query: { disableCookieCache: true },
      })
      expect((deletedRes?.user as { deletedAt?: string | null })?.deletedAt).toBe(nowIso)

      const botRes = await auth.api.getSession({
        headers: new Headers({ Cookie: signCookie("bot-tok") }),
        query: { disableCookieCache: true },
      })
      expect((botRes?.user as { isBot?: boolean })?.isBot).toBe(true)

      // Expired session returns null immediately.
      expect(await auth.api.getSession({
        headers: new Headers({ Cookie: signCookie("exp-tok") }),
        query: { disableCookieCache: true },
      })).toBeNull()

      // Live revocation (DELETE from session) takes effect immediately on the very next call.
      sqlite.prepare("DELETE FROM session WHERE token = ?").run("live-tok")
      executedSql.length = 0
      expect(await auth.api.getSession({
        headers: new Headers({ Cookie: signCookie("live-tok") }),
        query: { disableCookieCache: true },
      })).toBeNull()
      expect(executedSql).toHaveLength(1)

      // 1-to-many join (`findUserByEmail` with `includeAccounts: true`) returns both accounts in 1 SQL query.
      executedSql.length = 0
      const withAccounts = await context.internalAdapter.findUserByEmail("fixture@example.test", { includeAccounts: true })
      expect(executedSql).toHaveLength(1)
      expect(withAccounts?.user.id).toBe("viewer-a")
      expect(withAccounts?.accounts.map((a: { id: string }) => a.id).sort()).toEqual(["acc-1", "acc-2"])

      // User with 0 accounts returns empty accounts array (not null / [null]) in 1 SQL query.
      executedSql.length = 0
      const noAccounts = await context.internalAdapter.findUserByEmail("bot@example.test", { includeAccounts: true })
      expect(executedSql).toHaveLength(1)
      expect(noAccounts?.user.id).toBe("bot-u")
      expect(noAccounts?.accounts).toEqual([])

      // Orphaned session row with missing user returns null cleanly (LEFT JOIN null user).
      sqlite.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("session-orphan", "orphan-tok", "missing-user", futureIso, nowIso, nowIso, null, null)
      executedSql.length = 0
      expect(await auth.api.getSession({
        headers: new Headers({ Cookie: signCookie("orphan-tok") }),
        query: { disableCookieCache: true },
      })).toBeNull()
      expect(executedSql).toHaveLength(1)

      // Account lookup remains functional with joins enabled.
      const accounts = await context.internalAdapter.findAccounts("viewer-a")
      expect(accounts.map((a: { id: string }) => a.id).sort()).toEqual(["acc-1", "acc-2"])
    } finally { sqlite.close() }
  })
})
